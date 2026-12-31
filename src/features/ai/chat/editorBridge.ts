/** What the chat does with the editor. Everything goes through `EditorService`; writing a file needs the user's Save As. */
import { platform } from '@/app/services';
import { EditorService } from '@/features/editor/service/EditorService';
import { useGroups } from '@/features/editor/service/groupsStore';
import { useWorkspace } from '@/state/workspace.store';
import { newId } from './store';
import type { ChatAttachment } from './types';
import { findFile, insideRoot } from '../refs/resolve';
import { isSecretPath, REDACTED } from '../security/secrets';
import { fileIndex } from '@/features/project/fileIndex';

const MAX_ATTACHMENT = 40_000;
const EXT: Record<string, string> = {
  csharp: 'cs', cs: 'cs', 'c#': 'cs', xaml: 'xaml', xml: 'xml', json: 'json', typescript: 'ts', ts: 'ts', javascript: 'js', js: 'js',
  python: 'py', powershell: 'ps1', ps1: 'ps1', bash: 'sh', sh: 'sh', markdown: 'md', md: 'md', sql: 'sql', yaml: 'yaml', html: 'html', css: 'css', rust: 'rs',
};

function activeEditor() {
  const g = useGroups.getState();
  return { editor: EditorService.getEditorForGroup(g.focused), path: g.groups[g.focused]?.active ?? undefined };
}

/** Returns an explanation when nothing was inserted. */
const HIDDEN = `This code contains ${REDACTED}, which stands for a hidden secret. Writing it would destroy the real value.`;

export function insertAtCursor(code: string): string | null {
  if (code.includes(REDACTED)) return HIDDEN;
  const { editor } = activeEditor();
  const range = editor?.getSelection();
  if (!editor || !range) return 'Open a file in the editor first.';
  editor.pushUndoStop();
  if (!editor.executeEdits('ai-chat', [{ range, text: code, forceMoveMarkers: true }])) return 'This editor is read-only.';
  editor.pushUndoStop();
  editor.focus();
  return null;
}

export async function newFileFromCode(code: string, language: string): Promise<void> {
  if (code.includes(REDACTED)) throw new Error(HIDDEN);
  const root = useWorkspace.getState().root;
  const name = `NewFile.${EXT[language.toLowerCase()] ?? 'txt'}`;
  const path = await platform().dialog.saveAs({ defaultPath: root ? `${root}/${name}` : name });
  if (!path) return;
  await platform().fs.writeBytes(path, new TextEncoder().encode(code));
  await EditorService.openFile(path);
}

/** The selection of the active editor, or the whole file without one. A string is the reason nothing was attached. */
export function activeContext(): ChatAttachment | string {
  const { editor, path } = activeEditor();
  const model = editor?.getModel();
  if (!editor || !model || !path) return 'Open a file in the editor first.';
  if (isSecretPath(path)) return 'This file may contain secrets and is not attached.';
  const sel = editor.getSelection();
  const selected = sel && !sel.isEmpty() ? sel : null;
  const all = selected ? model.getValueInRange(selected) : model.getValue();
  const label = `${EditorService.relativePath(path)}${selected ? `:${selected.startLineNumber}-${selected.endLineNumber}` : ''}`;
  const cut = all.length > MAX_ATTACHMENT;
  return {
    id: newId('a'), kind: selected ? 'selection' : 'file', label: cut ? `${label} (cut)` : label,
    language: model.getLanguageId(), text: cut ? all.slice(0, MAX_ATTACHMENT) : all,
  };
}

/** Opens `path:line` from an answer. Only files of the workspace; returns why nothing was opened. */
export async function openLocation(path: string, line: number, column?: number): Promise<string | null> {
  const root = useWorkspace.getState().root;
  const rel = insideRoot(path, root);
  const hit = rel === null ? undefined : findFile(rel, fileIndex.files()).path;
  if (!root || !hit) return `${path} was not found in this workspace.`;
  await EditorService.openFile(`${root}/${hit}`, { line, column: column ?? 1 });
  return null;
}
