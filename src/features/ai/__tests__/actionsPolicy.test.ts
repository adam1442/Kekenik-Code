import { describe, expect, it, vi } from 'vitest';
import { runConnectionTest, switchModel, type ActionEnv } from '../providers/local/actions';
import { localAiWanted } from '../providers/local/policy';
import { LOCAL_DEFAULTS, type LocalSettings } from '../providers/local/settings';
import { FakeBackend } from './fakes';

interface Flags { master: boolean; ghost: boolean; local: boolean }
function envFor(be: FakeBackend, flags: Flags, init: Partial<LocalSettings> = {}) {
  const values: Record<string, unknown> = {};
  const f = { ...flags };
  let s: LocalSettings = { ...LOCAL_DEFAULTS, enabled: flags.local, model: 'a.gguf', ...init };
  let clock = 0;
  const wanted = (): boolean => localAiWanted({ 'smart.enabled': f.master, 'smart.ghostText': f.ghost, 'ai.local.enabled': f.local });
  const env: ActionEnv = {
    backend: be,
    settings: () => ({ ...s, enabled: f.local }),
    raw: (k) => values[k],
    now: () => (clock += 10),
    autoStart: wanted,
    set: (k, v) => { values[k] = v; if (k === 'ai.local.model') s = { ...s, model: String(v) }; },
  };
  return { env, values, flags: f };
}

// ── SC-18: choosing a model never starts a process the runtime contract says must not run ───────────────────────────
describe('SC-18 switchModel respects master × ghostText × local.enabled', () => {
  const combos: Flags[] = [];
  for (const master of [false, true]) for (const ghost of [false, true]) for (const local of [false, true]) combos.push({ master, ghost, local });

  it.each(combos)('master=$master ghost=$ghost local=$local', async (flags) => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'a.gguf';
    const t = envFor(be, flags);
    const r = await switchModel(t.env, 'b.gguf');
    const allowed = flags.master && flags.ghost && flags.local;
    expect(r).toEqual({ started: allowed });
    expect(t.values['ai.local.model']).toBe('b.gguf'); // the selection always changes
    expect(be.calls).toEqual(allowed ? ['stop', 'start:b.gguf'] : ['stop']);
  });

  it('switching ghost text off while the old model stops: nothing is started', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'a.gguf';
    const t = envFor(be, { master: true, ghost: true, local: true });
    const stop = be.stop.bind(be);
    be.stop = async () => { await stop(); t.flags.ghost = false; };
    expect(await switchModel(t.env, 'b.gguf')).toEqual({ started: false });
    expect(be.calls).toEqual(['stop']);
  });

  it('switching the master off while the status is read: nothing is started', async () => {
    const be = new FakeBackend();
    const t = envFor(be, { master: true, ghost: true, local: true });
    const status = be.status.bind(be);
    be.status = async () => { const r = await status(); t.flags.master = false; return r; };
    expect(await switchModel(t.env, 'b.gguf')).toEqual({ started: false });
    expect(be.calls).not.toContain('start:b.gguf');
  });

  it('switching it off while the new model loads: the process that just came up is stopped again', async () => {
    const be = new FakeBackend();
    const t = envFor(be, { master: true, ghost: true, local: true });
    const start = be.start.bind(be);
    be.start = async (o) => { const r = await start(o); t.flags.ghost = false; return r; };
    expect(await switchModel(t.env, 'b.gguf')).toEqual({ started: false });
    expect(be.calls).toEqual(['start:b.gguf', 'stop']);
  });

  it('an environment without the policy hook keeps the old rule (feature flag only)', async () => {
    const be = new FakeBackend();
    const t = envFor(be, { master: true, ghost: false, local: true });
    delete (t.env as Partial<ActionEnv>).autoStart;
    expect(await switchModel(t.env, 'b.gguf')).toEqual({ started: true });
  });

  it('the connection test leaves nothing running when the runtime contract is off (ghost text off)', async () => {
    const be = new FakeBackend();
    const t = envFor(be, { master: true, ghost: false, local: true });
    const r = await runConnectionTest(t.env);
    expect(r.ok).toBe(true);
    expect(be.calls).toEqual(['start:a.gguf', 'stop']);
    const be2 = new FakeBackend();
    const t2 = envFor(be2, { master: true, ghost: true, local: true });
    await runConnectionTest(t2.env);
    expect(be2.calls).toEqual(['start:a.gguf']); // wanted: stays running
  });

  it('the shared policy is the one the lazy runtime uses', () => {
    expect(localAiWanted({})).toBe(false); // ai.local.enabled defaults to off
    expect(localAiWanted({ 'ai.local.enabled': true })).toBe(true); // the other two default to on
    expect(localAiWanted({ 'ai.local.enabled': true, 'smart.ghostText': false })).toBe(false);
    expect(localAiWanted({ 'ai.local.enabled': true, 'smart.enabled': false })).toBe(false);
  });
});

// ── SC-17: Cancel is honoured at every stage ─────────────────────────────────────────────────────────────────────────
describe('SC-17 connection test cancellation', () => {
  const on: Flags = { master: true, ghost: true, local: true };

  it('cancelled before it starts: no backend call at all', async () => {
    const be = new FakeBackend();
    const ac = new AbortController();
    ac.abort();
    const r = await runConnectionTest(envFor(be, on).env, () => undefined, ac.signal);
    expect(r).toMatchObject({ ok: false, error: 'Cancelled' });
    expect(be.calls).toEqual([]);
    expect(be.requests).toHaveLength(0);
  });

  it('cancelled while the status is read: nothing is started', async () => {
    const be = new FakeBackend();
    const ac = new AbortController();
    const status = be.status.bind(be);
    be.status = async () => { const r = await status(); ac.abort(); return r; };
    const r = await runConnectionTest(envFor(be, on).env, () => undefined, ac.signal);
    expect(r).toMatchObject({ ok: false, error: 'Cancelled' });
    expect(be.calls).toEqual([]);
  });

  it('cancelled while the model loads: no infill is sent and the report is not a success', async () => {
    const be = new FakeBackend();
    const ac = new AbortController();
    const start = be.start.bind(be);
    be.start = async (o) => { const r = await start(o); ac.abort(); return r; };
    const t = envFor(be, on);
    const r = await runConnectionTest(t.env, () => undefined, ac.signal);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('Cancelled');
    expect(r.steps.at(-1)).toMatchObject({ name: 'start', ok: false });
    expect(be.requests).toHaveLength(0);
    expect(t.values['ai.local.measured']).toBeUndefined();
    expect(be.calls).toEqual(['start:a.gguf']); // wanted by the runtime: the model it started stays
  });

  it('cancelled while the model loads and the runtime is not wanted: the process started for the test is stopped', async () => {
    const be = new FakeBackend();
    const ac = new AbortController();
    const start = be.start.bind(be);
    be.start = async (o) => { const r = await start(o); ac.abort(); return r; };
    const r = await runConnectionTest(envFor(be, { ...on, ghost: false }).env, () => undefined, ac.signal);
    expect(r.error).toBe('Cancelled');
    expect(be.calls).toEqual(['start:a.gguf', 'stop']);
    expect(be.requests).toHaveLength(0);
  });

  it('cancelled during the health check: no infill', async () => {
    const be = new FakeBackend();
    const ac = new AbortController();
    let n = 0;
    const status = be.status.bind(be);
    be.status = async () => { const r = await status(); if (++n === 2) ac.abort(); return r; };
    const r = await runConnectionTest(envFor(be, on).env, () => undefined, ac.signal);
    expect(r).toMatchObject({ ok: false, error: 'Cancelled' });
    expect(r.steps.at(-1)).toMatchObject({ name: 'health', ok: false });
    expect(be.requests).toHaveLength(0);
  });

  it('cancelled during the infill: stopped, not a success, nothing remembered', async () => {
    const be = new FakeBackend();
    be.hang = true;
    const ac = new AbortController();
    const t = envFor(be, on);
    const p = runConnectionTest(t.env, () => undefined, ac.signal);
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    const r = await p;
    expect(r).toMatchObject({ ok: false, error: 'Cancelled' });
    expect(be.cancelled).toBe(1);
    expect(t.values['ai.local.measured']).toBeUndefined();
  });

  it('an answer that arrives together with the cancel is not reported as a success', async () => {
    const be = new FakeBackend();
    const ac = new AbortController();
    const info = be.processInfo.bind(be);
    be.processInfo = async () => { const r = await info(); ac.abort(); return r; };
    const t = envFor(be, on);
    const r = await runConnectionTest(t.env, () => undefined, ac.signal);
    expect(r.ok).toBe(false);
    expect(t.values['ai.local.measured']).toBeUndefined();
  });

  it('the 90 s guard timer and the abort listeners are released on every exit', async () => {
    const guards: unknown[] = [];
    const cleared: unknown[] = [];
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const setSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number, ...a: unknown[]) => { const h = (realSet as (...x: unknown[]) => ReturnType<typeof setTimeout>)(fn, ms, ...a); if (ms === 90_000) guards.push(h); return h; }) as typeof setTimeout);
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout').mockImplementation(((h: ReturnType<typeof setTimeout>) => { cleared.push(h); realClear(h); }) as typeof clearTimeout);
    try {
      for (const mode of ['ok', 'abort-in-infill', 'infill-error'] as const) {
        const be = new FakeBackend();
        if (mode === 'abort-in-infill') be.hang = true;
        if (mode === 'infill-error') be.events = [{ requestId: 'r', kind: 'error', message: 'boom' }];
        const ac = new AbortController();
        const add = vi.spyOn(ac.signal, 'addEventListener');
        const rem = vi.spyOn(ac.signal, 'removeEventListener');
        const p = runConnectionTest(envFor(be, on).env, () => undefined, ac.signal);
        if (mode === 'abort-in-infill') { await new Promise((r) => realSet(r, 20)); ac.abort(); }
        await p;
        // every listener that was added to the caller's signal and did not fire was removed again
        const added = add.mock.calls.filter((c) => c[0] === 'abort').length;
        const removed = rem.mock.calls.filter((c) => c[0] === 'abort').length;
        expect(added).toBe(removed);
        ac.abort(); // a late abort must reach nobody
        expect(be.cancelled).toBe(mode === 'abort-in-infill' ? 1 : 0);
      }
      expect(guards.length).toBeGreaterThan(0);
      for (const g of guards) expect(cleared).toContain(g);
    } finally { setSpy.mockRestore(); clearSpy.mockRestore(); }
  });
});
