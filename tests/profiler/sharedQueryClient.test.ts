import { describe, expect, it } from 'vitest';
import { CpuQueries } from '@/features/profiler/host/cpuQueries';
import { RuntimeQueries } from '@/features/profiler/host/runtimeQueries';
import { SharedQueryClient } from '@/features/profiler/host/sharedQueryClient';

/** D-03: the CPU and Runtime clients share one implementation of setFilter / cancel / de-duplication. */
const ref = { sessionId: 's', sessionsDir: '/d', workspaceKey: 'k' };
function host() {
  const calls: Array<{ params: unknown; signal: AbortSignal; release: () => void }> = [];
  return {
    calls,
    request: (_m: string, params: unknown, o: { signal: AbortSignal }) =>
      new Promise((resolve) => { calls.push({ params, signal: o.signal, release: () => resolve({ view: 'x', rows: [], total: 0 }) }); }),
    on: () => () => undefined,
  };
}

describe.each([
  ['CpuQueries', (h: ReturnType<typeof host>) => new CpuQueries(h as never, ref), 'The selection changed.', (q: CpuQueries) => q.threads(), (q: CpuQueries) => q.setFilter({ includeIdle: true })],
  ['RuntimeQueries', (h: ReturnType<typeof host>) => new RuntimeQueries(h as never, ref), 'The request was cancelled.', (q: RuntimeQueries) => q.counters(), (q: RuntimeQueries) => q.setFilter({ threads: [1] })],
] as const)('%s', (_name, make, message, ask, change) => {
  it('is a SharedQueryClient: identical requests share one promise and one wire call', async () => {
    const h = host();
    const q = make(h) as never;
    const asObject: object = q as object;
    expect(asObject instanceof SharedQueryClient).toBe(true);
    const a = (ask as (q: unknown) => Promise<unknown>)(q);
    const b = (ask as (q: unknown) => Promise<unknown>)(q);
    expect(a).toBe(b);
    expect(h.calls).toHaveLength(1);
    h.calls[0].release();
    await a;
    // answered requests are forgotten: the next identical request goes to the host again
    void (ask as (q: unknown) => Promise<unknown>)(q);
    expect(h.calls).toHaveLength(2);
  });

  it('a changed filter aborts what was asked and rejects with E_CANCELLED and the client message; an equal filter does not', async () => {
    const h = host();
    const q = make(h) as never;
    const pending = (ask as (q: unknown) => Promise<unknown>)(q);
    (change as (q: unknown) => void)(q);
    expect(h.calls[0].signal.aborted).toBe(true);
    h.calls[0].release();
    await expect(pending).rejects.toMatchObject({ code: 'E_CANCELLED', message: expect.stringContaining(message) });
    // same filter again: nothing is cancelled
    const again = (ask as (q: unknown) => Promise<unknown>)(q);
    (change as (q: unknown) => void)(q);
    expect(h.calls[1].signal.aborted).toBe(false);
    h.calls[1].release();
    await again;
  });
});
