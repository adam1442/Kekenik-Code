import { afterEach, describe, expect, it, vi } from 'vitest';
import { BehaviorStats, multiplierOf, sanitizeBehavior } from '../ghost/behavior';
import { buildContext } from '../ghost/context';
import { EditTracker } from '../ghost/editTracker';
import { GhostOrchestrator } from '../ghost/orchestrator';
import { ghostSuppressed, isPostfixPending, tabAction, type KeyState } from '../ghost/state';
import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';
import { ALLMAN, COMPACT, KR, ctxAt, orchestrator, suggest } from './ghostHarness';

const KEYS: KeyState = { suggestVisible: false, snippetActive: false, ghostVisible: false, postfixPending: false, closerAhead: false, inIndent: false };

const METHOD = `using System;
namespace App;
public class OrderService
{
    public void Place(Order order, string note, int count)
    {
        |
    }
}
public class Order { }
`;

describe('context', () => {
  it('finds member, params, locals and partial', () => {
    const c = ctxAt(`class A\n{\n    void M(int a, List<string> names)\n    {\n        var x = 1;\n        Cons|\n    }\n}\n`);
    expect(c.inCode).toBe(true);
    expect(c.member).toMatchObject({ kind: 'method', name: 'M', depth: 0 });
    expect(c.member?.params.map((p) => [p.type, p.name])).toEqual([['int', 'a'], ['List<string>', 'names']]);
    expect(c.type).toMatchObject({ name: 'A', kind: 'class', atMemberLevel: false });
    expect(c.partial).toBe('Cons');
    expect(c.atStatementStart).toBe(true);
    expect([...c.locals]).toEqual(expect.arrayContaining(['a', 'names', 'x']));
  });
  it('is member level between members (no member)', () => {
    const c = ctxAt('class A : IDisposable\n{\n    int _x;\n    |\n}\n');
    expect(c.member).toBeUndefined();
    expect(c.type).toMatchObject({ name: 'A', atMemberLevel: true, bases: ['IDisposable'] });
  });
  it.each([
    ['line comment', 'class A { void M() {\n    // hello |\n} }'],
    ['block comment', 'class A { void M() {\n    /* hel|lo */\n} }'],
    ['string', 'class A { void M() {\n    var s = "abc|";\n} }'],
    ['unterminated string', 'class A { void M() {\n    var s = "abc|\n} }'],
    ['verbatim string', 'class A { void M() {\n    var s = @"a\nb|";\n} }'],
    ['interpolated text', 'class A { void M() {\n    var s = $"x {1} y|";\n} }'],
    ['char', "class A { void M() {\n    var c = '|';\n} }"],
    ['preprocessor', 'class A {\n#if DEBUG |\n}'],
  ])('is not code in a %s', (_n, src) => {
    expect(ctxAt(src).inCode).toBe(false);
  });
  it('is code after a closed comment on the previous line', () => {
    expect(ctxAt('class A { void M() {\n    // c\n    |\n} }').inCode).toBe(true);
  });
});

describe('orchestrator: never in comment / string', () => {
  it.each([
    ['comment', METHOD.replace('        |', '        // |')],
    ['string', METHOD.replace('        |', '        var s = "|";')],
  ])('returns nothing inside a %s even though a source would fire', async (_n, src) => {
    const ran = vi.fn();
    const src2: SuggestionSource = { id: 'guard', isEnabled: () => true, async *provide() { ran(); yield { text: 'x', sourceId: 'guard', pattern: 'p', confidence: 1 }; } };
    expect(await suggest(src, {}, { sources: () => [src2] })).toEqual([]);
    expect(ran).not.toHaveBeenCalled();
  });
});

describe('orchestrator: three user styles for the same guard clause', () => {
  const run = (style: object | null, indent?: string) => orchestrator({ style: () => style as never }).suggest(ctxAt(METHOD, {}, {}, { styleIndent: indent }), new AbortController().signal);
  it('Allman + `is null` + braces', async () => {
    const [s] = await run(ALLMAN);
    expect(s.text).toBe('if (order is null)\n        {\n            throw new ArgumentNullException(nameof(order));\n        }\n        if (note is null)\n        {\n            throw new ArgumentNullException(nameof(note));\n        }');
  });
  it('K&R + 2-space indent: braces follow the file; `Order` is a user type, so `is null` is kept (SC-10: no proof that its `==` is not overloaded)', async () => {
    const [s] = await run(KR, 's2');
    expect(s.text).toContain('if (order is null) {');
    expect(s.text).toContain('throw new ArgumentNullException(nameof(order));');
    expect(s.text).not.toContain('== null');
  });
  it('compact one-line guards (the null-check form stays `is null` for the user type, SC-10)', async () => {
    const [s] = await run(COMPACT);
    expect(s.text.split('\n')[0]).toMatch(/^if \(order is null\) throw new ArgumentNullException\(nameof\(order\)\);/);
  });
  it('no style evidence → left exactly as generated', async () => {
    const [s] = await run(null);
    expect(s.text.split('\n')[0]).toBe('if (order is null)');
  });
});

describe('orchestrator: scoring, dedupe, cancellation, isolation', () => {
  const mk = (id: string, items: Partial<Suggestion>[], delay = 0): SuggestionSource => ({ id, isEnabled: () => true, async *provide() { if (delay) await new Promise((r) => setTimeout(r, delay)); for (const i of items) yield { text: 't', sourceId: id, pattern: 'p', confidence: 0.9, ...i }; } });
  const ctx = (): CompletionContext => ctxAt(METHOD);
  afterEach(() => vi.useRealTimers());

  it('drops low-confidence suggestions', async () => {
    const o = orchestrator({ sources: () => [mk('repeat', [{ text: 'low', confidence: 0.3 }, { text: 'high', confidence: 0.9 }])] });
    expect((await o.suggest(ctx(), new AbortController().signal)).map((s) => s.text)).toEqual(['high']);
  });
  it('de-duplicates by normalised text and by prefix; sorts by score; limits to 3', async () => {
    const o = orchestrator({ sources: () => [mk('repeat', [{ text: 'a  b', confidence: 0.8 }, { text: 'a b', confidence: 0.9 }, { text: 'a b c', confidence: 0.85 }, { text: 'x', confidence: 0.7 }, { text: 'y', confidence: 0.7 }, { text: 'z', confidence: 0.7 }])] });
    const r = await o.suggest(ctx(), new AbortController().signal);
    expect(r.length).toBeLessThanOrEqual(3);
    expect(r[0].text).toBe('a b');
    expect(r.filter((s) => s.text.replace(/\s/g, '') === 'ab')).toHaveLength(1);
    expect(r.map((s) => s.score)).toEqual([...r.map((s) => s.score)].sort((a, b) => (b ?? 0) - (a ?? 0)));
  });
  it('merges several sources and keeps the sourceId', async () => {
    const o = orchestrator({ sources: () => [mk('guard', [{ text: 'g' }]), mk('repeat', [{ text: 'r', confidence: 0.8 }])] });
    expect((await o.suggest(ctx(), new AbortController().signal)).map((s) => s.sourceId)).toEqual(['guard', 'repeat']);
  });
  it('a throwing source never breaks the others, and is benched after repeated failures', async () => {
    const bad: SuggestionSource = { id: 'bad', isEnabled: () => true, async *provide() { throw new Error('boom'); } };
    const onError = vi.fn();
    const o = orchestrator({ sources: () => [bad, mk('repeat', [{ text: 'ok' }])], onError });
    for (let i = 0; i < 7; i++) { o.invalidate(); expect((await o.suggest(ctx(), new AbortController().signal)).map((s) => s.text)).toEqual(['ok']); }
    expect(onError).toHaveBeenCalledTimes(5); // benched from the 6th request on
  });
  it('disabled sources are not asked', async () => {
    const provide = vi.fn();
    const off: SuggestionSource = { id: 'repeat', isEnabled: () => false, async *provide() { provide(); } };
    expect(await orchestrator({ sources: () => [off] }).suggest(ctx(), new AbortController().signal)).toEqual([]);
    expect(provide).not.toHaveBeenCalled();
  });
  it('cancel while waiting for the debounce: no source is called, no timer is left', async () => {
    vi.useFakeTimers();
    const provide = vi.fn();
    const s: SuggestionSource = { id: 'repeat', isEnabled: () => true, async *provide() { provide(); } };
    const o = orchestrator({ sources: () => [s], delayMs: () => 200 });
    const ac = new AbortController();
    const p = o.suggest(ctx(), ac.signal);
    await vi.advanceTimersByTimeAsync(100);
    ac.abort();
    expect(await p).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(provide).not.toHaveBeenCalled();
    expect(o.resources()).toEqual({ timers: 0, inflight: 0, cached: 0 });
  });
  it('typing burst: each keystroke cancels the previous request, only the last one reaches the sources', async () => {
    vi.useFakeTimers();
    const provide = vi.fn();
    const s: SuggestionSource = { id: 'repeat', isEnabled: () => true, async *provide() { provide(); yield { text: 'x', sourceId: 'repeat', pattern: 'p', confidence: 0.9 }; } };
    const o = orchestrator({ sources: () => [s], delayMs: () => 150 });
    let last: Promise<Suggestion[]> = Promise.resolve([]);
    let prev: AbortController | null = null;
    for (let i = 0; i < 5; i++) { prev?.abort(); prev = new AbortController(); last = o.suggest(ctx(), prev.signal); await vi.advanceTimersByTimeAsync(50); }
    await vi.advanceTimersByTimeAsync(300);
    expect((await last).map((x) => x.text)).toEqual(['x']);
    expect(provide).toHaveBeenCalledTimes(1);
  });
  it('cancel while a source is running discards its result', async () => {
    const o = orchestrator({ sources: () => [mk('repeat', [{ text: 'late' }], 30)] });
    const ac = new AbortController();
    const p = o.suggest(ctx(), ac.signal);
    setTimeout(() => ac.abort(), 5);
    expect(await p).toEqual([]);
    expect(o.resources().inflight).toBe(0);
  });
  it('a slow source is cut off by its budget', async () => {
    const slow: SuggestionSource = { id: 'repeat', isEnabled: () => true, async *provide(_c, sig) { await new Promise((r) => setTimeout(r, 400)); if (!sig.aborted) yield { text: 'never', sourceId: 'repeat', pattern: 'p', confidence: 1 }; } };
    const o = orchestrator({ sources: () => [slow, mk('guard', [{ text: 'fast' }])], sourceBudgetMs: 30 });
    expect((await o.suggest(ctx(), new AbortController().signal)).map((s) => s.text)).toEqual(['fast']);
  });
  it('caches identical requests; invalidation and index version change the key', async () => {
    const provide = vi.fn();
    let version = 1;
    const s: SuggestionSource = { id: 'repeat', isEnabled: () => true, async *provide() { provide(); yield { text: 'x', sourceId: 'repeat', pattern: 'p', confidence: 0.9 }; } };
    const o = orchestrator({ sources: () => [s], version: () => version });
    for (let i = 0; i < 3; i++) await o.suggest(ctx(), new AbortController().signal);
    expect(provide).toHaveBeenCalledTimes(1);
    version = 2;
    await o.suggest(ctx(), new AbortController().signal);
    expect(provide).toHaveBeenCalledTimes(2);
  });
  it('typed prefix: only suggestions that continue it, replacing it', async () => {
    const c = ctxAt(METHOD.replace('        |', '        if|'));
    const o = orchestrator({ sources: () => [mk('repeat', [{ text: 'if (a) b();' }, { text: 'return;' }])] });
    expect((await o.suggest(c, new AbortController().signal)).map((s) => s.text)).toEqual(['if (a) b();']);
  });
  it('symbol gate: unknown renamed symbols drop the suggestion, project / local / Roslyn names pass', async () => {
    const cand = { has: (n: string) => n === 'FromRoslyn' } as never;
    const mkSym = (name: string) => orchestrator({ sources: () => [mk('body', [{ text: 'q', symbols: [name] }])] }, cand);
    expect(await mkSym('Totally_Unknown').suggest(ctx(), new AbortController().signal)).toEqual([]);
    expect(await mkSym('FromRoslyn').suggest(ctx(), new AbortController().signal)).toHaveLength(1);
    expect(await mkSym('Order').suggest(ctx(), new AbortController().signal)).toHaveLength(1); // declared in the project
    expect(await mkSym('order').suggest(ctx(), new AbortController().signal)).toHaveLength(1); // parameter
  });
  it('dispose cancels everything and frees the cache', async () => {
    const o = orchestrator({ sources: () => [mk('repeat', [{ text: 'x' }], 50)], delayMs: () => 10 });
    const p = o.suggest(ctx(), new AbortController().signal);
    o.dispose();
    expect(await p).toEqual([]);
    expect(o.resources()).toEqual({ timers: 0, inflight: 0, cached: 0 });
    expect(await o.suggest(ctx(), new AbortController().signal)).toEqual([]);
  });
});

describe('behaviour learning', () => {
  it('rejecting a pattern repeatedly hides it; accepting it raises its score', async () => {
    const b = new BehaviorStats();
    const o = new GhostOrchestrator({ sources: () => [{ id: 'repeat', isEnabled: () => true, async *provide() { yield { text: 'x', sourceId: 'repeat', pattern: 'repeat.mapping', confidence: 0.7 }; } }], delayMs: () => 0, behavior: () => b });
    const first = (await o.suggest(ctxAt(METHOD), new AbortController().signal))[0];
    expect(first).toBeDefined();
    for (let i = 0; i < 8; i++) { o.shown(first); o.rejected(first); }
    o.invalidate();
    expect(await o.suggest(ctxAt(METHOD), new AbortController().signal)).toEqual([]);
    const c = new BehaviorStats();
    for (let i = 0; i < 8; i++) { c.shown('repeat', 'repeat.mapping'); c.accepted('repeat', 'repeat.mapping'); }
    expect(c.multiplier('repeat', 'repeat.mapping')).toBeGreaterThan(1.2);
    expect(b.multiplier('repeat', 'repeat.mapping')).toBeLessThan(0.7);
  });
  it('partial acceptance counts half; an edit right after accepting counts against', () => {
    const full = { shown: 10, accepted: 10, partial: 0, rejected: 0, edited: 0 };
    const part = { shown: 10, accepted: 0, partial: 10, rejected: 0, edited: 0 };
    const edited = { shown: 10, accepted: 10, partial: 0, rejected: 0, edited: 10 };
    expect(multiplierOf(full)).toBeGreaterThan(multiplierOf(part));
    expect(multiplierOf(part)).toBeGreaterThan(multiplierOf({ shown: 10, accepted: 0, partial: 0, rejected: 10, edited: 0 }));
    expect(multiplierOf(full)).toBeGreaterThan(multiplierOf(edited));
    expect(multiplierOf({ shown: 2, accepted: 0, partial: 0, rejected: 2, edited: 0 })).toBe(1); // too little data
  });
  it('stores counters only; sanitizer drops junk and code-like keys', () => {
    const b = new BehaviorStats();
    b.shown('repeat', 'repeat.mapping');
    b.shown('repeat', 'if (x) { secret(); }');
    const raw = JSON.stringify(b.snapshot());
    expect(raw).not.toContain('secret');
    const s = sanitizeBehavior({ sources: { ok: { shown: 3, accepted: -1, evil: 9 }, 'bad key!': { shown: 1 } }, patterns: 'x' });
    expect(s?.sources.ok).toEqual({ shown: 3, accepted: 0, partial: 0, rejected: 0, edited: 0 });
    expect(Object.keys(s?.sources ?? {})).toEqual(['ok']);
    expect(sanitizeBehavior(null)).toBeNull();
  });
  it('halves counters when they grow large and caps the number of patterns', () => {
    const b = new BehaviorStats();
    for (let i = 0; i < 450; i++) b.shown('repeat', 'p.a');
    expect(b.snapshot().sources.repeat.shown).toBeLessThan(450);
    for (let i = 0; i < 260; i++) b.shown('repeat', `p.${i}`);
    expect(Object.keys(b.snapshot().patterns).length).toBeLessThanOrEqual(200);
  });
  it('EditTracker: an edit touching the accepted text within the window counts once', () => {
    const t = new EditTracker(1000);
    const cb = vi.fn();
    t.beginApplied(10, 20, 'x'.repeat(10), 0, cb);
    expect(t.onChange([{ rangeOffset: 0, rangeLength: 0, text: 'ab' }], 10)).toBe(false); // before: shifts
    expect(cb).not.toHaveBeenCalled();
    expect(t.onChange([{ rangeOffset: 15, rangeLength: 1, text: 'z' }], 20)).toBe(true); // inside (12..22 now)
    expect(cb).toHaveBeenCalledTimes(1);
    expect(t.onChange([{ rangeOffset: 15, rangeLength: 1, text: 'z' }], 30)).toBe(false);
  });
  it('EditTracker: edits after the text, or after the window, do not count; pending mode skips the accept edit itself', () => {
    const cb = vi.fn();
    const t = new EditTracker(1000);
    t.beginApplied(10, 20, 'x'.repeat(10), 0, cb);
    t.onChange([{ rangeOffset: 20, rangeLength: 0, text: 'more' }], 5);
    expect(cb).not.toHaveBeenCalled();
    expect(t.onChange([{ rangeOffset: 12, rangeLength: 1, text: 'q' }], 5000)).toBe(true); // expired → closes without counting
    expect(cb).not.toHaveBeenCalled();
    const p = new EditTracker(1000);
    p.beginPending('hello', 0, cb);
    p.onChange([{ rangeOffset: 30, rangeLength: 0, text: 'hello' }], 1); // the accept itself
    expect(cb).not.toHaveBeenCalled();
    p.onChange([{ rangeOffset: 31, rangeLength: 1, text: 'E' }], 2);
    expect(cb).toHaveBeenCalledTimes(1);
  });
});

describe('Tab policy', () => {
  const act = (o: Partial<KeyState>) => tabAction({ ...KEYS, ...o });
  it('completion list wins over everything', () => expect(act({ suggestVisible: true, snippetActive: true, ghostVisible: true, closerAhead: true })).toBe('suggest'));
  it('snippet / postfix tab-stops win over ghost text and tab-out', () => expect(act({ snippetActive: true, ghostVisible: true, closerAhead: true })).toBe('snippet'));
  it('ghost text wins over tab-out and indent', () => { expect(act({ ghostVisible: true, closerAhead: true })).toBe('ghost'); expect(act({ ghostVisible: true })).toBe('ghost'); });
  it('tab-out when only a closer follows; otherwise indent', () => { expect(act({ closerAhead: true })).toBe('tabout'); expect(act({})).toBe('indent'); });
  it('in leading whitespace Tab indents even with ghost text (Monaco rule)', () => expect(act({ ghostVisible: true, inIndent: true })).toBe('indent'));
  it('a postfix member list in progress is not overridden by ghost text', () => expect(act({ ghostVisible: true, postfixPending: true })).not.toBe('ghost'));
  it('ghost text is not requested while the list, a snippet or a postfix member list is active', () => {
    expect(ghostSuppressed({ suggestVisible: true, snippetActive: false, postfixPending: false })).toBe(true);
    expect(ghostSuppressed({ suggestVisible: false, snippetActive: true, postfixPending: false })).toBe(true);
    expect(ghostSuppressed({ suggestVisible: false, snippetActive: false, postfixPending: true })).toBe(true);
    expect(ghostSuppressed({ suggestVisible: false, snippetActive: false, postfixPending: false })).toBe(false);
  });
  it.each([['order.', true], ['foo.Bar', true], ['items[0].Na', true], ['x = 1.5', false], ['var a = ', false], ['Foo<T>.', true], ['return ', false]])('postfix pending on "%s" = %s', (line, want) => expect(isPostfixPending(line)).toBe(want));
  it('the attach.ts tab-out defers to ghost text (static import of the zero-import seam)', async () => {
    const fs = await import('node:fs');
    const src = fs.readFileSync(new URL('../../editor/intelligence/attach.ts', import.meta.url), 'utf8');
    expect(src).toContain("from '@/features/smartcomplete/ghost/state'");
    expect(src).toMatch(/isGhostVisible\(\)/);
    const state = fs.readFileSync(new URL('../ghost/state.ts', import.meta.url), 'utf8');
    expect(state.split('\n').filter((l) => /^import\b/.test(l))).toEqual([]);
  });
});

void buildContext;
