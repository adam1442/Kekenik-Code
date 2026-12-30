import type { editor } from 'monaco-editor';
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { uid } from '@/core/ids';
import { basename } from '@/platform/path';
import { notify } from '@/state/notifications.store';
import { useSettings } from '@/state/settings.store';
import { pinHoverDelegateFactory } from '../monaco/hoverPin';
import { loadMonaco } from '../monaco/loader';
import { themeForApp } from '../monaco/themes';
import { getDocState, openDoc, releaseDoc } from '../service/documents';
import type { DiffSide } from '../service/diffStore';
import { EditorService } from '../service/EditorService';
import { isPathOpen } from '../service/groupsStore';
import { saveDoc } from '../service/saveService';
import './diff.css';

export interface DiffApi {
  next(): void;
  prev(): void;
}

interface Props {
  left: DiffSide;
  right: DiffSide;
  sideBySide: boolean;
  ignoreWhitespace: boolean;
  apiRef?: Ref<DiffApi>;
}

/** Edits made here must stay visible: an unsaved document without a tab gets one, otherwise Save All would write it unseen. */
function releaseWorking(path: string): void {
  if (!getDocState(path)?.dirty || isPathOpen(path)) return releaseDoc(path);
  void EditorService.openFile(path, { activate: false });
  notify({ kind: 'info', title: 'Unsaved changes kept', message: `${basename(path)} has unsaved changes and was opened in a tab.`, timeoutMs: 5000 });
}

/** Monaco diff editor on temporary models (revisions are read-only; a working-tree side shares the real document). */
export function DiffView({ left, right, sideBySide, ignoreWhitespace, apiRef }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const ed = useRef<editor.IStandaloneDiffEditor | null>(null);
  const initial = useRef({ sideBySide, ignoreWhitespace });
  initial.current = { sideBySide, ignoreWhitespace };
  const [error, setError] = useState<string | null>(null);
  const [readOnly, setReadOnly] = useState(false);

  useImperativeHandle(apiRef, () => ({ next: () => ed.current?.goToDiff('next'), prev: () => ed.current?.goToDiff('previous') }), []);

  useEffect(() => {
    let disposed = false;
    let cleanup: (() => void) | undefined;
    setError(null);
    setReadOnly(false);
    void (async () => {
      let d: editor.IStandaloneDiffEditor | undefined;
      const temps: editor.ITextModel[] = [];
      let held: string | undefined;
      const destroy = (): void => {
        d?.setModel(null);
        d?.dispose();
        temps.forEach((m) => m.dispose());
        if (held) releaseWorking(held);
      };
      try {
        const monaco = await loadMonaco();
        if (disposed || !host.current) return;
        monaco.editor.setTheme(themeForApp(useSettings.getState().theme));
        d = monaco.editor.createDiffEditor(host.current, {
          automaticLayout: true, renderSideBySide: initial.current.sideBySide, ignoreTrimWhitespace: initial.current.ignoreWhitespace, originalEditable: false,
          readOnly: !right.workingPath, minimap: { enabled: false }, scrollBeyondLastLine: false, renderOverviewRuler: true, fontSize: 13, enableSplitViewResizing: true,
          useInlineViewWhenSpaceIsLimited: false, hideUnchangedRegions: { enabled: false },
        });
        pinHoverDelegateFactory(monaco);
        const stamp = uid('d');
        const mk = (s: DiffSide, tag: string): editor.ITextModel => {
          const m = monaco.editor.createModel(s.text, undefined, monaco.Uri.from({ scheme: 'kekenik-diff', path: `/${stamp}/${tag}/${basename(s.path) || 'file'}` }));
          temps.push(m);
          return m;
        };
        const lm = mk(left, 'l');
        let rm: editor.ITextModel;
        const working = right.workingPath;
        if (working) {
          rm = (await openDoc(working)).model;
          held = working;
        } else rm = mk(right, 'r');
        if (disposed) return destroy();
        const locked = !!working && !!getDocState(working)?.readOnly;
        if (locked) d.updateOptions({ readOnly: true });
        setReadOnly(locked);
        d.setModel({ original: lm, modified: rm });
        if (working && !locked) d.getModifiedEditor().addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => void saveDoc(working));
        ed.current = d;
        cleanup = () => {
          ed.current = null;
          destroy();
        };
      } catch (e) {
        destroy();
        if (!disposed) setError(e instanceof Error ? e.message : String(e));
      }
    })();
    return () => {
      disposed = true;
      cleanup?.();
    };
  }, [left, right]);

  useEffect(() => {
    ed.current?.updateOptions({ renderSideBySide: sideBySide, ignoreTrimWhitespace: ignoreWhitespace });
  }, [sideBySide, ignoreWhitespace]);

  return (
    <div className="kk-diff-view">
      <div className="kk-diff-labels"><span>{left.label}</span><span>{right.label}{right.workingPath && !error ? (readOnly ? ' (read-only)' : ' (editable)') : ''}</span></div>
      {error && <div className="kk-diff-error" role="alert" dir="auto">Cannot show the diff: {error}</div>}
      <div ref={host} className="kk-diff-host" hidden={!!error} />
    </div>
  );
}
