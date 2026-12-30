import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineSources } from '../engine';
import { ProjectIndex } from '../index/projectIndex';
import { NgramSource } from '../sources/ngram';
import { resolveSmart, type SmartSettings } from '../settings';
import { SmartStorage } from '../storage';
import { ALLMAN, collect, ctxAt } from './ghostHarness';
import { memFs } from './memfs';

vi.mock('../ghost/monacoContribution', () => ({ loaded: true }));
vi.mock('@/features/editor/service/documents', () => ({ getDoc: () => undefined, listDocs: () => [] }));

const MB = 1024 * 1024;
const type = (i: number, body = ''): string => `public class Type${i}\n{\n    private int _f${i};\n    public int Get${i}() { ${body} return _f${i}; }\n}\n`;

// ── SC-02 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('SC-02: mode "file" keeps exactly one file in every structure', () => {
  it('after 100 file switches CsIndex, extras, names and queries only know the current file', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB, mode: 'file' });
    for (let i = 0; i < 100; i++) idx.setCs(`C:/p/F${i}.cs`, type(i), undefined);
    expect(idx.fileCount).toBe(1);
    expect(idx.cs.stats().files).toBe(1);
    expect(idx.stats().files).toBe(1);
    expect(idx.typeNamed('Type0')).toHaveLength(0);
    expect(idx.typeNamed('Type99')).toHaveLength(1);
    expect(idx.hasSymbol('Type0')).toBe(false);
    expect(idx.hasSymbol('Get0')).toBe(false);
    expect(idx.hasSymbol('Get99')).toBe(true);
    expect(idx.has('C:/p/F0.cs')).toBe(false);
    expect(idx.has('C:/p/F99.cs')).toBe(true);
  });

  it('the estimate does not grow with the number of visited files', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB, mode: 'file' });
    idx.setCs('C:/p/F0.cs', type(0));
    const one = idx.bytes;
    for (let i = 1; i < 60; i++) idx.setCs(`C:/p/F${i}.cs`, type(i));
    expect(idx.bytes).toBeLessThan(one * 1.5);
  });

  it('file mode also holds a single XAML file, and replaces the C# file with it', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB, mode: 'file' });
    idx.setCs('C:/p/A.cs', type(1));
    idx.setXaml('C:/p/A.xaml', '<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"><TextBlock Text="{Binding Name}"/></Window>');
    expect(idx.cs.stats().files).toBe(0);
    expect(idx.fileCount).toBe(1);
  });

  it('remove() and dispose() leave nothing behind', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    for (let i = 0; i < 5; i++) idx.setCs(`C:/p/F${i}.cs`, type(i));
    idx.setXaml('C:/p/V.xaml', '<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"><TextBlock Text="{Binding Name}"/></Window>');
    idx.remove('C:/p/F0.cs');
    expect(idx.hasSymbol('Type0')).toBe(false);
    expect(idx.cs.stats().files).toBe(4);
    idx.dispose();
    expect(idx.bytes).toBe(0);
    expect(idx.cs.stats().files).toBe(0);
    expect(idx.fileCount).toBe(0);
    expect(idx.stats().ngramKeys).toBe(0);
  });
});

// ── SC-04 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('SC-04: the memory estimate covers declarations, names and XAML, and a lowered limit takes effect', () => {
  const fields = (n: number): string => `public class Big\n{\n${Array.from({ length: n }, (_, i) => `    private int _field${i};`).join('\n')}\n}\n`;
  const xaml = (n: number): string => `<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml" x:Class="App.MainWindow">\n${Array.from({ length: n }, (_, i) => `  <TextBlock Text="{Binding Prop${i}}"/>`).join('\n')}\n</Window>`;

  it('declarations (5000 fields, no bodies, n-gram off) raise the estimate', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    const empty = idx.bytes;
    idx.setCs('C:/p/Big.cs', fields(5000), undefined, { ngram: false });
    expect(idx.bytes - empty).toBeGreaterThan(5000 * 100);
  });

  it('XAML bindings raise the estimate and replacing the XAML does not accumulate', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    idx.setCs('C:/p/Big.cs', fields(5000), undefined, { ngram: false });
    const before = idx.bytes;
    idx.setXaml('C:/p/Main.xaml', xaml(1000));
    const withXaml = idx.bytes;
    expect(withXaml - before).toBeGreaterThan(1000 * 100);
    idx.setXaml('C:/p/Main.xaml', xaml(1000));
    expect(idx.bytes).toBe(withXaml);
    idx.remove('C:/p/Main.xaml');
    expect(idx.bytes).toBe(before);
  });

  it('lowering the limit evicts data down below it and marks the index capped; raising it keeps the data', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    for (let i = 0; i < 400; i++) idx.setCs(`C:/p/F${i}.cs`, type(i, 'var x = 1; var y = x + 2;'));
    const full = idx.bytes;
    expect(full).toBeGreaterThan(200_000);
    idx.setMaxBytes(Math.floor(full / 2));
    expect(idx.maxBytes).toBe(Math.floor(full / 2));
    expect(idx.bytes).toBeLessThanOrEqual(full / 2);
    expect(idx.state).toBe('capped');
    expect(idx.fileCount).toBeLessThan(400);
    expect(idx.cs.stats().files).toBe(idx.fileCount);
    const kept = idx.fileCount;
    idx.setMaxBytes(256 * MB);
    expect(idx.fileCount).toBe(kept);
    expect(idx.maxBytes).toBe(256 * MB);
  });

  it('a capped index refuses new files', () => {
    const idx = new ProjectIndex({ maxBytes: 1 });
    expect(idx.setCs('C:/p/A.cs', type(1))).toBe(true); // the first file always fits (nothing is held yet)
    expect(idx.setCs('C:/p/B.cs', type(2))).toBe(false);
    expect(idx.state).toBe('capped');
    idx.setXaml('C:/p/V.xaml', xaml(3));
    expect(idx.stats().xaml).toBe(0);
  });
});

// ── SC-05 ───────────────────────────────────────────────────────────────────────────────────────────────────────────
describe('SC-05: n-gram contributions follow the current text of existing files', () => {
  const dist = (idx: ProjectIndex): Map<string, number> | undefined => idx.ngramNext(['OldName', '(', ')']);
  const SRC = 'class A { void M() { OldName(); } }\n';

  it('re-saving the same file, or only adding a comment, does not raise the weight', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    idx.setCs('C:/p/A.cs', SRC);
    expect(dist(idx)?.get(';')).toBe(1);
    idx.setCs('C:/p/A.cs', `${SRC}// a comment\n`);
    expect(dist(idx)?.get(';')).toBe(1);
    idx.setCs('C:/p/A.cs', `// header\n${SRC}// a comment\n`);
    expect(dist(idx)?.get(';')).toBe(1);
  });

  it('two different files do add up, and removing one takes exactly its share', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    idx.setCs('C:/p/A.cs', SRC);
    idx.setCs('C:/p/B.cs', 'class B { void N() { OldName(); } }\n');
    expect(dist(idx)?.get(';')).toBe(2);
    idx.remove('C:/p/A.cs');
    expect(dist(idx)?.get(';')).toBe(1);
  });

  it('removing the last file with a pattern removes the pattern and its key', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    idx.setCs('C:/p/A.cs', SRC);
    const keys = idx.stats().ngramKeys;
    expect(keys).toBeGreaterThan(0);
    idx.remove('C:/p/A.cs');
    expect(dist(idx)).toBeUndefined();
    expect(idx.stats().ngramKeys).toBe(0);
    expect(idx.bytes).toBe(0);
  });

  it('an edit that deletes the pattern removes its weight; ngram:false refreshes never count again', () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    idx.setCs('C:/p/A.cs', SRC);
    idx.setCs('C:/p/A.cs', `${SRC}// x\n`, 'v2', { ngram: false });
    expect(dist(idx)?.get(';')).toBe(1);
    idx.setCs('C:/p/A.cs', 'class A { void M() { NewName(); } }\n');
    expect(dist(idx)).toBeUndefined();
    expect(idx.ngramNext(['NewName', '(', ')'])?.get(';')).toBe(1);
  });

  it('NgramSource suggests from the current files only (after a change and after a removal)', async () => {
    const idx = new ProjectIndex({ maxBytes: 64 * MB });
    for (let i = 0; i < 3; i++) idx.setCs(`C:/p/F${i}.cs`, `class F${i} { void M() { Frobnicate(); Frobnicate(); } }\n`);
    const ask = async (): Promise<string[]> => {
      const ctx = ctxAt('class T { void M() { Frobnicate(|', {}, {}, { index: idx });
      return (await collect(new NgramSource(() => true), ctx)).map((s) => s.text);
    };
    const before = await ask();
    expect(before.join()).toContain(')');
    for (let i = 0; i < 3; i++) idx.setCs(`C:/p/F${i}.cs`, `class F${i} { void M() { Other(); } }\n`);
    expect(idx.ngramNext(['Frobnicate', '(', ')'])).toBeUndefined();
    const after = await ask();
    expect(before.length).toBeGreaterThan(0); // the pattern is known while those files say so
    expect(after).toEqual([]); // ... and gone once the files no longer contain it
    for (let i = 0; i < 3; i++) idx.remove(`C:/p/F${i}.cs`);
    expect(await ask()).toEqual([]);
  });
});

// ── GhostRuntime: SC-03 + limit change in the same mode ────────────────────────────────────────────────────────────
function fakeMonaco() {
  const providers: any[] = [];
  const monaco: any = {
    Range: class { constructor(public a: number, public b: number, public c: number, public d: number) {} },
    editor: { getEditors: () => [], EndOfLinePreference: { LF: 1 }, EditorOption: { readOnly: 92 } },
    languages: {
      registerInlineCompletionsProvider: (_l: string, p: any) => { providers.push(p); return { dispose() { providers.length = 0; } }; },
      InlineCompletionTriggerKind: { Automatic: 0, Explicit: 1 },
      InlineCompletionEndOfLifeReasonKind: { Accepted: 0, Rejected: 1, Ignored: 2 },
    },
  };
  const model = (id: string, path: string, version: number, text: string) => {
    const lines = text.split('\n');
    const off = (l: number, c: number): number => lines.slice(0, l - 1).reduce((n, x) => n + x.length + 1, 0) + c - 1;
    return {
      id, uri: { fsPath: path, path }, getLanguageId: () => 'csharp', getValue: () => text, getValueLength: () => text.length, getVersionId: () => version,
      getValueInRange: (r: any) => text.slice(off(r.startLineNumber, r.startColumn), off(r.endLineNumber, r.endColumn)), getLineContent: (n: number) => lines[n - 1],
      getLineMaxColumn: (n: number) => (lines[n - 1] ?? '').length + 1, getOffsetAt: (p: any) => off(p.lineNumber, p.column),
      getPositionAt: (o: number) => { const b = text.slice(0, o).split('\n'); return { lineNumber: b.length, column: b[b.length - 1].length + 1 }; },
      onDidChangeContent: () => ({ dispose() {} }),
    };
  };
  return { monaco, providers, model };
}
const SRC_A = 'public class Alpha\n{\n    public void Place(Order order)\n    {\n        \n    }\n}\npublic class Order { }\n';
const SRC_B = 'public class Beta\n{\n    public void Run(Item item)\n    {\n        \n    }\n}\npublic class Item { }\n';

describe('GhostRuntime index membership (SC-03) and live limit change (SC-04)', () => {
  afterEach(() => vi.useRealTimers());
  async function start(over: Partial<SmartSettings> = {}) {
    const { GhostRuntime } = await import('../ghost/runtime');
    const m = fakeMonaco();
    let settings = { ...resolveSmart({ 'smart.ghostDelayMs': 0 }), ...over };
    const sub = (): (() => void) => () => undefined;
    const sources: EngineSources = { currentRoot: () => undefined, onDocOpened: sub, onDocSaved: sub, onWorkspace: sub };
    const rt = await GhostRuntime.start({
      monaco: m.monaco, engine: { resolve: () => ({ values: ALLMAN }), resetHooks: new Set() } as never, storage: new SmartStorage(memFs(), 'C:/d/sc'), sources,
      settings: () => settings, powerSave: () => false, fs: { readDir: async () => [], readBytes: async () => new Uint8Array() }, noteInsertion: () => undefined, onCandidates: () => undefined,
    });
    const visit = async (model: ReturnType<typeof m.model>): Promise<void> => { await m.providers[0].provideInlineCompletions(model, { lineNumber: 5, column: 9 }, { triggerKind: 0 }, { onCancellationRequested: () => ({ dispose() {} }) }); };
    return { rt, m, visit, set: (o: Partial<SmartSettings>) => { settings = { ...settings, ...o }; } };
  }

  it('A → B → A without any edit: the active file is in the index again and B is gone (file mode)', async () => {
    const { rt, m, visit } = await start();
    const a = m.model('m-a', 'C:/p/A.cs', 1, SRC_A);
    const b = m.model('m-b', 'C:/p/B.cs', 1, SRC_B);
    await visit(a); await visit(b);
    expect(rt.index.has('C:/p/A.cs')).toBe(false);
    expect(rt.index.has('C:/p/B.cs')).toBe(true);
    await visit(a);
    expect(rt.index.has('C:/p/A.cs')).toBe(true);
    expect(rt.index.has('C:/p/B.cs')).toBe(false);
    expect(rt.index.typeNamed('Beta')).toHaveLength(0);
    expect(rt.index.typeNamed('Alpha')).toHaveLength(1);
    await rt.stop();
  });

  it('closing and reopening the same path with a fresh model (same version number) indexes the new text', async () => {
    const { rt, m, visit } = await start();
    await visit(m.model('m1', 'C:/p/A.cs', 1, SRC_A));
    expect(rt.index.typeNamed('Alpha')).toHaveLength(1);
    await visit(m.model('m2', 'C:/p/A.cs', 1, SRC_A.replace('Alpha', 'Gamma')));
    expect(rt.index.typeNamed('Gamma')).toHaveLength(1);
    expect(rt.index.typeNamed('Alpha')).toHaveLength(0);
    await rt.stop();
  });

  it('file mode: switching 100 files through the runtime keeps one CsIndex file; stop() empties everything', async () => {
    const { rt, m, visit } = await start();
    for (let i = 0; i < 100; i++) await visit(m.model(`m${i}`, `C:/p/F${i}.cs`, 1, SRC_A.replace('Alpha', `Alpha${i}`)));
    expect(rt.index.cs.stats().files).toBe(1);
    expect(rt.index.typeNamed('Alpha0')).toHaveLength(0);
    const idx = rt.index;
    await rt.stop();
    expect(idx.cs.stats().files).toBe(0);
    expect(idx.fileCount).toBe(0);
    expect(idx.bytes).toBe(0);
  });

  it('changing indexMemoryMb 64 → 16 applies to the existing index without changing the mode', async () => {
    const { rt, set } = await start({ projectIndex: true });
    expect(rt.index.maxBytes).toBe(64 * MB);
    set({ indexMemoryMb: 16 });
    rt.configure();
    expect(rt.index.maxBytes).toBe(16 * MB);
    expect(rt.index.mode).toBe('project');
    await rt.stop();
  });
});
