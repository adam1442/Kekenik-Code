import { afterEach, describe, expect, it } from 'vitest';
import { attach, setPanelBackend, usePanel } from '../providers/local/store';
import { TauriLocalBackend, type Ipc } from '../providers/local/tauriBackend';
import type { AiProgress, AiServerStatus } from '../providers/local/backend';

interface Reg { event: string; cb: (p: unknown) => void; resolve: (off: () => void) => void; reject: (e: Error) => void; unlistens: number }

/** A fake IPC whose `listen` stays pending until the test settles it, and that counts how often each native listener was released. */
function fakeIpc() {
  const regs: Reg[] = [];
  const ipc: Ipc = {
    invoke: () => Promise.reject(new Error('no desktop')), // `refresh()` reports it and carries on
    listen: <T,>(event: string, cb: (p: T) => void) => new Promise<() => void>((resolve, reject) => {
      const reg: Reg = { event, cb: cb as (p: unknown) => void, unlistens: 0, resolve: () => undefined, reject };
      reg.resolve = (off) => resolve(() => { reg.unlistens++; off(); });
      regs.push(reg);
    }),
  };
  const of = (event: string): Reg => regs.find((r) => r.event === event)!;
  return { ipc, regs, of, ok: (event: string) => of(event).resolve(() => undefined), fail: (event: string) => of(event).reject(new Error(`listen ${event} refused`)) };
}
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const server: AiServerStatus = { state: 'ready', modelFile: 'x.gguf', restarts: 0, message: null, error: null, errorKind: null, logPath: null };
const download: AiProgress = { target: 'model:x', state: 'downloading', receivedBytes: 1, totalBytes: 2, message: '', error: null };

afterEach(() => { setPanelBackend(null); usePanel.setState({ server: null, progress: {} }); });

// ── SC-22: no listener outlives the panel / backend that asked for it ────────────────────────────────────────────────
describe('SC-22 TauriLocalBackend', () => {
  it('a listener that is registered after dispose() is released at once, exactly once', async () => {
    const f = fakeIpc();
    const be = new TauriLocalBackend(f.ipc);
    const p = be.onDownload(() => undefined);
    be.dispose();
    f.ok('ai://download');
    const off = await p;
    expect(f.of('ai://download').unlistens).toBe(1);
    off(); off();
    expect(f.of('ai://download').unlistens).toBe(1);
    be.dispose(); // a second dispose frees nothing twice
    expect(f.of('ai://download').unlistens).toBe(1);
  });

  it('a listener registered while alive is released by dispose() exactly once', async () => {
    const f = fakeIpc();
    const be = new TauriLocalBackend(f.ipc);
    const p = be.onServer(() => undefined);
    f.ok('ai://server');
    const off = await p;
    be.dispose();
    off();
    be.dispose();
    expect(f.of('ai://server').unlistens).toBe(1);
  });

  it('the shared infill listener that comes back after dispose() is released as well, and nothing subscribes afterwards', async () => {
    const f = fakeIpc();
    const be = new TauriLocalBackend(f.ipc);
    const ac = new AbortController();
    const it = be.infill({ modelFile: 'a.gguf', threads: 0, context: 4096, idleMinutes: 1, fimFrom: null }, { prefix: 'a', suffix: 'b', maxTokens: 4, temperature: 0 }, ac.signal)[Symbol.asyncIterator]();
    const first = it.next().catch(() => undefined);
    await tick();
    be.dispose();
    f.ok('ai://infill');
    await first;
    expect(f.of('ai://infill').unlistens).toBe(1);
    ac.abort();
    await it.return?.(undefined);
    expect(f.of('ai://infill').unlistens).toBe(1);
  });
});

describe('SC-22 panel attach() with partial failures and late answers', () => {
  const setup = () => { const f = fakeIpc(); const be = new TauriLocalBackend(f.ipc); setPanelBackend(be); return { f, be }; };

  it('server registration refused, download registration still pending: detach, then the late download listener is freed', async () => {
    const { f } = setup();
    const detach = attach();
    await tick();
    f.fail('ai://server');
    await tick();
    detach();
    f.ok('ai://download');
    await tick();
    expect(f.of('ai://download').unlistens).toBe(1);
    expect(f.of('ai://server').unlistens).toBe(0); // never registered: nothing to release
  });

  it('download refused, server pending: the same in the other direction', async () => {
    const { f } = setup();
    const detach = attach();
    await tick();
    f.fail('ai://download');
    await tick();
    detach();
    f.ok('ai://server');
    await tick();
    expect(f.of('ai://server').unlistens).toBe(1);
  });

  it('one registration fails while the panel stays open: the other keeps working and is released at detach', async () => {
    const { f } = setup();
    const detach = attach();
    await tick();
    f.fail('ai://download');
    f.ok('ai://server');
    await tick();
    f.of('ai://server').cb(server);
    expect(usePanel.getState().server?.state).toBe('ready');
    detach();
    expect(f.of('ai://server').unlistens).toBe(1);
  });

  it.each(['before', 'between', 'after'])('unmount %s the registrations complete: every listener released exactly once', async (when) => {
    const { f } = setup();
    const detach = attach();
    await tick();
    if (when === 'before') detach();
    f.ok('ai://download');
    await tick();
    if (when === 'between') detach();
    f.ok('ai://server');
    await tick();
    if (when === 'after') detach();
    detach();
    await tick();
    expect(f.of('ai://download').unlistens).toBe(1);
    expect(f.of('ai://server').unlistens).toBe(1);
  });

  it('the callbacks of a closed panel do nothing', async () => {
    const { f } = setup();
    const detach = attach();
    await tick();
    f.ok('ai://download'); f.ok('ai://server');
    await tick();
    detach();
    usePanel.setState({ server: null, progress: {} });
    f.of('ai://server').cb(server); // an event that was already on its way
    f.of('ai://download').cb(download);
    expect(usePanel.getState().server).toBeNull();
    expect(usePanel.getState().progress).toEqual({});
  });
});
