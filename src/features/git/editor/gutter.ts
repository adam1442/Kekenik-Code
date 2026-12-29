import type { editor, IDisposable } from 'monaco-editor';
import { debounce } from '@/core/async';
import { notify } from '@/state/notifications.store';
import { showContextMenu } from '@/ui/menuStore';
import type { MonacoNS } from '@/features/editor/monaco/loader';
import { gitEvents, useGit } from '../controller';
import { openChangeDiff } from '../diffSources';
import { getGitSettings } from '../settings';
import { splitLines } from '../utils';
import { editorTextLines } from './blame';
import { headText, repoFile } from './editorUtil';
import { lineDiff, type Hunk } from './lineDiff';
import { anchorLine, hunksInRange, revertEdit } from './bufferMap';
import { writeClipboard } from '@/ui/clipboard';

const MAX_LINES = 30000;

export interface GutterController {
  /** Jumps to the next / previous changed block. */
  go(dir: 1 | -1): boolean;
  /** Restores the committed text of every change touching the current selection. Returns false when there is none. */
  rollbackSelection(): boolean;
}
const controllers = new WeakMap<editor.IStandaloneCodeEditor, GutterController>();
export const gutterControllerFor = (ed: editor.IStandaloneCodeEditor): GutterController | undefined => controllers.get(ed);

const cssColor = (name: string, fallback: string): string => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

/** Gutter change markers: green = added, blue = modified, red triangle = deleted. Computed off the hot path (debounced 300 ms). */
export function attachGutter(ed: editor.IStandaloneCodeEditor, monaco: MonacoNS): IDisposable {
  const coll = ed.createDecorationsCollection([]);
  let hunks: Hunk[] = [];
  let base: string[] = [];
  let seq = 0;

  const compute = async (): Promise<void> => {
    const model = ed.getModel();
    const mine = ++seq;
    const f = repoFile(model);
    if (!model || !f || !getGitSettings().gutterMarkers || model.getLineCount() > MAX_LINES) {
      hunks = [];
      coll.clear();
      return;
    }
    const st = useGit.getState().status;
    const entry = st?.changes.find((c) => c.path === f.rel);
    const text = entry?.kind === 'untracked' || entry?.kind === 'added' ? null : await headText(f.root, entry?.origPath ?? f.rel);
    if (mine !== seq) return;
    if (text === null) {
      hunks = [];
      coll.clear();
      return;
    }
    base = splitLines(text);
    hunks = lineDiff(base, editorTextLines(model));
    const decos: editor.IModelDeltaDecoration[] = hunks.map((h) => {
      const cls = h.aCount === 0 ? 'git-gutter-added' : h.bCount === 0 ? 'git-gutter-deleted' : 'git-gutter-modified';
      const startLine = anchorLine(h, model.getLineCount()) + 1;
      const color = h.aCount === 0 ? cssColor('--git-add', '#5fad65') : h.bCount === 0 ? cssColor('--git-del', '#f75464') : cssColor('--git-mod', '#4d8dd8');
      return {
        range: new monaco.Range(startLine, 1, h.bCount === 0 ? startLine : h.bStart + h.bCount, 1),
        options: {
          isWholeLine: true, linesDecorationsClassName: cls,
          overviewRuler: { color, position: monaco.editor.OverviewRulerLane.Left },
          minimap: { color, position: monaco.editor.MinimapPosition.Gutter },
        },
      };
    });
    coll.set(decos);
  };
  const schedule = debounce(() => void compute(), 300);

  const subs: IDisposable[] = [ed.onDidChangeModel(() => schedule()), ed.onDidChangeModelContent(() => schedule())];
  const offStatus = gitEvents.status.event(() => schedule());
  const offHead = gitEvents.head.event(() => schedule());
  schedule();

  /** Hunks are recomputed on demand: the decorations are debounced and may lag behind the last keystroke. */
  const fresh = (): Hunk[] => {
    const model = ed.getModel();
    return model && hunks.length > 0 ? lineDiff(base, editorTextLines(model)) : [];
  };
  const rollback = (list: readonly Hunk[]): void => {
    const model = ed.getModel();
    if (!model || list.length === 0 || ed.getOption(monaco.editor.EditorOption.readOnly)) return;
    const lines = model.getLinesContent();
    ed.pushUndoStop();
    ed.executeEdits('git-rollback', list.map((h) => {
      const e = revertEdit(lines, base, h, model.getEOL());
      return { range: new monaco.Range(e.startLineNumber, e.startColumn, e.endLineNumber, e.endColumn), text: e.text };
    }));
    ed.pushUndoStop();
  };

  controllers.set(ed, {
    go(dir) {
      const model = ed.getModel();
      const list = fresh();
      if (!model || list.length === 0) return false;
      const at = (ed.getPosition()?.lineNumber ?? 1) - 1;
      const lines = list.map((h) => anchorLine(h, model.getLineCount()));
      const next = dir === 1 ? (lines.find((l) => l > at) ?? lines[0]) : ([...lines].reverse().find((l) => l < at) ?? lines[lines.length - 1]);
      ed.setPosition({ lineNumber: (next ?? 0) + 1, column: 1 });
      ed.revealLineInCenterIfOutsideViewport((next ?? 0) + 1);
      ed.focus();
      return true;
    },
    rollbackSelection() {
      const model = ed.getModel();
      const sel = ed.getSelection();
      if (!model || !sel) return false;
      // A selection ending at column 1 does not include that line.
      const to = sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber;
      const list = hunksInRange(fresh(), sel.startLineNumber, to, model.getLineCount());
      rollback(list);
      return list.length > 0;
    },
  });

  subs.push(ed.onMouseDown((e) => {
    if (e.target.type !== monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS || !e.target.position) return;
    const cls = (e.target.element as HTMLElement | null)?.className ?? '';
    if (typeof cls !== 'string' || !cls.includes('git-gutter')) return;
    const model = ed.getModel();
    const f = repoFile(model);
    if (!model || !f) return;
    const line = e.target.position.lineNumber;
    const h = hunksInRange(fresh(), line, line, model.getLineCount())[0];
    if (!h) return;
    const oldText = base.slice(h.aStart, h.aStart + h.aCount).join(model.getEOL());
    showContextMenu(e.event.browserEvent, [
      { id: 'rb', label: 'Rollback This Change', icon: 'undo', run: () => rollback([h]) },
      { id: 'diff', label: 'Show Diff', run: () => void openChangeDiff(f.root, { path: f.rel, x: '.', y: 'M', kind: 'modified' }) },
      { id: 'copy', label: 'Copy Old Text', icon: 'copy', disabled: h.aCount === 0, run: () => void writeClipboard(oldText).then(() => notify({ kind: 'info', title: 'Old text copied', timeoutMs: 1500 })) },
    ]);
  }));

  return { dispose: () => { seq++; controllers.delete(ed); offStatus(); offHead(); subs.forEach((s) => s.dispose()); coll.clear(); } };
}
