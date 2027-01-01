import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { GhostOrchestrator } from '@/features/smartcomplete/ghost/orchestrator';
import { buildContext } from '@/features/smartcomplete/ghost/context';
import type { CompletionContext, Suggestion, SuggestionSource } from '@/features/smartcomplete/ghost/types';
import { ModelSource } from '../ghostSource';
import { aiExtraSources, setAiExtraSources } from '../hook';
import { LocalProvider } from '../providers/local/provider';
import { resolveLocal, LOCAL_DEFS, type LocalSettings, LOCAL_DEFAULTS } from '../providers/local/settings';
import { TauriLocalBackend, type Ipc } from '../providers/local/tauriBackend';
import { ProviderRegistry } from '../registry';
import { TaskRouter } from '../router';
import { startAi, stopAi, getAi } from '../runtime';
import type { InfillEvent } from '../providers/local/backend';
import { FakeBackend } from './fakes';

const settings = (o: Partial<LocalSettings> = {}): LocalSettings => ({ ...LOCAL_DEFAULTS, enabled: true, model: 'a.gguf', timeoutMs: 2000, debounceMs: 0, maxTokens: 48, multiline: true, relatedCode: true, promptTokens: 3000, ...o });
const ctxAt = (text: string): CompletionContext => buildContext({ path: 'A.cs', text: text.replace('|', ''), offset: text.indexOf('|') });
const CODE = 'public class A\n{\n    public int Add(int a, int b)\n    {\n        return |\n    }\n}\n';

describe('LocalProvider', () => {
  it('streams FIM text from the backend and ends with stats', async () => {
    const be = new FakeBackend();
    const p = new LocalProvider(be, () => settings());
    const out: string[] = [];
    let done = false;
    for await (const c of p.fim({ prefix: 'return ', suffix: ';' }, new AbortController().signal)) {
      if (c.type === 'text') out.push(c.text);
      if (c.type === 'done') done = c.stats?.endpoint === '/infill';
    }
    expect(out.join('')).toBe('a + b;');
    expect(done).toBe(true);
    expect(be.requests[0].o).toMatchObject({ modelFile: 'a.gguf', context: 4096 });
    expect(be.requests[0].params.maxTokens).toBe(48);
  });

  it('abort stops the stream and reaches the backend', async () => {
    const be = new FakeBackend();
    be.hang = true;
    const p = new LocalProvider(be, () => settings());
    const ac = new AbortController();
    const got: string[] = [];
    const run = (async () => { for await (const c of p.fim({ prefix: 'x', suffix: '' }, ac.signal)) if (c.type === 'text') got.push(c.text); })();
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    await run;
    expect(got).toEqual([]);
    expect(be.cancelled).toBe(1);
  });

  it('errors from the model surface as AiError; no model selected is "not-ready"', async () => {
    const be = new FakeBackend();
    be.events = [{ requestId: 'r', kind: 'error', message: 'out of memory' }];
    const p = new LocalProvider(be, () => settings());
    await expect((async () => { for await (const _ of p.fim({ prefix: 'x', suffix: '' }, new AbortController().signal)) { /* drain */ } })()).rejects.toThrow('out of memory');
    const none = new LocalProvider(be, () => settings({ model: '' }));
    await expect((async () => { for await (const _ of none.fim({ prefix: 'x', suffix: '' }, new AbortController().signal)) { /* drain */ } })()).rejects.toMatchObject({ code: 'not-ready' });
  });

  it('health explains why it is unusable and dispose stops the process and removes listeners', async () => {
    const be = new FakeBackend();
    const p = new LocalProvider(be, () => settings());
    const s = new AbortController().signal;
    expect(await p.health(s)).toMatchObject({ ok: true, state: 'stopped' });
    be.serverState = 'ready';
    expect(await p.health(s)).toMatchObject({ ok: true, state: 'ready' });
    be.statusOverride = { allowed: false, reason: 'not writable' };
    expect(await p.health(s)).toMatchObject({ ok: false, message: 'not writable' });
    be.statusOverride = { engine: { installed: false, tag: 'b1', dir: null, missing: ['x'], sizeBytes: 1 } };
    expect((await p.health(s)).message).toMatch(/not installed/);
    be.statusOverride = {};
    expect((await new LocalProvider(be, () => settings({ model: '' })).health(s)).message).toMatch(/No model/);
    await p.dispose();
    expect(be.stops).toBe(1);
    expect(be.disposed).toBe(1);
  });
});

describe('ModelSource (ghost text)', () => {
  const make = (be: FakeBackend, s = settings()) => {
    const reg = new ProviderRegistry();
    const router = new TaskRouter(reg);
    reg.register(new LocalProvider(be, () => s));
    return new ModelSource({ router, settings: () => s, powerSave: () => false });
  };
  const run = async (src: ModelSource, ctx: CompletionContext, signal = new AbortController().signal): Promise<Suggestion[]> => {
    const out: Suggestion[] = [];
    for await (const x of src.provide(ctx, signal)) out.push(x);
    return out;
  };

  it('turns the model answer into one suggestion (partial identifier included)', async () => {
    const be = new FakeBackend();
    const [s] = await run(make(be), ctxAt(CODE));
    expect(s.text).toBe('a + b;');
    expect(s.sourceId).toBe('model');
    expect(s.pattern).toBe('model.fim');
    expect(s.confidence).toBeGreaterThan(0.6);
    const p = be.requests[0].params;
    expect(p.prefix.endsWith('return ')).toBe(true);
    expect(p.suffix.startsWith('\n    }')).toBe(true);
  });

  it('is silent when code follows the caret on the same line, when disabled, in power save or without a model', async () => {
    const be = new FakeBackend();
    expect(await run(make(be), ctxAt('public class A\n{\n    void M() { var x = | + 1; }\n}\n'))).toEqual([]);
    expect(be.requests).toHaveLength(0);
    const off = make(be, settings({ enabled: false }));
    expect(off.isEnabled()).toBe(false);
    expect(make(be, settings({ model: '' })).isEnabled()).toBe(false);
    const reg2 = new ProviderRegistry();
    reg2.register(new LocalProvider(be, () => settings()));
    const gated = (allowed: boolean) => new ModelSource({ router: new TaskRouter(reg2), settings: () => settings(), powerSave: () => false, engineAllowed: () => allowed });
    expect(gated(true).isEnabled()).toBe(true);
    expect(gated(false).isEnabled()).toBe(false); // not portable: nothing may run
    const reg = new ProviderRegistry();
    reg.register(new LocalProvider(be, () => settings()));
    expect(new ModelSource({ router: new TaskRouter(reg), settings: () => settings(), powerSave: () => true }).isEnabled()).toBe(false);
    expect(new ModelSource({ router: new TaskRouter(new ProviderRegistry()), settings: () => settings(), powerSave: () => false }).isEnabled()).toBe(false);
  });

  it('cancelling while the model works yields nothing and cancels the request', async () => {
    const be = new FakeBackend();
    be.hang = true;
    const ac = new AbortController();
    const r = run(make(be), ctxAt(CODE), ac.signal);
    await new Promise((x) => setTimeout(x, 10));
    ac.abort();
    expect(await r).toEqual([]);
    expect(be.cancelled).toBe(1);
  });

  it('trims run-on output against the text after the caret and limits lines', async () => {
    const be = new FakeBackend();
    be.events = [{ requestId: 'r', kind: 'delta', text: 'a + b;\n    }\n}\n\nclass Zed' }, { requestId: 'r', kind: 'done' }];
    const [s] = await run(make(be), ctxAt(CODE));
    expect(s.text).toBe('a + b;');
  });

  it('a failing model propagates (the orchestrator counts and benches it) but never throws on abort', async () => {
    const be = new FakeBackend();
    be.events = [{ requestId: 'r', kind: 'error', message: 'engine crashed' }];
    await expect(run(make(be), ctxAt(CODE))).rejects.toThrow('engine crashed');
  });
});

describe('orchestrator: slow sources', () => {
  const fastWith = (items: Suggestion[]): SuggestionSource => ({ id: 'guard', isEnabled: () => true, async *provide() { yield* items; } });
  const orch = (sources: SuggestionSource[]) => new GhostOrchestrator({ sources: () => sources, delayMs: () => 0 });
  const slow = (calls: { n: number }, text = 'MODEL'): SuggestionSource => ({ id: 'model', slow: true, budgetMs: 500, isEnabled: () => true, async *provide() { calls.n++; yield { text, sourceId: 'model', pattern: 'model.fim', confidence: 0.8 }; } });
  const sg = (text: string): Suggestion => ({ text, sourceId: 'guard', pattern: 'guard.null', confidence: 0.9 });

  it('the model is not asked when a cheap source already has a confident suggestion', async () => {
    const calls = { n: 0 };
    const r = await orch([fastWith([sg('fast();')]), slow(calls)]).suggest(ctxAt(CODE), new AbortController().signal);
    expect(r.map((x) => x.text)).toEqual(['fast();']);
    expect(calls.n).toBe(0);
  });

  it('the model fills in when the cheap sources have nothing, with its own (longer) budget', async () => {
    const calls = { n: 0 };
    const late: SuggestionSource = { id: 'model', slow: true, budgetMs: 1000, isEnabled: () => true, async *provide() { await new Promise((r) => setTimeout(r, 300)); calls.n++; yield { text: 'late();', sourceId: 'model', pattern: 'model.fim', confidence: 0.8 }; } };
    const r = await orch([fastWith([]), late]).suggest(ctxAt(CODE), new AbortController().signal);
    expect(r.map((x) => x.text)).toEqual(['late();']);
    expect(calls.n).toBe(1);
  });

  it('an empty answer after a model run is not cached (a cold-start timeout must not stick)', async () => {
    const calls = { n: 0 };
    const o = orch([fastWith([]), { id: 'model', slow: true, isEnabled: () => true, async *provide() { calls.n++; } }]);
    const c = ctxAt(CODE);
    await o.suggest(c, new AbortController().signal);
    await o.suggest(c, new AbortController().signal);
    expect(calls.n).toBe(2);
  });
});

describe('runtime / hook', () => {
  it('startAi registers the local provider and the ghost source; stopAi removes everything', async () => {
    const be = new FakeBackend();
    expect(aiExtraSources()).toEqual([]);
    const rt = startAi(be);
    expect(startAi(be)).toBe(rt);
    expect(rt.router.tryResolve('inlineCompletion')?.id).toBe('local-llama');
    expect(rt.router.tryResolve('chat')).toBeNull(); // not implemented yet: only inlineCompletion is served
    expect(aiExtraSources()).toHaveLength(1);
    await stopAi();
    expect(getAi()).toBeNull();
    expect(aiExtraSources()).toEqual([]);
    expect(be.stops).toBe(1);
    expect(be.disposed).toBe(1);
    setAiExtraSources([]);
  });
});

describe('TauriLocalBackend (request / cancel plumbing with a fake IPC)', () => {
  /** Plays the Rust side: every `ai_infill` call schedules events on the listener registered for `ai://infill`. */
  function fakeIpc(script: (id: string, emit: (e: Partial<InfillEvent>) => void) => void) {
    const listeners = new Map<string, Set<(p: unknown) => void>>();
    const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
    const ipc: Ipc = {
      async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
        calls.push({ cmd, args });
        if (cmd === 'ai_infill') {
          const id = (args!.request as { requestId: string }).requestId;
          const emit = (e: Partial<InfillEvent>): void => { for (const l of listeners.get('ai://infill') ?? []) l({ requestId: id, ...e }); };
          setTimeout(() => script(id, emit), 5);
        }
        if (cmd === 'ai_infill_cancel') { // Rust confirms a cancel with the job's last event
          const requestId = args!.requestId as string;
          setTimeout(() => { for (const l of listeners.get('ai://infill') ?? []) l({ requestId, kind: 'cancelled' }); }, 5);
        }
        return undefined as T;
      },
      async listen<T>(event: string, cb: (p: T) => void): Promise<() => void> {
        const set = listeners.get(event) ?? new Set();
        listeners.set(event, set);
        set.add(cb as (p: unknown) => void);
        return () => void set.delete(cb as (p: unknown) => void);
      },
    };
    return { ipc, calls, count: () => listeners.get('ai://infill')?.size ?? 0 };
  }
  const opts = { modelFile: 'a.gguf', threads: 0, context: 4096, idleMinutes: 10 };
  const params = { prefix: 'p', suffix: 's' };

  it('delivers deltas then done, and removes the native listener when the last request ends', async () => {
    const f = fakeIpc((_id, emit) => { emit({ kind: 'delta', text: 'ab' }); emit({ kind: 'delta', text: 'c' }); emit({ kind: 'done', tokensPredicted: 3 }); });
    const be = new TauriLocalBackend(f.ipc);
    const kinds: string[] = [];
    let text = '';
    for await (const e of be.infill(opts, params, new AbortController().signal)) { kinds.push(e.kind); text += e.text ?? ''; }
    expect(kinds).toEqual(['delta', 'delta', 'done']);
    expect(text).toBe('abc');
    expect(f.count()).toBe(0);
    expect(f.calls.find((c) => c.cmd === 'ai_infill')?.args).toMatchObject({ request: { modelFile: 'a.gguf', params } });
  });

  it('abort sends ai_infill_cancel with the request id and ends the stream; the listener is removed', async () => {
    const f = fakeIpc(() => { /* the model never answers */ });
    const be = new TauriLocalBackend(f.ipc);
    const ac = new AbortController();
    const seen: string[] = [];
    const run = (async () => { for await (const e of be.infill(opts, params, ac.signal)) seen.push(e.kind); })();
    await new Promise((r) => setTimeout(r, 20));
    expect(f.count()).toBe(1);
    ac.abort();
    await run;
    await new Promise((r) => setTimeout(r, 20));
    const start = f.calls.find((c) => c.cmd === 'ai_infill')!.args!.request as { requestId: string };
    expect(f.calls.find((c) => c.cmd === 'ai_infill_cancel')?.args).toEqual({ requestId: start.requestId });
    expect(seen).toEqual(['cancelled']);
    expect(f.count()).toBe(0);
  });

  it('an already aborted signal does not touch the native side', async () => {
    const f = fakeIpc(() => undefined);
    const ac = new AbortController();
    ac.abort();
    for await (const _ of new TauriLocalBackend(f.ipc).infill(opts, params, ac.signal)) { /* nothing */ }
    expect(f.calls).toEqual([]);
  });

  it('concurrent requests share one listener and do not see each other\'s events', async () => {
    const f = fakeIpc((id, emit) => { emit({ kind: 'delta', text: id }); emit({ kind: 'done' }); });
    const be = new TauriLocalBackend(f.ipc);
    const one = async (): Promise<string> => { let t = ''; for await (const e of be.infill(opts, params, new AbortController().signal)) t += e.text ?? ''; return t; };
    const [a, b] = await Promise.all([one(), one()]);
    expect(a).not.toBe(b);
    expect(a.startsWith('i') && b.startsWith('i')).toBe(true);
    expect(f.count()).toBe(0);
  });
});

describe('settings and catalog data', () => {
  it('defaults: off, bounded values', () => {
    const s = resolveLocal({});
    expect(s).toMatchObject({ enabled: false, model: '', threads: 0, context: 4096, idleMinutes: 10 });
    expect(resolveLocal({ 'ai.local.context': 1 }).context).toBeGreaterThanOrEqual(512);
    expect(LOCAL_DEFS.every((d) => d.key.startsWith('ai.local.') && d.category.join('/') === 'Editor/Smart Completion')).toBe(true);
  });

  it('catalog.json: unique ids, pinned revisions, 64-hex SHA-256, exact sizes, a license for every model (Rust validates the same rules)', () => {
    const c = JSON.parse(readFileSync('src-tauri/src/ai/catalog.json', 'utf8'));
    expect(c.engine.tag).toMatch(/^b\d+$/);
    expect(c.engine.asset.sha256).toMatch(/^[0-9a-f]{64}$/);
    const ids = new Set<string>();
    for (const m of c.models) {
      expect(ids.has(m.id)).toBe(false);
      ids.add(m.id);
      expect(m.revision).toMatch(/^[0-9a-f]{40}$/);
      expect(m.url).toBe(`https://huggingface.co/${m.repo}/resolve/${m.revision}/${m.file}`);
      expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(Number.isInteger(m.size) && m.size > 1e8).toBe(true);
      expect(m.license).toBeTruthy();
      expect(m.fim.template.prefix && m.fim.template.suffix && m.fim.template.middle).toBeTruthy();
    }
    expect(c.models.find((m: { id: string }) => m.id === 'qwen2.5-coder-0.5b-q8_0').sha256).toBe('d0f8cd6c49bab52a0abdbe47948518b1f4d9b1a8a2a6825099cea31cea10ac56');
  });
});
