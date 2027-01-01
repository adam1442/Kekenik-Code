// @vitest-environment jsdom
// Ghost text next to the open completion list, in a real (headless) Monaco 0.58 with its real suggest and inline-completion
// controllers, real keybindings and the real GhostRuntime. And: the list never waits for Smart Completion.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Monaco from 'monaco-editor';
import { stubBrowser } from '@/plugins/builtin/glsl/__tests__/editor/harness';
import type { GhostRuntime } from '../ghost/runtime';
import type { SuggestionSource } from '../ghost/types';
import { resolveSmart } from '../settings';
import { SmartStorage } from '../storage';
import { memFs } from './memfs';

vi.mock('../ghost/monacoContribution', () => ({ loaded: true }));
vi.mock('@/features/editor/service/documents', () => ({ getDoc: () => undefined, listDocs: () => [] }));

// Monaco rejects its own debounced promises with `Canceled` when a request is superseded; VS Code ignores these, so does the test.
const onRejection = (e: unknown): void => { if ((e as Error)?.name !== 'Canceled') throw e; };
process.on('unhandledRejection', onRejection);

/* eslint-disable @typescript-eslint/no-explicit-any -- Monaco internals are reached structurally. */
let monaco: typeof Monaco;
let editor: Monaco.editor.IStandaloneCodeEditor;
let runtime: GhostRuntime;
let items: string[] = [];
let hung = false;
let hungAsked = 0;
const CODE = 'class S\n{\n    private int _width;\n    private int _height;\n\n    void Set(int width, int height)\n    {\n        _width = width;\n        _height = hei\n    }\n}\n';
const LINE = 9;

const wait = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) { if (f()) return; await wait(10); }
  throw new Error(`timeout: ${what}`);
}
const inline = (): any => (editor.getContribution('editor.contrib.inlineCompletionsController') as any).model.get();
const ghost = (): string => {
  const g = inline()?.primaryGhostText?.get();
  return g ? g.parts.map((p: any) => p.text ?? p.lines.map((l: any) => l.line ?? l).join('\n')).join('') : '';
};
const listOpen = (): boolean => !!(editor as any)._contextKeyService.getContextKeyValue('suggestWidgetVisible');
const lineText = (): string => editor.getModel()!.getLineContent(LINE);
const pressTab = (): void => { editor.getDomNode()!.querySelector('textarea, .native-edit-context')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', code: 'Tab', keyCode: 9, bubbles: true, cancelable: true })); };

beforeAll(async () => {
  stubBrowser();
  (HTMLCanvasElement.prototype as any).getContext = () => null;
  monaco = (await import('monaco-editor/editor/editor.api.js')) as unknown as typeof Monaco;
  await import('../../../../node_modules/monaco-editor/esm/vs/editor/contrib/suggest/browser/suggestController.js' as string);
  await import('../../../../node_modules/monaco-editor/esm/vs/editor/contrib/inlineCompletions/browser/inlineCompletions.contribution.js' as string);
  monaco.languages.register({ id: 'csharp' });
  monaco.languages.registerCompletionItemProvider('csharp', {
    provideCompletionItems: (model, position) => {
      const w = model.getWordUntilPosition(position);
      return { suggestions: items.map((label, i) => ({ label, kind: 4, insertText: label, sortText: String(i), range: new monaco.Range(position.lineNumber, w.startColumn, position.lineNumber, position.column) })) };
    },
  });
  const never: SuggestionSource = { id: 'hung', isEnabled: () => hung, budgetMs: 60_000, async *provide() { hungAsked++; await new Promise(() => undefined); } };
  const { GhostRuntime } = await import('../ghost/runtime');
  const settings = resolveSmart({ 'smart.ghostDelayMs': 0 });
  const off = (): (() => void) => () => undefined;
  runtime = await GhostRuntime.start({
    monaco, engine: { resolve: () => null, resetHooks: new Set() } as never, storage: new SmartStorage(memFs(), 'C:/app/data/smartcomplete'),
    sources: { currentRoot: () => undefined, onDocOpened: off, onDocSaved: off, onWorkspace: off }, settings: () => settings, powerSave: () => false,
    fs: { readDir: async () => [], readBytes: async () => new Uint8Array() }, noteInsertion: () => undefined, onCandidates: () => undefined, extraSources: () => [never],
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  editor = monaco.editor.create(host, { model: monaco.editor.createModel(CODE, 'csharp'), quickSuggestions: false, minimap: { enabled: false }, overviewRulerLanes: 0, overviewRulerBorder: false, hideCursorInOverviewRuler: true, scrollbar: { vertical: 'hidden' } });
}, 120_000);
afterAll(async () => { editor?.dispose(); await runtime?.stop(); });

beforeEach(async () => {
  editor.trigger('t', 'hideSuggestWidget', {});
  await wait(30);
  hung = false;
  editor.getModel()!.setValue(CODE);
  editor.setPosition({ lineNumber: LINE, column: lineText().length + 1 });
  editor.focus();
});
async function openList(labels: string[]): Promise<void> {
  items = labels;
  editor.trigger('t', 'editor.action.triggerSuggest', {});
  await until(listOpen, 'suggest widget');
}

describe('ghost text next to the completion list', () => {
  it('shows the continuation of the selected item; the first Tab accepts the item only, the next one the rest', async () => {
    await openList(['height']);
    await until(() => ghost().includes(';'), 'continuation');
    expect(ghost()).toBe('ght;');
    pressTab();
    await until(() => !listOpen(), 'list closed');
    expect(lineText()).toBe('        _height = height'); // the list's item, not the `;`
    await until(() => ghost() === ';', 'the rest stays as ghost text');
    pressTab();
    await until(() => lineText().endsWith(';'), 'second Tab');
    expect(lineText()).toBe('        _height = height;');
  });
  it('offers nothing for an item the sources would not continue', async () => {
    await openList(['heightMap']);
    await wait(150);
    expect(ghost()).not.toContain(';');
    pressTab();
    await until(() => !listOpen(), 'list closed');
    expect(lineText()).toBe('        _height = heightMap');
  });
  it('does not count moving through the list as a rejection', async () => {
    const rejected = (): number => Object.values(runtime.behavior.snapshot().patterns).reduce((n, c) => n + c.rejected, 0);
    const before = rejected();
    await openList(['height', 'heightMap']);
    await until(() => ghost().includes(';'), 'continuation');
    editor.trigger('t', 'selectNextSuggestion', {});
    await wait(100);
    editor.trigger('t', 'hideSuggestWidget', {});
    await wait(50);
    expect(rejected()).toBe(before);
  });
  it('the list opens and accepts at once while a ghost source never answers', async () => {
    hung = true;
    const asked = hungAsked;
    editor.getModel()!.setValue(CODE.replace('_height = hei', 'var zz = hei'));
    editor.setPosition({ lineNumber: LINE, column: lineText().length + 1 });
    await openList(['height']);
    await until(() => hungAsked > asked, 'the hung source was asked');
    pressTab();
    await until(() => !listOpen(), 'list closed');
    expect(lineText()).toBe('        var zz = height');
  });
});
