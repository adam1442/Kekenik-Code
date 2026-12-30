import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SmartEngine, type DocEvent, type EngineSources } from '../engine';
import { resolveSmart, type SmartSettings } from '../settings';
import { SmartStorage, projectKey } from '../storage';
import { memFs } from './memfs';

const DIR = 'C:/app/data/smartcomplete';
const FILE = `class A\n{\n    void M(int a)\n    {\n${'        if (a > 10 )\n            return;\n'.repeat(6)}    }\n}\n`;

function make(fs = memFs(), root: string | undefined = 'D:/p/A') {
  const subs = { opened: new Set<(e: DocEvent) => void>(), saved: new Set<(e: DocEvent) => void>(), ws: new Set<(r: string | undefined) => void>() };
  const sources: EngineSources = {
    currentRoot: () => root,
    onDocOpened(cb) { subs.opened.add(cb); return () => subs.opened.delete(cb); },
    onDocSaved(cb) { subs.saved.add(cb); return () => subs.saved.delete(cb); },
    onWorkspace(cb) { subs.ws.add(cb); return () => subs.ws.delete(cb); },
  };
  const state = { powerSave: false, settings: resolveSmart({}) as SmartSettings };
  const engine = new SmartEngine({ storage: new SmartStorage(fs, DIR), sources, settings: () => state.settings, powerSave: () => state.powerSave });
  const doc = (path: string, text = FILE): DocEvent => ({ path, languageId: 'csharp', getText: () => text });
  const open = (path: string, text = FILE): void => { for (const cb of subs.opened) cb(doc(path, text)); };
  const switchTo = (r: string | undefined): void => { for (const cb of subs.ws) cb(r); };
  return { fs, engine, subs, state, doc, open, switchTo };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('SC-06: only the newest workspace switch may install a project profile', () => {
  /** Reads of the profile of `which` wait until `gates.get(which)()` is called (then they pass freely). */
  const slowRead = (fs: ReturnType<typeof memFs>, which: string, gates: Map<string, () => void>): void => {
    const realRead = fs.readBytes; const realStat = fs.stat;
    let open = false; const waiting: (() => void)[] = [];
    gates.set(which, () => { open = true; for (const w of waiting.splice(0)) w(); });
    const hold = (p: string): Promise<void> | undefined => (p.includes(which) && !open ? new Promise<void>((r) => waiting.push(r)) : undefined);
    fs.readBytes = async (p) => { await hold(p); return realRead(p); };
    fs.stat = async (p) => { await hold(p); return realStat(p); };
  };
  const seed = (fs: ReturnType<typeof memFs>, roots: string[]): void => { for (const r of roots) fs.files.set(`${DIR}/projects/${projectKey(r)}.json`, new TextEncoder().encode('{}')); };

  it('A → B → C with deferred reads completed in reverse order (C first, then B) ends on C', async () => {
    const fs = memFs(); seed(fs, ['D:/p/A', 'D:/p/B', 'D:/p/C']);
    const h = make(fs);
    await h.engine.start();
    const gates = new Map<string, () => void>();
    slowRead(fs, projectKey('D:/p/B'), gates);
    h.switchTo('D:/p/B'); h.switchTo('D:/p/C');
    await vi.advanceTimersByTimeAsync(50);
    expect(h.engine.snapshot().projectKey).toBe(projectKey('D:/p/C'));
    gates.get(projectKey('D:/p/B'))?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.engine.snapshot().projectKey).toBe(projectKey('D:/p/C'));
    await h.engine.stop();
  });

  it('closing the project while its replacement is still loading never activates the late profile', async () => {
    const fs = memFs(); seed(fs, ['D:/p/A', 'D:/p/B']);
    const h = make(fs);
    await h.engine.start();
    const gates = new Map<string, () => void>();
    slowRead(fs, projectKey('D:/p/B'), gates);
    h.switchTo('D:/p/B');
    await vi.advanceTimersByTimeAsync(50);
    h.switchTo(undefined);
    await vi.advanceTimersByTimeAsync(50);
    expect(h.engine.snapshot().projectKey).toBeNull();
    gates.get(projectKey('D:/p/B'))?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.engine.snapshot().projectKey).toBeNull();
    await h.engine.stop();
  });

  it('stop() during a pending load does not install the profile afterwards', async () => {
    const fs = memFs(); seed(fs, ['D:/p/A', 'D:/p/B']);
    const h = make(fs);
    await h.engine.start();
    const gates = new Map<string, () => void>();
    slowRead(fs, projectKey('D:/p/B'), gates);
    h.switchTo('D:/p/B');
    await vi.advanceTimersByTimeAsync(50);
    await h.engine.stop();
    gates.get(projectKey('D:/p/B'))?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.engine.snapshot().projectKey).toBeNull();
    expect(h.engine.resources().loaded).toBe(false);
  });

  it('documents opened while the switch is pending are not written into the old nor the new project', async () => {
    const fs = memFs(); seed(fs, ['D:/p/A', 'D:/p/B']);
    const h = make(fs);
    await h.engine.start();
    const gates = new Map<string, () => void>();
    slowRead(fs, projectKey('D:/p/B'), gates);
    h.switchTo('D:/p/B');
    await vi.advanceTimersByTimeAsync(50);
    h.open('D:/p/B/X.cs');
    await vi.advanceTimersByTimeAsync(200);
    gates.get(projectKey('D:/p/B'))?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(h.engine.snapshot().projectKey).toBe(projectKey('D:/p/B'));
    expect(Object.keys(h.engine.snapshot().project?.counts ?? {}).length).toBe(0);
    await h.engine.stop();
  });
});

describe('SC-07: Reset is a boundary — earlier learning work cannot rebuild the cleared data', () => {
  it("a queued job that existed before reset('all') is dropped, also after all timers ran", async () => {
    const h = make();
    await h.engine.start();
    h.open('D:/p/A/One.cs');
    expect(h.engine.resources().queued).toBe(1);
    await h.engine.reset('all');
    expect(h.engine.resources().queued).toBe(0);
    await vi.runAllTimersAsync();
    expect(h.engine.snapshot().learned).toBe(false);
    expect(h.engine.snapshot().global?.counts ?? {}).toEqual({});
    await h.engine.stop();
  });

  it('observations made after the reset are learned normally', async () => {
    const h = make();
    await h.engine.start();
    h.open('D:/p/A/One.cs');
    await h.engine.reset('all');
    h.open('D:/p/A/Two.cs');
    await vi.advanceTimersByTimeAsync(300);
    expect(h.engine.snapshot().learned).toBe(true);
    await h.engine.stop();
  });

  it('a save that is still in flight cannot bring the files back after the reset', async () => {
    const fs = memFs();
    const h = make(fs);
    await h.engine.start();
    h.engine.process({ path: 'D:/p/A/One.cs', lang: 'cs', kind: 'saved', text: FILE });
    const realWrite = fs.writeBytes;
    let release = (): void => undefined;
    fs.writeBytes = async (p, d, o) => { await new Promise<void>((r) => { release = r; }); return realWrite(p, d, o); };
    const flushing = h.engine.flushSnapshot();
    await vi.advanceTimersByTimeAsync(10);
    const resetting = h.engine.reset('all');
    release();
    fs.writeBytes = realWrite;
    await vi.advanceTimersByTimeAsync(50);
    await Promise.allSettled([flushing, resetting]);
    await vi.runAllTimersAsync();
    expect([...fs.files.keys()].filter((k) => k.endsWith('.json'))).toHaveLength(0);
    await h.engine.stop();
  });
});

describe('SC-12: Power Save pauses learning at every entry point (pause = queued analysis is dropped, not kept)', () => {
  it('a job queued in normal mode is not analysed once Power Save is on', async () => {
    const h = make();
    await h.engine.start();
    h.open('D:/p/A/One.cs');
    h.state.powerSave = true;
    await vi.advanceTimersByTimeAsync(300);
    expect(h.engine.snapshot().learned).toBe(false);
    expect(h.engine.resources().queued).toBe(0);
    expect(h.engine.resources().timers).toBe(0);
    await h.engine.stop();
  });

  it('back to normal: new events are learned, exactly once each', async () => {
    const h = make();
    await h.engine.start();
    h.open('D:/p/A/One.cs');
    h.state.powerSave = true;
    await vi.advanceTimersByTimeAsync(300);
    h.state.powerSave = false;
    h.open('D:/p/A/Two.cs');
    await vi.advanceTimersByTimeAsync(300);
    const once = JSON.stringify(h.engine.snapshot().project);
    h.open('D:/p/A/Two.cs'); // unchanged text → not counted twice
    await vi.advanceTimersByTimeAsync(300);
    expect(JSON.stringify(h.engine.snapshot().project)).toBe(once);
    expect(h.engine.snapshot().learned).toBe(true);
    await h.engine.stop();
  });
});
