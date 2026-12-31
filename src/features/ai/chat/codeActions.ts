/** Editor entry points: context menu and lightbulb (squiggles). Registered at start-up; holds no timers and loads nothing. */
import type { editor, IRange, languages } from 'monaco-editor';
import { EditorService } from '@/features/editor/service/EditorService';
import { useGroups } from '@/features/editor/service/groupsStore';
import type { MonacoNS } from '@/features/editor/monaco/loader';
import { askAi, type AskMode, type AskRequest } from './ask';

const COMMAND = 'kk.ai.ask';

/** The selection of an editor, or its current line. */
export function requestFor(ed: editor.ICodeEditor, mode: AskMode, path: string | undefined): AskRequest | null {
  const model = ed.getModel();
  const sel = ed.getSelection();
  if (!model || !sel || !path) return null;
  const range = sel.isEmpty()
    ? { startLineNumber: sel.startLineNumber, startColumn: 1, endLineNumber: sel.startLineNumber, endColumn: model.getLineMaxColumn(sel.startLineNumber) }
    : sel;
  const code = model.getValueInRange(range);
  return code.trim() ? { mode, path, code, line: range.startLineNumber, endLine: range.endLineNumber } : null;
}

export function askFromEditor(mode: AskMode, ed?: editor.ICodeEditor): void {
  const g = useGroups.getState();
  const target = ed ?? EditorService.getEditorForGroup(g.focused);
  const request = target ? requestFor(target, mode, g.groups[g.focused]?.active ?? undefined) : null;
  if (request) askAi(request);
}

type Marker = Pick<editor.IMarkerData, 'message' | 'code' | 'startLineNumber' | 'endLineNumber'>;

export function markerRequest(mode: AskMode, markers: readonly Marker[], path: string): AskRequest {
  const code = (m: Marker): string => (typeof m.code === 'string' ? m.code : m.code?.value ?? '');
  const first = markers[0]!;
  return {
    mode, path, line: first.startLineNumber, endLine: first.endLineNumber, label: code(first) || 'Diagnostic',
    details: markers.slice(0, 5).map((m) => `${code(m)} ${m.message} (line ${m.startLineNumber})`.trim()).join('\n'),
  };
}

export function registerAiCodeActions(monaco: MonacoNS): void {
  monaco.editor.registerCommand(COMMAND, (_accessor, request: AskRequest) => askAi(request));
  monaco.languages.registerCodeActionProvider('*', {
    provideCodeActions(model: editor.ITextModel, range: IRange, context: languages.CodeActionContext) {
      const actions: languages.CodeAction[] = [];
      const path = model.uri.scheme === 'file' ? model.uri.fsPath : undefined;
      const add = (title: string, kind: string, request: AskRequest): void =>
        void actions.push({ title, kind, command: { id: COMMAND, title, arguments: [request] } });
      if (path && context.markers.length) {
        add('Fix with AI', 'quickfix', markerRequest('fix', context.markers, path));
        add('Explain with AI', 'quickfix', markerRequest('explain', context.markers, path));
      } else if (path && (range.startLineNumber !== range.endLineNumber || range.startColumn !== range.endColumn)) {
        add('Add Selection to AI Chat', 'refactor', { mode: 'add', path, code: model.getValueInRange(range), line: range.startLineNumber, endLine: range.endLineNumber });
      }
      return { actions, dispose() {} };
    },
  });
}
