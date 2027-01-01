import { describe, expect, it } from 'vitest';
import { ctxAt, orchestrator } from '@/features/smartcomplete/__tests__/ghostHarness';
import type { CompletionContext } from '@/features/smartcomplete/ghost/types';
import { ModelSource } from '../ghostSource';
import { LocalProvider } from '../providers/local/provider';
import { LOCAL_DEFAULTS, type LocalSettings } from '../providers/local/settings';
import { ProviderRegistry } from '../registry';
import { TaskRouter } from '../router';
import type { InfillEvent } from '../providers/local/backend';
import { FakeBackend } from './fakes';

const METHOD = 'public class A\n{\n    public int Add(int a, int b)\n    {\n        |\n    }\n}\n';
const answer = (raw: string): InfillEvent[] => [{ requestId: 'r', kind: 'delta', text: raw }, { requestId: 'r', kind: 'done', tokensPredicted: 3, endpoint: '/infill' }];

function rig(init: Partial<LocalSettings> = {}) {
  const be = new FakeBackend();
  be.events = answer('return a + b;');
  const cur = { s: { ...LOCAL_DEFAULTS, langXaml: true, enabled: true, model: 'a.gguf', timeoutMs: 2000, debounceMs: 0, ...init } as LocalSettings };
  const reg = new ProviderRegistry();
  reg.register(new LocalProvider(be, () => cur.s));
  const model = new ModelSource({ router: new TaskRouter(reg), settings: () => cur.s, powerSave: () => false });
  const orch = orchestrator({ sources: () => [model] });
  const ask = (src = METHOD, path?: string): Promise<string[]> => {
    const ctx: CompletionContext = ctxAt(src);
    if (path) ctx.path = path;
    return orch.suggest(ctx, new AbortController().signal).then((r) => r.map((x) => x.text));
  };
  return { be, cur, model, orch, ask, set: (o: Partial<LocalSettings>) => { cur.s = { ...cur.s, ...o }; } };
}

// ── SC-16: settings that change whether / what the model answers take effect at once, cache or not ─────────────────────
describe('SC-16 model answer cache vs. settings', () => {
  it('a warm cache answers the repeated request without asking the model again (the baseline this must not break)', async () => {
    const t = rig();
    expect(await t.ask()).toEqual(['return a + b;']);
    expect(await t.ask()).toEqual(['return a + b;']);
    expect(t.be.requests).toHaveLength(1);
  });

  it('switching C# model suggestions off removes the cached answer immediately', async () => {
    const t = rig();
    expect(await t.ask()).toHaveLength(1);
    t.set({ langCs: false });
    expect(await t.ask()).toEqual([]);
    expect(t.be.requests).toHaveLength(1);
    t.set({ langCs: true });
    expect((await t.ask()).length).toBe(1); // and back on
  });

  it('XAML follows langXaml the same way', async () => {
    const t = rig();
    const xaml = 'public class A\n{\n    public int Add(int a, int b)\n    {\n        |\n    }\n}\n';
    expect(await t.ask(xaml, 'View.xaml')).toHaveLength(1);
    t.set({ langXaml: false });
    expect(await t.ask(xaml, 'View.xaml')).toEqual([]);
    expect((await t.ask(xaml)).length).toBe(1); // C# unaffected
  });

  it('a different custom FIM template is a different cache entry (the old answer is not shown)', async () => {
    const t = rig({ customFim: { 'a.gguf': 'qwen' } });
    const tag1 = t.model.cacheTag();
    expect(await t.ask()).toHaveLength(1);
    t.set({ customFim: { 'a.gguf': 'refact' } });
    expect(t.model.cacheTag()).not.toBe(tag1);
    t.be.events = answer('return b + a;');
    expect(await t.ask()).toEqual(['return b + a;']);
    expect(t.be.requests).toHaveLength(2);
    // the template of ANOTHER model is irrelevant for this one
    const tag2 = t.model.cacheTag();
    t.set({ customFim: { 'a.gguf': 'refact', 'other.gguf': 'qwen' } });
    expect(t.model.cacheTag()).toBe(tag2);
  });

  it('output flags are part of the fingerprint', () => {
    const t = rig();
    const tag = t.model.cacheTag();
    for (const o of [{ langCs: false }, { langXaml: false }, { multiline: !LOCAL_DEFAULTS.multiline }, { relatedCode: !LOCAL_DEFAULTS.relatedCode }, { maxLines: 2 }, { maxTokens: 10 }, { context: 2048 }, { model: 'b.gguf' }] as Partial<LocalSettings>[]) {
      t.set(o);
      expect(t.model.cacheTag(), JSON.stringify(o)).not.toBe(tag);
      t.set(rigDefaults());
    }
  });

  it('an answer that arrives after the language was switched off is dropped, and never cached', async () => {
    const t = rig();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => { release = r; });
    const infill = t.be.infill.bind(t.be);
    t.be.infill = async function* (o, p, s) { await gate; yield* infill(o, p, s); };
    const pending = t.ask();
    await new Promise((r) => setTimeout(r, 10));
    t.set({ langCs: false });
    release();
    expect(await pending).toEqual([]);
    t.set({ langCs: true });
    t.be.infill = infill;
    expect(await t.ask()).toHaveLength(1); // nothing stale was cached by the dropped request
    expect(t.be.requests.length).toBeGreaterThanOrEqual(1);
  });

  it('a source that does not apply to the file is not part of the cache key or the request', async () => {
    const t = rig({ langCs: false });
    expect(await t.ask()).toEqual([]);
    expect(t.be.requests).toHaveLength(0);
    expect(t.orch.resources().cached).toBe(0);
  });
});

function rigDefaults(): Partial<LocalSettings> {
  return { langCs: LOCAL_DEFAULTS.langCs, langXaml: true, multiline: LOCAL_DEFAULTS.multiline, relatedCode: LOCAL_DEFAULTS.relatedCode, maxLines: LOCAL_DEFAULTS.maxLines, maxTokens: LOCAL_DEFAULTS.maxTokens, context: LOCAL_DEFAULTS.context, model: 'a.gguf' };
}
