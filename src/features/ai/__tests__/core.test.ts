import { describe, expect, it } from 'vitest';
import { ContextBuilder, estimateTokens } from '../context';
import { applyEdits, describeEdit, invertEdits, positionAt } from '../edits';
import { ContextSourceRegistry, ProviderRegistry, ToolRegistry } from '../registry';
import { TaskRouter } from '../router';
import { AiError, type AiChunk, type AiProvider, type ContextItem, type ContextSource } from '../types';
import { caps, FakeProvider } from './fakes';

const collect = async (it: AsyncIterable<AiChunk>): Promise<string> => {
  let s = '';
  for await (const c of it) if (c.type === 'text') s += c.text;
  return s;
};
const sig = (): AbortSignal => new AbortController().signal;

describe('ProviderRegistry', () => {
  it('rejects duplicate ids, lists in registration order and notifies subscribers', () => {
    const r = new ProviderRegistry();
    let n = 0;
    const off = r.subscribe(() => n++);
    r.register(new FakeProvider('a', caps('fim')));
    r.register(new FakeProvider('b', caps('chat')));
    expect(() => r.register(new FakeProvider('a', caps('fim')))).toThrow(/already registered/);
    expect(r.list().map((p) => p.id)).toEqual(['a', 'b']);
    expect(n).toBe(2);
    off();
    expect(r.listenerCount).toBe(0);
  });

  it('unregister disposes the provider; disposeAll empties the registry', async () => {
    const r = new ProviderRegistry();
    const a = new FakeProvider('a', caps('fim'));
    const b = new FakeProvider('b', caps('fim'));
    r.register(a);
    r.register(b);
    await r.unregister('a');
    expect(a.disposed).toBe(1);
    expect(r.get('a')).toBeUndefined();
    await r.disposeAll();
    expect(b.disposed).toBe(1);
    expect(r.size).toBe(0);
  });

  it('a throwing dispose does not break unregistering', async () => {
    const r = new ProviderRegistry();
    const bad: AiProvider = { id: 'bad', label: 'bad', capabilities: caps('fim'), health: async () => ({ ok: true, state: 'ready' }), dispose: async () => { throw new Error('boom'); } };
    r.register(bad);
    await expect(r.unregister('bad')).resolves.toBeUndefined();
    expect(r.size).toBe(0);
  });
});

describe('TaskRouter', () => {
  it('routes each task to a provider that has the required capabilities', () => {
    const r = new ProviderRegistry();
    const router = new TaskRouter(r);
    r.register(new FakeProvider('fimOnly', caps('fim')));
    r.register(new FakeProvider('chatty', caps('chat')));
    r.register(new FakeProvider('agent', caps('chat', 'tools')));
    expect(router.resolve('inlineCompletion').id).toBe('fimOnly');
    expect(router.resolve('chat').id).toBe('chatty');
    expect(router.resolve('fixError').id).toBe('chatty');
    expect(router.resolve('editFile').id).toBe('agent'); // chat + tools
  });

  it('explicit routes are validated; a missing provider or capability is a clear error, never a silent fallback', () => {
    const r = new ProviderRegistry();
    const router = new TaskRouter(r);
    r.register(new FakeProvider('a', caps('fim')));
    r.register(new FakeProvider('b', caps('fim')));
    router.setRoute('inlineCompletion', 'b');
    expect(router.resolve('inlineCompletion').id).toBe('b');
    router.setRoute('chat', 'a');
    expect(() => router.resolve('chat')).toThrow(AiError);
    try { router.resolve('chat'); } catch (e) { expect((e as AiError).code).toBe('missing-capability'); }
    router.setRoute('inlineCompletion', 'gone');
    try { router.resolve('inlineCompletion'); } catch (e) { expect((e as AiError).code).toBe('provider-missing'); }
    router.setRoute('inlineCompletion', null);
    expect(router.resolve('inlineCompletion').id).toBe('a');
  });

  it('no provider: tryResolve is null, resolve throws no-provider, health reports unavailable', async () => {
    const router = new TaskRouter(new ProviderRegistry());
    expect(router.tryResolve('inlineCompletion')).toBeNull();
    expect(() => router.resolve('inlineCompletion')).toThrow(/No AI provider/);
    expect((await router.health('chat', sig())).ok).toBe(false);
  });

  it('a new provider (FakeProvider) serves chat and fim through the unchanged core', async () => {
    const r = new ProviderRegistry();
    const router = new TaskRouter(r);
    const fake = new FakeProvider('fake', caps('fim', 'chat'), 'hello world');
    r.register(fake);
    expect(await collect(router.fim('inlineCompletion', { prefix: 'p', suffix: 's' }, sig()))).toBe('helloworld');
    expect(await collect(router.chat('chat', { messages: [{ role: 'user', content: 'hi' }] }, sig()))).toBe('chat:hi');
    expect(fake.fimCalls[0].prefix).toBe('p');
  });

  it('cancellation reaches the provider and ends the stream', async () => {
    const r = new ProviderRegistry();
    const router = new TaskRouter(r);
    const fake = new FakeProvider('fake', caps('fim'), 'a b c d e f g h i j');
    r.register(fake);
    const ac = new AbortController();
    let n = 0;
    for await (const c of router.fim('inlineCompletion', { prefix: '', suffix: '' }, ac.signal)) {
      if (c.type === 'text' && ++n === 2) ac.abort();
    }
    expect(n).toBeLessThan(5);
    expect(fake.aborted).toBe(1);
  });
});

describe('ToolRegistry / ContextSourceRegistry', () => {
  it('register by name / id with duplicate protection', () => {
    const t = new ToolRegistry();
    const tool = { name: 'readFile', description: '', inputSchema: {}, requiresApproval: false, run: async () => ({ ok: true, content: '' }) };
    t.register(tool);
    expect(() => t.register(tool)).toThrow();
    expect(t.get('readFile')).toBe(tool);
    const c = new ContextSourceRegistry();
    c.register({ id: 's', collect: async () => [] });
    c.unregister('s');
    expect(c.size).toBe(0);
  });
});

const item = (id: string, text: string, priority: number, trim?: ContextItem['trim']): ContextItem => ({ id, kind: 'text', label: id, text, priority, trim });
const src = (id: string, items: ContextItem[] | (() => Promise<ContextItem[]>)): ContextSource => ({ id, collect: async () => (typeof items === 'function' ? items() : items) });

describe('ContextBuilder', () => {
  const req = (budgetTokens: number) => ({ task: 'inlineCompletion' as const, budgetTokens });

  it('packs by priority inside the token budget and reports what was dropped', async () => {
    const reg = new ContextSourceRegistry();
    reg.register(src('a', [item('low', 'x'.repeat(350), 0.1), item('high', 'y'.repeat(350), 0.9)])); // 100 tokens each
    reg.register(src('b', [item('mid', 'z'.repeat(350), 0.5)]));
    const b = await new ContextBuilder(reg).build(req(250), sig());
    expect(b.items.map((i) => i.id)).toEqual(['high', 'mid']);
    expect(b.dropped).toEqual(['low']);
    expect(b.usedTokens).toBeLessThanOrEqual(250);
    expect(estimateTokens('x'.repeat(350))).toBe(100);
  });

  it('trims items that allow it, keeping the requested end', async () => {
    const reg = new ContextSourceRegistry();
    reg.register(src('a', [item('file', 'S' + 'm'.repeat(1000) + 'E', 0.9, 'start')]));
    const b = await new ContextBuilder(reg).build(req(100), sig());
    expect(b.items).toHaveLength(1);
    expect(b.items[0].text.endsWith('E')).toBe(true);
    expect(b.items[0].text.length).toBeLessThan(400);
  });

  it('ignores failing and hanging sources without failing the build', async () => {
    const reg = new ContextSourceRegistry();
    reg.register(src('ok', [item('i', 'abc', 0.5)]));
    reg.register(src('bad', async () => { throw new Error('boom'); }));
    reg.register({ id: 'hang', collect: (_r, s) => new Promise((_res, rej) => s.addEventListener('abort', () => rej(new Error('aborted')))) });
    const b = await new ContextBuilder(reg, { sourceTimeoutMs: 30 }).build(req(100), sig());
    expect(b.items.map((i) => i.id)).toEqual(['i']);
    expect(b.errors.map((e) => e.source).sort()).toEqual(['bad', 'hang']);
  });

  it('an aborted build returns nothing and no errors for the abort itself', async () => {
    const reg = new ContextSourceRegistry();
    reg.register(src('a', [item('i', 'abc', 0.5)]));
    const ac = new AbortController();
    ac.abort();
    const b = await new ContextBuilder(reg).build(req(100), ac.signal);
    expect(b.items).toEqual([]);
    expect(b.errors).toEqual([]);
  });
});

describe('workspace edits', () => {
  const text = 'line one\nline two\nline three\n';
  const edits = [
    { path: 'a.cs', range: { start: { line: 0, character: 5 }, end: { line: 0, character: 8 } }, newText: '1' },
    { path: 'a.cs', range: { start: { line: 2, character: 0 }, end: { line: 2, character: 4 } }, newText: 'LINE\nextra' },
  ];

  it('applies and inverts (undo restores the original)', () => {
    const after = applyEdits(text, edits);
    expect(after).toBe('line 1\nline two\nLINE\nextra three\n');
    expect(applyEdits(after, invertEdits(text, edits))).toBe(text);
  });

  it('rejects overlapping or reversed edits and describes a workspace edit', () => {
    const r = (a: number, b: number) => ({ path: 'a', range: { start: { line: 0, character: a }, end: { line: 0, character: b } }, newText: 'x' });
    expect(() => applyEdits(text, [r(0, 4), r(2, 6)])).toThrow(/Overlapping/);
    expect(() => applyEdits(text, [r(4, 2)])).toThrow(/Invalid/);
    expect(describeEdit({ label: 'x', edits })).toBe('2 edits in 1 file');
    expect(positionAt(text, 9)).toEqual({ line: 1, character: 0 });
  });
});
