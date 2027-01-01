import { afterEach, describe, expect, it } from 'vitest';
import { aiExtraSources, setAiExtraSources } from '../hook';
import { TauriLocalBackend, type Ipc } from '../providers/local/tauriBackend';
import { getAi, startAi, stopAi } from '../runtime';
import { FakeBackend } from './fakes';

afterEach(() => { setAiExtraSources([]); });

describe('AI runtime: on / off cycles', () => {
  it('20 start/stop cycles stop the model process every time and keep nothing', async () => {
    const backends: FakeBackend[] = [];
    for (let i = 0; i < 20; i++) {
      const be = new FakeBackend();
      backends.push(be);
      startAi(be);
      expect(aiExtraSources()).toHaveLength(1);
      await stopAi();
      expect(getAi()).toBeNull();
      expect(aiExtraSources()).toEqual([]);
    }
    expect(backends.every((b) => b.stops === 1 && b.disposed === 1)).toBe(true);
    await stopAi(); // stopping twice is harmless
  });
});

describe('InfillHub', () => {
  it('a failing `listen` leaves no dead subscriber and a later request can still subscribe', async () => {
    let fail = true;
    const listeners = new Set<(p: unknown) => void>();
    const ipc: Ipc = {
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        if (cmd === 'ai_infill_cancel') setTimeout(() => { for (const l of listeners) l({ requestId: args!.requestId, kind: 'cancelled' }); }, 1);
        return undefined as T;
      },
      async listen<T>(_e: string, cb: (p: T) => void): Promise<() => void> {
        if (fail) throw new Error('event system unavailable');
        listeners.add(cb as (p: unknown) => void);
        return () => { listeners.delete(cb as (p: unknown) => void); };
      },
    };
    const be = new TauriLocalBackend(ipc);
    const opts = { modelFile: 'a.gguf', threads: 1, context: 512, idleMinutes: 1, fimFrom: null };
    const params = { prefix: 'a', suffix: 'b', maxTokens: 4, temperature: 0, stop: [], extra: [] };
    const run = async (): Promise<void> => { for await (const e of be.infill(opts, params as never, new AbortController().signal)) { void e; break; } };
    await expect(run()).rejects.toThrow('event system unavailable');
    fail = false;
    const ctrl = new AbortController();
    const it = be.infill(opts, params as never, ctrl.signal)[Symbol.asyncIterator]();
    const next = it.next();
    await new Promise((r) => setTimeout(r, 10));
    expect(listeners.size).toBe(1); // the second request got its listener although the first one failed
    ctrl.abort();
    await next;
    await it.return?.();
    await new Promise((r) => setTimeout(r, 20));
    expect(listeners.size).toBe(0); // and it is released again when the last request ends
    be.dispose();
  });
});
