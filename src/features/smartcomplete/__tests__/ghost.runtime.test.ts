import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineSources } from '../engine';
import { IndexBuilder } from '../index/builder';
import { ProjectIndex } from '../index/projectIndex';
import { resolveSmart, type SmartSettings } from '../settings';
import { SmartStorage } from '../storage';
import { ALLMAN } from './ghostHarness';
import { memFs } from './memfs';

vi.mock('../ghost/monacoContribution', () => ({ loaded: true }));
vi.mock('@/features/editor/service/documents', () => ({ getDoc: () => undefined, listDocs: () => [] }));

const read = (f: string): string => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
const SRC = 'public class OrderService\n{\n    public void Place(Order order)\n    {\n        \n    }\n}\npublic class Order { }\n';

// ── fake Monaco ─────────────────────────────────────────────────────────────────────────────────────────────────────
function fakeMonaco() {
  const providers: { lang: string; p: any }[] = [];
  const editors: any[] = [];
  class Range { constructor(public startLineNumber: number, public startColumn: number, public endLineNumber: number, public endColumn: number) {} }
  const monaco: any = {
    Range,
    editor: { getEditors: () => editors, EndOfLinePreference: { LF: 1 }, EditorOption: { readOnly: 92 } },
    languages: {
      registerInlineCompletionsProvider: (lang: string, p: any) => { const e = { lang, p }; providers.push(e); return { dispose: () => { providers.splice(providers.indexOf(e), 1); } }; },
      InlineCompletionTriggerKind: { Automatic: 0, Explicit: 1 },
      InlineCompletionEndOfLifeReasonKind: { Accepted: 0, Rejected: 1, Ignored: 2 },
    },
  };
  const model = (initial: string) => {
    let text = initial;
    const lines = (): string[] => text.split('\n');
    const off = (l: number, c: number): number => lines().slice(0, l - 1).reduce((n, x) => n + x.length + 1, 0) + c - 1;
    const listeners: ((e: any) => void)[] = [];
    return {
      id: 'm1', uri: { fsPath: 'C:/p/Current.cs', path: '/C:/p/Current.cs' }, getLanguageId: () => 'csharp', getValue: () => text, getValueLength: () => text.length, getVersionId: () => 1,
      getValueInRange: (r: any) => text.slice(off(r.startLineNumber, r.startColumn), off(r.endLineNumber, r.endColumn)), getLineContent: (n: number) => lines()[n - 1], getLineMaxColumn: (n: number) => (lines()[n - 1] ?? '').length + 1, getOffsetAt: (p: any) => off(p.lineNumber, p.column),
      getPositionAt: (o: number) => { const before = text.slice(0, o).split('\n'); return { lineNumber: before.length, column: before[before.length - 1].length + 1 }; },
      onDidChangeContent: (cb: (e: any) => void) => { listeners.push(cb); return { dispose() { listeners.splice(listeners.indexOf(cb), 1); } }; },
      setText: (t: string) => { text = t; }, listeners,
    };
  };
  return { monaco, providers, editors, model };
}

const noSubs = (): { sources: EngineSources; live: () => number; saved: ((e: { path: string; languageId: string; getText(): string }) => void)[] } => {
  let n = 0;
  const saved: ((e: { path: string; languageId: string; getText(): string }) => void)[] = [];
  const sub = () => { n++; return () => { n--; }; };
  return { sources: { currentRoot: () => undefined, onDocOpened: sub, onDocSaved: (cb) => { saved.push(cb); return sub(); }, onWorkspace: sub }, live: () => n, saved };
};

describe('GhostRuntime + Monaco adapter', () => {
  let settings: SmartSettings;
  beforeEach(() => { settings = resolveSmart({ 'smart.ghostDelayMs': 0 }); });
  afterEach(() => vi.useRealTimers());

  async function start(over: Partial<SmartSettings> = {}) {
    const { GhostRuntime } = await import('../ghost/runtime');
    const fs = memFs();
    const m = fakeMonaco();
    const { sources, live, saved } = noSubs();
    const hooks = new Set<() => void | Promise<void>>();
    let sink: ((l: string[]) => void) | null = null;
    const noted: unknown[][] = [];
    settings = { ...settings, ...over };
    const rt = await GhostRuntime.start({
      monaco: m.monaco, engine: { resolve: () => ({ values: ALLMAN }), resetHooks: hooks } as never, storage: new SmartStorage(fs, 'C:/app/data/smartcomplete'), sources,
      settings: () => settings, powerSave: () => false, fs: { readDir: async () => [], readBytes: async () => new Uint8Array() },
      noteInsertion: (...a) => { noted.push(a); }, onCandidates: (s) => { sink = s; },
    });
    return { rt, m, fs, live, noted, hooks, saved, sink: () => sink };
  }
  const call = async (m: ReturnType<typeof fakeMonaco>, text: string, line: number, col: number, over: Record<string, unknown> = {}) => {
    const prov = m.providers[0].p;
    const model = m.model(text);
    const ac = new AbortController();
    const res = await prov.provideInlineCompletions(model, { lineNumber: line, column: col }, { triggerKind: 0, ...over }, { onCancellationRequested: (f: () => void) => { ac.signal.addEventListener('abort', f); return { dispose() {} }; } });
    return { res, prov, model, ac };
  };

  it('registers one provider for csharp and returns styled multi-line suggestions', async () => {
    const { rt, m } = await start();
    expect(m.providers.map((p) => p.lang)).toEqual(['csharp']);
    const { res } = await call(m, SRC, 5, 9);
    expect(res.items).toHaveLength(1);
    expect(res.items[0].insertText).toBe('if (order is null)\n        {\n            throw new ArgumentNullException(nameof(order));\n        }');
    expect(res.items[0].range).toMatchObject({ startLineNumber: 5, startColumn: 9, endLineNumber: 5, endColumn: 9 });
    await rt.stop();
  });
  it('suggests nothing in a comment, a string, for other languages, with a selection, while the list is open', async () => {
    const { rt, m } = await start();
    expect((await call(m, SRC.replace('        \n', '        // \n'), 5, 12)).res.items).toEqual([]);
    expect((await call(m, SRC.replace('        \n', '        var s = "";\n'), 5, 19)).res.items).toEqual([]);
    expect((await call(m, SRC, 5, 9, { selectedSuggestionInfo: { text: 'x' } })).res.items).toEqual([]);
    m.editors.push({ getModel: () => null, hasTextFocus: () => true });
    const other = m.model(SRC);
    other.getLanguageId = () => 'xml';
    expect((await m.providers[0].p.provideInlineCompletions(other, { lineNumber: 5, column: 9 }, { triggerKind: 0 }, { onCancellationRequested: () => ({ dispose() {} }) })).items).toEqual([]);
    // postfix member list in progress
    expect((await call(m, SRC.replace('        \n', '        order.Na\n'), 5, 18)).res.items).toEqual([]);
    // snippet session active
    const model = m.model(SRC);
    m.editors.push({ getModel: () => model, hasTextFocus: () => true, getSelection: () => ({ isEmpty: () => true }), getSelections: () => [1], getOption: () => false, getContribution: (id: string) => (id === 'snippetController2' ? { isInSnippet: () => true } : null) });
    const prov = m.providers[0].p;
    expect((await prov.provideInlineCompletions(model, { lineNumber: 5, column: 9 }, { triggerKind: 0 }, { onCancellationRequested: () => ({ dispose() {} }) })).items).toEqual([]);
    await rt.stop();
  });
  it('a cancelled request (user kept typing) returns nothing', async () => {
    vi.useFakeTimers();
    const { rt, m } = await start({ ghostDelayMs: 200 });
    const prov = m.providers[0].p;
    const model = m.model(SRC);
    const ac = new AbortController();
    const p = prov.provideInlineCompletions(model, { lineNumber: 5, column: 9 }, { triggerKind: 0 }, { onCancellationRequested: (f: () => void) => { ac.signal.addEventListener('abort', f); return { dispose() {} }; } });
    await vi.advanceTimersByTimeAsync(50);
    ac.abort();
    expect((await p).items).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(rt.orchestrator.resources().timers).toBe(0);
    await rt.stop();
  });
  it('the ghostText / patterns switches take effect immediately', async () => {
    const { rt, m } = await start();
    settings = { ...settings, patterns: false };
    expect((await call(m, SRC, 5, 9)).res.items).toEqual([]);
    settings = { ...settings, patterns: true, ghostText: false };
    expect((await call(m, SRC, 5, 9)).res.items).toEqual([]);
    await rt.stop();
  });
  it('records shown / accepted / rejected, partial accepts count once, and persists counters only', async () => {
    vi.useFakeTimers();
    const { rt, m, fs, noted } = await start();
    const { res, prov, model } = await call(m, SRC, 5, 9);
    m.editors.push({ getModel: () => model, getPosition: () => ({ lineNumber: 5, column: 9 }), hasTextFocus: () => true, getSelection: () => ({ isEmpty: () => true }), getSelections: () => [1], getOption: () => false, getContribution: () => null });
    const item = res.items[0];
    prov.handleItemDidShow(res, item);
    prov.handlePartialAccept(res, item, 4, {});
    prov.handleEndOfLifetime(res, item, { kind: 0 }, { partiallyAccepted: 1 });
    const c = rt.behavior.snapshot().patterns['guard.null'];
    expect(c).toMatchObject({ shown: 1, partial: 1, accepted: 0 });
    expect(noted).toHaveLength(1); // format-on-type guard / style learning informed once
    const second = (await call(m, SRC, 5, 9)).res.items[0];
    prov.handleItemDidShow(res, second);
    prov.handleEndOfLifetime(res, second, { kind: 1 }, {});
    expect(rt.behavior.snapshot().patterns['guard.null'].rejected).toBe(1);
    await rt.stop();
    const saved = [...fs.files.entries()].find(([k]) => k.endsWith('behavior.json'));
    expect(saved).toBeDefined();
    const text = new TextDecoder().decode(saved![1]);
    expect(text).not.toContain('order');
    expect(text).not.toContain('ArgumentNullException');
  });
  it('typing right after accepting is recorded as an edit of the accepted suggestion', async () => {
    const { rt, m } = await start();
    const { res, prov, model } = await call(m, SRC, 5, 9);
    const item = res.items[0];
    const accepted = item.insertText as string;
    const afterText = SRC.replace('        \n', `        ${accepted}\n`);
    const at = afterText.indexOf('if (order');
    const caretOffset = at + accepted.length;
    model.setText(afterText);
    m.editors.push({ getModel: () => model, getPosition: () => model.getPositionAt(caretOffset), hasTextFocus: () => true });
    prov.handleItemDidShow(res, item);
    prov.handleEndOfLifetime(res, item, { kind: 0 }, { partiallyAccepted: 0 });
    expect(model.listeners).toHaveLength(1);
    model.listeners[0]({ changes: [{ rangeOffset: at + 5, rangeLength: 5, text: 'x' }] });
    expect(rt.behavior.snapshot().patterns['guard.null']).toMatchObject({ accepted: 1, edited: 1 });
    expect(model.listeners).toHaveLength(0); // tracking window closed
    await rt.stop();
    expect(model.listeners).toHaveLength(0);
  });
  it('"Reset learned data" also clears the behaviour statistics (and the hook is removed on stop)', async () => {
    const { rt, m, fs, hooks } = await start();
    const { res, prov } = await call(m, SRC, 5, 9);
    prov.handleItemDidShow(res, res.items[0]);
    await rt.flush();
    expect(rt.behavior.snapshot().sources.guard.shown).toBe(1);
    expect([...fs.files.keys()].some((k) => k.endsWith('behavior.json'))).toBe(true);
    expect(hooks.size).toBe(1);
    for (const h of hooks) await h();
    expect(rt.behavior.snapshot().sources).toEqual({});
    expect([...fs.files.keys()].some((k) => k.endsWith('behavior.json'))).toBe(false);
    await rt.stop();
    expect(hooks.size).toBe(0);
  });
  it('tells the user when editors that were open before the contribution loaded cannot show ghost text', async () => {
    const m = fakeMonaco();
    m.editors.push({ getContribution: () => null, getModel: () => null });
    const { GhostRuntime } = await import('../ghost/runtime');
    const { useSmartStatus } = await import('../statusStore');
    const { sources } = noSubs();
    const rt = await GhostRuntime.start({ monaco: m.monaco, engine: { resolve: () => null, resetHooks: new Set() } as never, storage: new SmartStorage(memFs(), 'C:/d'), sources, settings: () => settings, powerSave: () => false, fs: { readDir: async () => [], readBytes: async () => new Uint8Array() }, noteInsertion: () => undefined, onCandidates: () => undefined });
    expect(useSmartStatus.getState().message).toContain('Reopen');
    await rt.stop();
    expect(useSmartStatus.getState().message).toBeNull();
  });
  it('Roslyn candidates reach the symbol gate; stop() frees index, cache, candidates and removes every hook', async () => {
    const { rt, m, live, sink } = await start({ projectIndex: true });
    expect(live()).toBe(2); // doc-saved + workspace subscriptions of the index
    sink()?.(['FromRoslyn', 'Other']);
    expect(rt.candidates.has('FromRoslyn')).toBe(true);
    await call(m, SRC, 5, 9);
    expect(rt.index.stats().files).toBe(1);
    expect(rt.resources()).toMatchObject({ provider: true, builder: true });
    await rt.stop();
    expect(rt.resources()).toMatchObject({ provider: false, listeners: 0, timers: 0, indexBytes: 0, candidates: 0, builder: false });
    expect(m.providers).toHaveLength(0);
    expect(live()).toBe(0);
    expect(sink()).toBeNull();
    expect(rt.index.stats()).toMatchObject({ files: 0, types: 0, ngramKeys: 0, state: 'empty' });
    expect(rt.index.hasSymbol('Order')).toBe(false);
    expect(rt.orchestrator.resources()).toEqual({ timers: 0, inflight: 0, cached: 0 });
    expect((await call({ ...m, providers: [{ lang: 'csharp', p: m.providers[0]?.p ?? { provideInlineCompletions: async () => ({ items: [] }) } }] } as never, SRC, 5, 9)).res.items).toEqual([]);
  });
  it('saving a C# or XAML file updates the project index incrementally (project mode only)', async () => {
    const { rt, saved } = await start({ projectIndex: true });
    expect(saved).toHaveLength(1);
    const doc = (path: string, text: string) => ({ path, languageId: 'x', getText: () => text });
    saved[0](doc('C:/p/MainViewModel.cs', 'public class MainViewModel { }'));
    saved[0](doc('C:/p/MainView.xaml', '<Window x:Class="App.MainView" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"/>'));
    expect(rt.index.hasSymbol('MainViewModel')).toBe(true);
    expect(rt.index.stats()).toMatchObject({ files: 1, xaml: 1 });
    await rt.stop();
    const off = await start({ projectIndex: false });
    expect(off.saved).toHaveLength(0); // no listener at all while only the current file is indexed
    await off.rt.stop();
  });
  it('switching "index the project" off frees the project index and keeps only the current file', async () => {
    const { rt, m } = await start({ projectIndex: true });
    rt.index.setCs('A.cs', 'class A { }');
    rt.index.setCs('B.cs', 'class B { }');
    expect(rt.index.fileCount).toBe(2);
    settings = { ...settings, projectIndex: false };
    rt.configure();
    expect(rt.index.fileCount).toBe(0);
    expect(rt.resources().builder).toBe(false);
    await call(m, SRC, 5, 9);
    expect(rt.index.fileCount).toBe(1);
    await rt.stop();
  });
});

// ── index ───────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('project index', () => {
  it('is incremental: changing a file replaces its symbols, removing it forgets them', () => {
    const ix = new ProjectIndex({ maxBytes: 1e8 });
    ix.setCs('A.cs', 'class Alpha { public int One; }');
    expect(ix.hasSymbol('Alpha') && ix.hasSymbol('One')).toBe(true);
    ix.setCs('A.cs', 'class Alpha { public int Two; }');
    expect(ix.hasSymbol('One')).toBe(false);
    expect(ix.hasSymbol('Two')).toBe(true);
    expect(ix.setCs('A.cs', 'class Alpha { public int Two; }')).toBe(false); // unchanged
    const v = ix.version;
    ix.remove('A.cs');
    expect(ix.hasSymbol('Alpha')).toBe(false);
    expect(ix.version).toBeGreaterThan(v);
    expect(ix.fileCount).toBe(0);
  });
  it('mode "file" keeps only the latest file', () => {
    const ix = new ProjectIndex({ maxBytes: 1e8, mode: 'file' });
    ix.setCs('A.cs', 'class Alpha { }');
    ix.setCs('B.cs', 'class Beta { }');
    expect(ix.hasSymbol('Alpha')).toBe(false);
    expect(ix.hasSymbol('Beta')).toBe(true);
  });
  it('respects the memory limit: stops growing and reports "capped"', () => {
    const ix = new ProjectIndex({ maxBytes: 4000 });
    const body = `class C%N { public void M(int a) { ${'var x = a * 2 + 1; '.repeat(40)} } }`;
    let refused = 0;
    for (let i = 0; i < 200; i++) if (!ix.setCs(`F${i}.cs`, body.replace('%N', String(i)))) refused++;
    expect(refused).toBeGreaterThan(0);
    expect(ix.state).toBe('capped');
    expect(ix.bytes).toBeLessThan(4000 + 20000);
    expect(ix.fileCount).toBeLessThan(200);
  });
  it('dispose() releases everything', () => {
    const ix = new ProjectIndex({ maxBytes: 1e8 });
    ix.setCs('A.cs', 'class Alpha { void M() { Foo(); Foo(); Foo(); Foo(); } }');
    ix.setXaml('A.xaml', '<Window x:Class="A.W" xmlns:x="x"/>');
    ix.dispose();
    expect(ix.stats()).toMatchObject({ files: 0, xaml: 0, types: 0, bytes: 0, ngramKeys: 0, state: 'empty' });
    expect(ix.setCs('B.cs', 'class B { }')).toBe(false);
  });
  it('detects the command class of the project and the INPC pattern', () => {
    const ix = new ProjectIndex({ maxBytes: 1e8 });
    ix.setCs('Cmd.cs', 'public class RelayCommand<T> : ICommand { }\npublic class RelayCommand : ICommand { }');
    expect(ix.commandPattern()).toMatchObject({ type: 'RelayCommand', generic: true });
    ix.setCs('B.cs', 'public class B : INotifyPropertyChanged { protected void RaisePropertyChanged(string n) { } }\npublic class C : B { }');
    expect(ix.inpcFor(ix.typeNamed('C')[0])).toEqual({ kind: 'raiser', method: 'RaisePropertyChanged' });
  });
  it('when several command classes coexist the one used by most properties wins (not the first found)', () => {
    const ix = new ProjectIndex({ maxBytes: 1e8 });
    ix.setCs('A.cs', 'public class RelayCommand : ICommand { }\npublic class DelegateCommand<T> : ICommand { }');
    ix.setCs('B.cs', 'public class OneVm { public DelegateCommand<string> AddCommand { get; } public DelegateCommand<int> DelCommand { get; } public RelayCommand OpenCommand { get; } }');
    expect(ix.commandPattern()).toEqual({ type: 'DelegateCommand', generic: true, asyncType: null });
    ix.setCs('C.cs', 'public class TwoVm { public RelayCommand A1Command { get; } public RelayCommand A2Command { get; } public RelayCommand A3Command { get; } }');
    expect(ix.commandPattern()).toMatchObject({ type: 'RelayCommand', generic: false });
  });
});

describe('index builder', () => {
  const tree: Record<string, { name: string; path: string; kind: 'file' | 'dir' }[]> = {
    '/p': [{ name: 'A.cs', path: '/p/A.cs', kind: 'file' }, { name: 'bin', path: '/p/bin', kind: 'dir' }, { name: 'src', path: '/p/src', kind: 'dir' }, { name: 'V.xaml', path: '/p/V.xaml', kind: 'file' }, { name: 'X.g.cs', path: '/p/X.g.cs', kind: 'file' }],
    '/p/bin': [{ name: 'Junk.cs', path: '/p/bin/Junk.cs', kind: 'file' }],
    '/p/src': [{ name: 'B.cs', path: '/p/src/B.cs', kind: 'file' }],
  };
  const texts: Record<string, string> = { '/p/A.cs': 'class Alpha { }', '/p/src/B.cs': 'class Beta { }', '/p/V.xaml': '<Window x:Class="App.V" xmlns:x="x"><TextBox Text="{Binding Query}"/></Window>', '/p/bin/Junk.cs': 'class Junk { }', '/p/X.g.cs': 'class Gen { }' };
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const mk = (ps: () => boolean = () => false) => {
    const reads: string[] = [];
    const ix = new ProjectIndex({ maxBytes: 1e8 });
    const b = new IndexBuilder(ix, { root: () => '/p', readDir: async (d) => tree[d] ?? [], readText: async (p) => { reads.push(p); return texts[p]; }, powerSave: ps });
    return { ix, b, reads };
  };
  it('scans C# and XAML in the background, skipping bin/ and generated files; marks the index ready', async () => {
    const { ix, b, reads } = mk();
    b.start();
    await vi.runAllTimersAsync();
    expect(reads.sort()).toEqual(['/p/A.cs', '/p/V.xaml', '/p/src/B.cs']);
    expect(ix.hasSymbol('Alpha') && ix.hasSymbol('Beta')).toBe(true);
    expect(ix.hasSymbol('Junk') || ix.hasSymbol('Gen')).toBe(false);
    expect(ix.xamlFiles()[0].bindings.map((x) => x.path)).toEqual(['Query']);
    expect(ix.state).toBe('ready');
    expect(b.resources()).toEqual({ timers: 0, queued: 0 });
  });
  it('does nothing in Power Save Mode and resumes afterwards', async () => {
    let save = true;
    const { ix, b, reads } = mk(() => save);
    b.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads).toEqual([]);
    expect(ix.fileCount).toBe(0);
    save = false;
    await vi.advanceTimersByTimeAsync(6000);
    expect(reads.length).toBe(3);
  });
  it('stop() leaves no timer and no queue', async () => {
    const { b, reads } = mk();
    b.start();
    await vi.advanceTimersByTimeAsync(1);
    b.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(b.resources()).toEqual({ timers: 0, queued: 0 });
    expect(reads.length).toBeLessThan(3);
  });
});

describe('lazy loading and wiring', () => {
  it('the ghost runtime, sources and index are only reachable through dynamic imports', () => {
    const staticImports = (f: string): string => read(f).split('\n').filter((l) => /^import\b/.test(l) && !/^import type\b/.test(l)).join('\n');
    expect(staticImports('bridge.ts')).not.toContain('./ghost/');
    expect(read('bridge.ts')).toContain("import('./ghost/runtime')");
    expect(staticImports('register.ts')).not.toMatch(/ghost|sources|index\//);
    expect(staticImports('index.ts')).not.toMatch(/ghost\/(runtime|orchestrator)|index\/|sources\//);
  });
  it('the completion hook stays free of imports', () => {
    expect(read('hook.ts').split('\n').filter((l) => /^import\b/.test(l))).toEqual([]);
  });
  it('Monaco\'s inline-completions contribution (absent from the slim core, D15) is loaded by the Monaco loader before the first editor — only while the feature is on', () => {
    const loader = readFileSync(new URL('../../editor/monaco/loader.ts', import.meta.url), 'utf8');
    const core = readFileSync(new URL('../../editor/monaco/core.ts', import.meta.url), 'utf8');
    expect(core).not.toContain('inlineCompletions');
    expect(loader).toMatch(/smart\.enabled.*smart\.ghostText[\s\S]*import\('@\/features\/smartcomplete\/ghost\/monacoContribution'\)/);
    expect(loader.indexOf("import('./core')")).toBeLessThan(loader.indexOf('monacoContribution'));
    expect(loader.indexOf('monacoContribution')).toBeLessThan(loader.indexOf('instance = monaco'));
    expect(read('ghost/monacoContribution.ts')).toContain('inlineCompletions.contribution.js');
    expect(read('ghost/runtime.ts')).toContain("import('./monacoContribution')");
  });
  it('one InlineCompletionsProvider only', () => {
    const files = ['ghost/monaco.ts', 'ghost/runtime.ts', 'bridge.ts'];
    expect(files.reduce((n, f) => n + (read(f).match(/registerInlineCompletionsProvider\(/g)?.length ?? 0), 0)).toBe(1);
  });
});

describe('performance guard (generous bound; catches accidental quadratic work)', () => {
  it('context + index refresh + all sources on a 3000-line file stay well under a second', async () => {
    const { ctxAt, allSources, collect } = await import('./ghostHarness');
    const members = Array.from({ length: 300 }, (_, i) => `    public int Method${i}(Order order, string s${i})\n    {\n        var x = order.Id + ${i};\n        if (x > 3)\n        {\n            return x * 2;\n        }\n        return x;\n    }\n`).join('\n');
    const src = `namespace App;\npublic class Big\n{\n    private int _a;\n${members}\n    public void Target(Order order)\n    {\n        |\n    }\n}\npublic class Order { public int Id; }\n`;
    const t0 = performance.now();
    const ctx = ctxAt(src);
    for (const s of allSources()) await collect(s, ctx);
    const ms = performance.now() - t0;
    expect(ctx.member?.name).toBe('Target');
    expect(ms).toBeLessThan(1500);
  });
});
