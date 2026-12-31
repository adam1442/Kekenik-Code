import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memFs } from './memfs';

/**
 * `bridge.ts` against fakes of everything it touches (platform, documents, Monaco loader, GhostRuntime): quick off → on cycles must
 * serialise the saving of the old ghost runtime before the new one starts, and a superseded runtime must not disturb the current one.
 */
const h = vi.hoisted(() => ({
  fs: null as unknown,
  log: [] as string[],
  starts: [] as { release(): void; deps: { onCandidates(s: ((l: string[]) => void) | null): void } }[],
  stopDelayMs: 0,
  holdStarts: false,
}));

vi.mock('@/app/services', () => ({
  platformReady: Promise.resolve({
    get fs() { return h.fs; },
    system: { info: async () => ({ appDataDir: '/data', portable: true }) },
  }),
}));
vi.mock('@/features/editor/service/documents', () => {
  const ev = () => ({ event: () => () => undefined });
  return { docEvents: { opened: ev(), dirtyChanged: ev() }, getDocState: () => undefined, listDocs: () => [] };
});
vi.mock('@/features/editor/monaco/loader', () => ({
  onMonacoLoaded: (cb: (m: unknown) => void) => {
    cb({ editor: { getEditors: () => [], onDidCreateEditor: () => ({ dispose: () => undefined }) } });
    return { dispose: () => undefined };
  },
}));
vi.mock('../ghost/runtime', () => ({
  GhostRuntime: {
    start: async (deps: { onCandidates(s: ((l: string[]) => void) | null): void }) => {
      const n = h.starts.length;
      h.log.push(`start${n}`);
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => { release = r; });
      h.starts.push({ release, deps });
      if (h.holdStarts && n === 0) await gate;
      deps.onCandidates(() => undefined); // like `attach()`
      return {
        configure: () => undefined,
        resetBehavior: async () => undefined,
        async stop() {
          deps.onCandidates(null);
          h.log.push(`stop${n}:begin`);
          await new Promise((r) => setTimeout(r, h.stopDelayMs));
          h.log.push(`stop${n}:end`);
        },
      };
    },
  },
}));

import { smartRankHook, isRankInstalled } from '../hook';
import { useSettings } from '@/state/settings.store';
import { disableSmart, enableSmart, getEngine, getGhost } from '../bridge';

beforeEach(() => {
  vi.useFakeTimers();
  h.fs = memFs();
  h.log.length = 0;
  h.starts.length = 0;
  h.stopDelayMs = 0;
  h.holdStarts = false;
  useSettings.setState({ values: { ...useSettings.getState().values, 'smart.enabled': true, 'smart.ghostText': true } });
});
afterEach(async () => {
  h.holdStarts = false;
  for (const s of h.starts) s.release();
  const off = disableSmart();
  await vi.advanceTimersByTimeAsync(3000);
  await off;
  await vi.runAllTimersAsync();
  vi.useRealTimers();
});

const flush = async (ms = 200): Promise<void> => { await vi.advanceTimersByTimeAsync(ms); };

describe('bridge: quick on / off cycles', () => {
  it('a new ghost runtime starts only after the old one finished saving', async () => {
    h.stopDelayMs = 300;
    await enableSmart();
    await flush();
    expect(getGhost()).not.toBeNull();
    const off = disableSmart();
    const on = (async () => { await off; await enableSmart(); })();
    // enable called while stopping must also wait
    const on2 = enableSmart();
    await flush(1000);
    await Promise.all([off, on, on2]);
    await flush(1000);
    const i = h.log.indexOf('stop0:end');
    const j = h.log.indexOf('start1');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(j).toBeGreaterThan(i);
  });

  it('teardown waits for the ghost runtime to finish saving', async () => {
    h.stopDelayMs = 400;
    await enableSmart();
    await flush();
    let done = false;
    const p = disableSmart().then(() => { done = true; });
    await flush(100);
    expect(done).toBe(false);
    await flush(500);
    await p;
    expect(done).toBe(true);
    expect(h.log).toContain('stop0:end');
    expect(getGhost()).toBeNull();
    expect(isRankInstalled()).toBe(false);
  });

  it('a superseded runtime neither installs nor wipes the candidate sink of the current one', async () => {
    h.holdStarts = true;
    await enableSmart();
    await flush();
    expect(h.starts.length).toBe(1); // #0 is held while "starting"
    await disableSmart();
    h.holdStarts = false;
    await enableSmart();
    await flush();
    expect(h.starts.length).toBe(2);
    // the current runtime (#1) has installed its sink
    const got: string[][] = [];
    // replace #1's sink by one we can observe: it is installed through the gen-aware wrapper
    h.starts[1].deps.onCandidates((l) => got.push(l));
    smartRankHook({ id: 'm', getVersionId: () => 1, getLineContent: () => '' }, { lineNumber: 1, column: 1 }, [{ label: 'A' }]);
    expect(got).toEqual([['A']]);
    // the old start finishes late: attach() would install its sink and stop() would clear it
    h.starts[0].release();
    await flush(500);
    smartRankHook({ id: 'm', getVersionId: () => 1, getLineContent: () => '' }, { lineNumber: 1, column: 1 }, [{ label: 'B' }]);
    expect(got).toEqual([['A'], ['B']]);
    expect(h.log).toContain('stop0:end');
  });

  it('on → off → on without awaiting ends ON (the last call wins)', async () => {
    h.stopDelayMs = 50;
    const a = enableSmart();
    const b = disableSmart();
    const c = enableSmart();
    await flush(1000);
    await Promise.all([a, b, c]);
    await flush(500);
    expect(getEngine()).not.toBeNull();
    expect(isRankInstalled()).toBe(true);
    expect(getGhost()).not.toBeNull();
  });

  it('off → on → off without awaiting ends OFF with nothing left behind', async () => {
    h.stopDelayMs = 50;
    await enableSmart();
    await flush();
    const a = disableSmart();
    const b = enableSmart();
    const c = disableSmart();
    await flush(1000);
    await Promise.all([a, b, c]);
    await flush(500);
    expect(getEngine()).toBeNull();
    expect(getGhost()).toBeNull();
    expect(isRankInstalled()).toBe(false);
  });
});
