import { describe, expect, it } from 'vitest';
import { ALLMAN, COMPACT, KR, ctxAt, orchestrator } from '@/features/smartcomplete/__tests__/ghostHarness';
import type { CompletionContext, Suggestion } from '@/features/smartcomplete/ghost/types';
import { ModelSource } from '../ghostSource';
import { LocalProvider } from '../providers/local/provider';
import { LOCAL_DEFAULTS, type LocalSettings } from '../providers/local/settings';
import { ProviderRegistry } from '../registry';
import { TaskRouter } from '../router';
import type { InfillEvent } from '../providers/local/backend';
import { FakeBackend } from './fakes';

const settings = (o: Partial<LocalSettings> = {}): LocalSettings => ({ ...LOCAL_DEFAULTS, enabled: true, model: 'a.gguf', timeoutMs: 2000, debounceMs: 0, maxTokens: 48, multiline: true, relatedCode: true, promptTokens: 3000, ...o });
const answer = (raw: string, step = 3): InfillEvent[] => {
  const out: InfillEvent[] = [];
  for (let i = 0; i < raw.length; i += step) out.push({ requestId: 'r', kind: 'delta', text: raw.slice(i, i + step) });
  out.push({ requestId: 'r', kind: 'done', tokensPredicted: 9, endpoint: '/infill' });
  return out;
};
function make(be: FakeBackend, s: LocalSettings, extra: Partial<ConstructorParameters<typeof ModelSource>[0]> = {}) {
  const reg = new ProviderRegistry();
  reg.register(new LocalProvider(be, () => s));
  return new ModelSource({ router: new TaskRouter(reg), settings: () => s, powerSave: () => false, ...extra });
}
const run = async (src: ModelSource, ctx: CompletionContext, signal = new AbortController().signal): Promise<Suggestion[]> => {
  const out: Suggestion[] = [];
  for await (const x of src.provide(ctx, signal)) out.push(x);
  return out;
};
const METHOD = 'public class A\n{\n    public int Add(int a, int b)\n    {\n        |\n    }\n}\n';

describe('post-processing of model answers', () => {
  it('removes code that repeats what follows the caret', async () => {
    const be = new FakeBackend();
    be.events = answer('return a + b;\n    }\n}\n');
    const [s] = await run(make(be, settings()), ctxAt(METHOD));
    expect(s.text).toBe('return a + b;');
  });
  it('stops generating at the end of the statement (the request is cancelled, no more tokens are read)', async () => {
    const be = new FakeBackend();
    be.events = answer('var x = a;\nvar y = b;\nvar z = x + y;\nreturn z;\n', 2);
    const [s] = await run(make(be, settings({ maxLines: 20 })), ctxAt(METHOD));
    expect(s.text).toBe('var x = a;');
    expect(be.cancelled).toBe(1);
  });
  it('closes a block that the token limit cut off and refuses a made-up member of a project type', async () => {
    const be = new FakeBackend();
    be.events = answer('foreach (var i in items)\n        {\n            Use(i);', 5);
    const [s] = await run(make(be, settings({ maxLines: 20 })), ctxAt(METHOD));
    expect(s.text).toBe('foreach (var i in items)\n        {\n            Use(i);\n        }');
    const be2 = new FakeBackend();
    be2.events = answer('return Settings.Hight;');
    const files = { 'S.cs': 'public class Settings { public static int Height => 1; }' };
    expect(await run(make(be2, settings()), ctxAt(METHOD, files))).toEqual([]);
    const be3 = new FakeBackend();
    be3.events = answer('return Settings.Height;');
    expect((await run(make(be3, settings()), ctxAt(METHOD, files)))[0].text).toBe('return Settings.Height;');
  });
  it('single-line mode takes the first line only and drops a line that opens a block', async () => {
    const be = new FakeBackend();
    be.events = answer('return a + b;\nreturn 0;');
    expect((await run(make(be, settings({ multiline: false })), ctxAt(METHOD)))[0].text).toBe('return a + b;');
    const be2 = new FakeBackend();
    be2.events = answer('if (a > b) {\n    return a;\n}');
    expect(await run(make(be2, settings({ multiline: false })), ctxAt(METHOD))).toEqual([]);
  });
});

describe('settings honoured by the source', () => {
  it('language switches: C# and XAML separately', async () => {
    const be = new FakeBackend();
    const cs = ctxAt(METHOD);
    expect(await run(make(be, settings({ langCs: false })), cs)).toEqual([]);
    expect(be.requests).toHaveLength(0);
    const xaml = { ...cs, path: 'View.xaml' };
    expect(await run(make(be, settings({ langXaml: false })), xaml)).toEqual([]);
    expect(be.requests).toHaveLength(0);
    expect(await run(make(be, settings({ langCs: false, langXaml: true })), xaml)).toHaveLength(1);
    expect(be.requests[0].params.prefix).toContain('Add');
  });
  it('debounce: waits first, and a request that is superseded during the wait never reaches the model', async () => {
    const be = new FakeBackend();
    const waited: number[] = [];
    const src = make(be, settings({ debounceMs: 300 }), { sleep: async (ms) => { waited.push(ms); return true; } });
    await run(src, ctxAt(METHOD));
    expect(waited).toEqual([300]);
    const ac = new AbortController();
    const real = make(be, settings({ debounceMs: 50 }));
    const p = run(real, ctxAt(METHOD), ac.signal);
    ac.abort();
    expect(await p).toEqual([]);
    expect(be.requests).toHaveLength(1); // only the first
  });
  it('the orchestrator budget includes the debounce', () => {
    expect(make(new FakeBackend(), settings({ timeoutMs: 2000, debounceMs: 300 })).budgetMs).toBe(2550);
  });
  it('power save: pause / stop stop asking, allow keeps working', () => {
    const be = new FakeBackend();
    for (const [policy, enabled] of [['pause', false], ['stop', false], ['allow', true]] as const) {
      expect(make(be, settings({ powerSave: policy }), { powerSave: () => true }).isEnabled()).toBe(enabled);
      expect(make(be, settings({ powerSave: policy }), { powerSave: () => false }).isEnabled()).toBe(true);
    }
  });
  it('off means off: a disabled source is never asked and the backend never starts', async () => {
    const be = new FakeBackend();
    const src = make(be, settings({ enabled: false }));
    expect(src.isEnabled()).toBe(false);
    const orch = orchestrator({ sources: () => [src] });
    expect(await orch.suggest(ctxAt(METHOD), new AbortController().signal)).toEqual([]);
    expect(be.calls).toEqual([]);
    expect(be.requests).toEqual([]);
  });
});

describe('layer 1 first', () => {
  it('a quick pattern suggestion is shown and the model is not even asked (it cannot replace what the user is reading)', async () => {
    const be = new FakeBackend();
    const cheap = { id: 'pattern', isEnabled: () => true, async *provide() { yield { text: 'return a + b;', sourceId: 'pattern', pattern: 'p.x', confidence: 0.9 }; } };
    const orch = orchestrator({ sources: () => [cheap, make(be, settings())] });
    const r = await orch.suggest(ctxAt(METHOD), new AbortController().signal);
    expect(r.map((x) => x.sourceId)).toEqual(['pattern']);
    expect(be.requests).toHaveLength(0);
    // with nothing cheap to offer, the model is the fallback
    const nothing = { id: 'pattern', isEnabled: () => true, async *provide() { /* no suggestion */ } };
    const r2 = await orchestrator({ sources: () => [nothing, make(be, settings())] }).suggest(ctxAt(METHOD), new AbortController().signal);
    expect(r2.map((x) => x.sourceId)).toEqual(['model']);
    expect(be.requests).toHaveLength(1);
  });
});

describe('cancellation', () => {
  it('a newer request cancels the older one in the backend', async () => {
    const be = new FakeBackend();
    be.hang = true;
    const orch = orchestrator({ sources: () => [make(be, settings())] });
    const a = new AbortController();
    const p1 = orch.suggest(ctxAt(METHOD), a.signal);
    await new Promise((r) => setTimeout(r, 30));
    a.abort();
    expect(await p1).toEqual([]);
    expect(be.cancelled).toBe(1);
  });
  it('a model that fails is contained: the orchestrator answers [] and Roslyn completion is untouched', async () => {
    const be = new FakeBackend();
    be.events = [{ requestId: 'r', kind: 'error', message: 'out of memory' }];
    const errors: string[] = [];
    const orch = orchestrator({ sources: () => [make(be, settings())], onError: (id) => errors.push(id) });
    expect(await orch.suggest(ctxAt(METHOD), new AbortController().signal)).toEqual([]);
    expect(errors).toEqual(['model']);
  });
  it('a failure caused by switching the model while the request runs is not counted against the source', async () => {
    const s = settings();
    const be = new FakeBackend();
    be.events = [{ requestId: 'r', kind: 'error', message: 'the model server was stopped' }];
    const orig = be.infill.bind(be);
    be.infill = (o, p, sig) => { s.model = 'b.gguf'; return orig(o, p, sig); }; // the user picks another model while the request is in flight
    const errors: string[] = [];
    const orch = orchestrator({ sources: () => [make(be, s)], onError: (id) => errors.push(id) });
    expect(await orch.suggest(ctxAt(METHOD), new AbortController().signal)).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe('three user styles', () => {
  const GUARD = 'public class X\n{\n    public void F(Order o)\n    {\n        |\n    }\n}\npublic class Order { }\n';
  const raw = 'if (o == null)\n        {\n            throw new ArgumentNullException(nameof(o));\n        }';
  const textFor = async (style: typeof ALLMAN, indent: string): Promise<string> => {
    const be = new FakeBackend();
    be.events = answer(raw, 7);
    const ctx = ctxAt(GUARD, {}, {}, { styleIndent: indent });
    const r = await orchestrator({ sources: () => [make(be, settings())], style: () => style, minScore: 0.4 }).suggest(ctx, new AbortController().signal);
    return r[0]?.text ?? '';
  };
  it('the model text is restyled to the file\'s habits (brace placement, one-line guards) but its null comparison is kept as written (== may be overloaded, SC-10)', async () => {
    const allman = await textFor(ALLMAN, 's4');
    const kr = await textFor(KR, 's2');
    const compact = await textFor(COMPACT, 'tab');
    expect(allman.split('\n')[0]).toBe('if (o == null)'); // not rewritten to `is null`: without type information that could change the meaning
    expect(allman).toContain('\n        {\n');
    expect(kr.split('\n')[0]).toBe('if (o == null) {');
    expect(compact).toBe('if (o == null) throw new ArgumentNullException(nameof(o));');
  });
});
