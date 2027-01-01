// @vitest-environment jsdom
// SC-01: accepting a completion item reports to Smart Completion exactly once, through the adapter's own accept commands — in a real
// (headless) Monaco 0.58 with its real SuggestController, not a fake one.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Monaco from 'monaco-editor';
import { stubBrowser } from '@/plugins/builtin/glsl/__tests__/editor/harness';
import { setAcceptImpl, setRankImpl, setCandidateSink, setListSink, smartRankHook, isRankInstalled } from '@/features/smartcomplete/hook';

/* eslint-disable @typescript-eslint/no-explicit-any -- Monaco internals and the LSP client are faked structurally. */
let monaco: typeof Monaco;
let editor: Monaco.editor.IStandaloneCodeEditor;
let provider: Monaco.IDisposable;
const server: { items: any[] } = { items: [] };
const executed: string[] = [];
const client: any = {
  options: () => ({ triggerCharacters: ['.'] }),
  supports: () => false,
  request: async (method: string, params: any) => {
    if (method === 'workspace/executeCommand') { executed.push(params.command); return null; }
    return { items: server.items, isIncomplete: false };
  },
};
const accepted: string[] = [];
const ranked: object[] = [];

const wait = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function untilTrue(f: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) { if (f()) return; await wait(10); }
  throw new Error(`timeout: ${what}`);
}

beforeAll(async () => {
  stubBrowser();
  (HTMLCanvasElement.prototype as any).getContext = () => null; // jsdom has no canvas; Monaco only measures with it
  monaco = (await import('monaco-editor/editor/editor.api.js')) as unknown as typeof Monaco;
  // the real SuggestController (registers `editor.contrib.suggestController` and its commands); editor.api alone has no contributions
  await import('../../../../../node_modules/monaco-editor/esm/vs/editor/contrib/suggest/browser/suggestController.js' as string);
  await import('../../../../../node_modules/monaco-editor/esm/vs/editor/contrib/parameterHints/browser/parameterHints.js' as string);
  const { completionAdapter } = await import('../completion');
  provider = completionAdapter({
    monaco, client, languages: ['plaintext'], settings: () => ({ completionSnippets: true }) as any,
    sync: { isOpen: () => true } as any,
  });
  const host = document.createElement('div');
  document.body.appendChild(host);
  editor = monaco.editor.create(host, { model: monaco.editor.createModel('', 'plaintext', monaco.Uri.parse('file:///t.txt')), quickSuggestions: false, minimap: { enabled: false }, overviewRulerLanes: 0, overviewRulerBorder: false, hideCursorInOverviewRuler: true, scrollbar: { vertical: 'hidden' } });
}, 120_000);
afterAll(() => { provider?.dispose(); editor?.dispose(); });

beforeEach(() => {
  accepted.length = 0; ranked.length = 0; executed.length = 0;
  editor.getModel()!.setValue('');
  editor.setPosition({ lineNumber: 1, column: 1 });
  installRanking(true);
});
function installRanking(on: boolean): void {
  setRankImpl(on ? (_m, _p, items) => { ranked.push(...items); } : null);
  setAcceptImpl(on ? (c) => { if (ranked.includes(c)) accepted.push(String((c as any).label)); } : null);
}

async function openList(): Promise<void> {
  editor.focus();
  editor.trigger('t', 'editor.action.triggerSuggest', {});
  const ctrl: any = editor.getContribution('editor.contrib.suggestController');
  await untilTrue(() => ctrl.widget.value?._widget?.getDomNode?.()?.classList?.contains('visible') ?? !!(editor as any)._contextKeyService.getContextKeyValue('suggestWidgetVisible'), 'suggest widget');
}
const plain = (label: string, extra: object = {}): any => ({ label, kind: 6, insertText: label, ...extra });
const method = (label: string): any => ({ label, kind: 2, insertText: label });

async function acceptViaCommand(): Promise<void> {
  editor.trigger('t', 'acceptSelectedSuggestion', {});
  await wait(50);
}

describe('SC-01 acceptance in real Monaco', () => {
  it('uses the real controller contract (onWillInsertSuggestItem, no onDidSelect)', () => {
    const ctrl: any = editor.getContribution('editor.contrib.suggestController');
    expect(typeof ctrl.onWillInsertSuggestItem).toBe('function');
    expect(ctrl.onDidSelect).toBeUndefined();
    expect(isRankInstalled()).toBe(true);
  });

  it('reports an item without finishing logic once (Tab/Enter path) and keeps its server command', async () => {
    server.items = [plain('alpha', { command: { title: 'srv', command: 'server.after', arguments: [] } })];
    await openList();
    await acceptViaCommand();
    expect(editor.getModel()!.getValue()).toBe('alpha');
    expect(accepted).toEqual(['alpha']);
    expect(executed).toEqual(['server.after']);
  });

  it('reports an item that has finishing logic (attached accept command) once', async () => {
    server.items = [method('Run')];
    await openList();
    await acceptViaCommand();
    expect(editor.getModel()!.getValue()).toContain('Run');
    expect(accepted).toEqual(['Run']);
  });

  it('reports a commit-character acceptance once', async () => {
    server.items = [plain('beta', { commitCharacters: [';'] })];
    await openList();
    editor.trigger('keyboard', 'type', { text: ';' });
    await wait(50);
    expect(editor.getModel()!.getValue()).toBe('beta;');
    expect(accepted).toEqual(['beta']);
  });

  it('reports a pick made by moving the selection and accepting (list click path) once', async () => {
    server.items = [plain('first'), plain('second')];
    await openList();
    editor.trigger('t', 'selectNextSuggestion', {});
    await acceptViaCommand();
    expect(editor.getModel()!.getValue()).toBe('second');
    expect(accepted).toEqual(['second']);
  });

  it('the list never depends on Smart Completion: its hooks are synchronous and their failures change nothing', async () => {
    const boom = (): never => { throw new Error('smart completion broke'); };
    setRankImpl(boom); setCandidateSink(boom); setListSink(boom);
    try {
      server.items = [plain('delta'), plain('epsilon')];
      await openList();
      expect((await provideItems()).map((s: any) => s.label)).toEqual(['delta', 'epsilon']);
      const given = [{ label: 'a' }];
      // not a promise: there is nothing the adapter could wait for
      expect(smartRankHook({ id: 'm', getVersionId: () => 1, getLineContent: () => '' }, { lineNumber: 1, column: 1 }, given)).toBe(given);
    } finally { setCandidateSink(null); setListSink(null); }
  });

  it('records nothing and keeps the original command while ranking is off', async () => {
    installRanking(false);
    server.items = [plain('gamma', { command: { title: 'srv', command: 'server.after', arguments: [] } }), method('Go')];
    await openList();
    const got = await provideItems();
    expect(got.find((s: any) => s.label === 'gamma').command.id).toBe('kk.lsp.executeCommand');
    await acceptViaCommand();
    expect(editor.getModel()!.getValue()).toBe('gamma');
    expect(accepted).toEqual([]);
    expect(executed).toEqual(['server.after']);
    void vi;
  });
});

/** The provider as Monaco's registry sees it (for asserting on the listed items). */
async function provideItems(): Promise<any[]> {
  const features: any = await import('../../../../../node_modules/monaco-editor/esm/vs/editor/common/services/languageFeatures.js' as string);
  const services: any = await import('../../../../../node_modules/monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js' as string);
  const reg = services.StandaloneServices.get(features.ILanguageFeaturesService).completionProvider.ordered(editor.getModel()!);
  const tok = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };
  const r = await reg[0].provideCompletionItems(editor.getModel(), editor.getPosition(), { triggerKind: 0 }, tok);
  return r.suggestions;
}
