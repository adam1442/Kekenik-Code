import { describe, expect, it } from 'vitest';
import { buildContext } from '@/features/smartcomplete/ghost/context';
import type { CompletionContext } from '@/features/smartcomplete/ghost/types';
import { ProjectIndex } from '@/features/smartcomplete/index/projectIndex';
import { ContextBuilder } from '../context';
import { ModelSource } from '../ghostSource';
import { LocalProvider } from '../providers/local/provider';
import { LOCAL_DEFAULTS, type LocalSettings } from '../providers/local/settings';
import { ContextSourceRegistry, ProviderRegistry } from '../registry';
import { TaskRouter } from '../router';
import { nearbyTypeNames, outlineOf, ProjectTypesSource } from '../sources/projectTypes';
import { FakeBackend } from './fakes';

const CUSTOMER = `namespace Shop;
public class Customer : Person
{
    private int _secret;
    public string Name { get; set; }
    public Order Place(Cart cart, int qty) { return null; }
    public async Task SaveAsync() { }
}
`;
const CODE = 'namespace Shop;\npublic class Checkout\n{\n    void Run(Customer c)\n    {\n        c.|\n    }\n}\n';
const ctxAt = (text: string, index: ProjectIndex | null): CompletionContext => ({ ...buildContext({ path: 'C:/p/Checkout.cs', text: text.replace('|', ''), offset: text.indexOf('|') }), project: index });
const settings = (o: Partial<LocalSettings> = {}): LocalSettings => ({ ...LOCAL_DEFAULTS, enabled: true, model: 'a.gguf', timeoutMs: 2000, debounceMs: 0, maxTokens: 48, multiline: true, relatedCode: true, promptTokens: 3000, ...o });
const indexWith = (...files: [string, string][]): ProjectIndex => { const i = new ProjectIndex({ maxBytes: 8_000_000 }); for (const [p, t] of files) i.setCs(p, t); i.markReady(); return i; };
const sig = new AbortController().signal;

describe('related code (ProjectTypesSource)', () => {
  it('lists PascalCase names nearest to the caret first and skips framework noise', () => {
    const text = 'Far x; ' + 'a'.repeat(50) + ' Task Near; Customer.|';
    expect(nearbyTypeNames(text.replace('|', ''), text.indexOf('|'))).toEqual(['Customer', 'Near', 'Far']);
  });

  it('outlines declarations only: no bodies, no private members', () => {
    const idx = indexWith(['C:/p/Customer.cs', CUSTOMER]);
    const out = outlineOf(idx.typeNamed('Customer')[0]);
    expect(out).toContain('public class Customer : Person');
    expect(out).toContain('public string Name { get; set; }');
    expect(out).toContain('public Order Place(Cart cart, int qty);');
    expect(out).toContain('public async Task SaveAsync();');
    expect(out).not.toContain('_secret');
    expect(out).not.toContain('return null');
  });

  it('returns types declared in other files, never the current file, ambiguous or unknown names', async () => {
    const idx = indexWith(['C:/p/Customer.cs', CUSTOMER], ['C:/p/Checkout.cs', CODE.replace('|', '')], ['C:/p/A.cs', 'namespace X { class Twin {} }'], ['C:/p/B.cs', 'namespace Y { class Twin {} }']);
    const src = new ProjectTypesSource();
    const c = ctxAt(CODE + '// Twin Checkout Unknown\n', idx);
    const items = await src.collect({ task: 'inlineCompletion', path: c.path, text: c.text, offset: c.offset, workspace: idx, budgetTokens: 500 }, sig);
    expect(items.map((i) => i.label)).toEqual(['Customer.cs']);
    expect(items[0].text).toContain('class Customer');
    expect(await src.collect({ task: 'inlineCompletion', path: c.path, text: c.text, offset: c.offset, budgetTokens: 500 }, sig)).toEqual([]);
    expect(await src.collect({ task: 'inlineCompletion', path: c.path, text: c.text, offset: c.offset, workspace: {}, budgetTokens: 500 }, sig)).toEqual([]);
  });

  it('respects the token budget through the ContextBuilder', async () => {
    const idx = indexWith(['C:/p/Customer.cs', CUSTOMER]);
    const reg = new ContextSourceRegistry();
    reg.register(new ProjectTypesSource());
    const c = ctxAt(CODE, idx);
    const req = { task: 'inlineCompletion' as const, path: c.path, text: c.text, offset: c.offset, workspace: idx };
    expect((await new ContextBuilder(reg).build({ ...req, budgetTokens: 400 }, sig)).items).toHaveLength(1);
    expect((await new ContextBuilder(reg).build({ ...req, budgetTokens: 10 }, sig)).items).toHaveLength(0);
  });
});

describe('ModelSource + related code', () => {
  const make = (be: FakeBackend, s: LocalSettings) => {
    const reg = new ProviderRegistry();
    reg.register(new LocalProvider(be, () => s));
    const sources = new ContextSourceRegistry();
    sources.register(new ProjectTypesSource());
    const builder = new ContextBuilder(sources);
    const budgets: number[] = [];
    const src = new ModelSource({
      router: new TaskRouter(reg),
      settings: () => s,
      powerSave: () => false,
      extra: async (ctx, signal, budgetTokens) => { budgets.push(budgetTokens); return (await builder.build({ task: 'inlineCompletion', path: ctx.path, text: ctx.text, offset: ctx.offset, workspace: ctx.project, budgetTokens }, signal)).items; },
    });
    return { src, budgets };
  };
  const drain = async (src: ModelSource, ctx: CompletionContext): Promise<void> => { for await (const _ of src.provide(ctx, sig)) { /* drain */ } };

  it('sends the outlines as input_extra and leaves room for them in the context', async () => {
    const idx = indexWith(['C:/p/Customer.cs', CUSTOMER]);
    const be = new FakeBackend();
    const { src, budgets } = make(be, settings());
    await drain(src, ctxAt(CODE.replace('c.|', 'var x = |'), idx));
    expect(budgets).toEqual([384]);
    const extra = be.requests[0].params.extra;
    expect(extra).toHaveLength(1);
    expect(extra![0]).toMatchObject({ filename: 'Customer.cs' });
    expect(extra![0].text).toContain('public Order Place(');
  });

  it('is off with relatedCode=false and without an index; a failing source never blocks the answer', async () => {
    const be = new FakeBackend();
    const off = make(be, settings({ relatedCode: false }));
    await drain(off.src, ctxAt(CODE.replace('c.|', 'var x = |'), indexWith(['C:/p/Customer.cs', CUSTOMER])));
    expect(off.budgets).toEqual([]);
    expect(be.requests[0].params.extra).toBeUndefined();
    const on = make(be, settings());
    await drain(on.src, ctxAt(CODE.replace('c.|', 'var x = |'), null));
    expect(be.requests[1].params.extra).toBeUndefined();
    expect(be.requests).toHaveLength(2);
  });
});
