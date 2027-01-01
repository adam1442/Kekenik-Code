import type * as M from 'monaco-editor';
import { EditTracker } from './editTracker';
import type { GhostOrchestrator } from './orchestrator';
import { ghostSuppressed, isPostfixPending, setGhostVisible } from './state';
import type { CompletionContext, Suggestion } from './types';

/** The completion list's selected item: it replaces columns `startColumn`..`endColumn` of the caret line with `text`. */
export interface SelectedItem { startColumn: number; endColumn: number; text: string }

export interface GhostHost {
  orchestrator: GhostOrchestrator;
  /** Builds the context for the caret (and keeps the index of the current file fresh). `null` = do not suggest here. */
  buildContext(model: M.editor.ITextModel, position: M.Position, trigger: 'auto' | 'explicit', selected?: SelectedItem): CompletionContext | null;
  /** Debug only: why a request ended before the sources were asked (fixed code). */
  note?(code: string): void;
  /** The accepted text was inserted: the caller notes it for style learning and the format-on-type guard. */
  onAccepted?(model: M.editor.ITextModel, text: string, startLine: number, endLine: number): void;
  now?(): number;
}

const ctrlOf = (ed: M.editor.ICodeEditor | undefined, id: string): Record<string, unknown> | null => (ed?.getContribution(id) as unknown as Record<string, unknown> | null) ?? null;
export function editorKeyState(ed: M.editor.ICodeEditor | undefined): { suggestVisible: boolean; snippetActive: boolean } {
  const sc = ctrlOf(ed, 'editor.contrib.suggestController') as { model?: { state: number } } | null;
  const sn = ctrlOf(ed, 'snippetController2') as { isInSnippet?(): boolean } | null;
  return { suggestVisible: !!sc?.model?.state, snippetActive: !!sn?.isInSnippet?.() };
}

/**
 * The only InlineCompletionsProvider of the app. Everything (debounce, cancellation, scoring, style) happens in the
 * orchestrator; this file maps it onto Monaco and reports what the user did with each suggestion.
 * Monaco already provides: multi-line ghost text, `Tab` accept, `Ctrl+→` accept word, `Alt+]` / `Alt+[` cycling, `Esc`.
 */
export function registerGhostProvider(monaco: typeof M, host: GhostHost): M.IDisposable {
  /** `listed`: a preview next to the open completion list. It is not counted: moving through the list would read as rejections. */
  const byItem = new WeakMap<object, { s: Suggestion; model: M.editor.ITextModel; listed: boolean }>();
  const shown = new WeakSet<object>();
  /** Items of ours currently on screen (several lists can overlap while Monaco swaps them). */
  const onScreen = new Set<object>();
  const partials = new WeakSet<object>();
  const tracker = new EditTracker();
  let trackSub: M.IDisposable | null = null;
  const now = (): number => (host.now ? host.now() : Date.now());
  let trackTimer: ReturnType<typeof setTimeout> | null = null;
  const stopTracking = (): void => { tracker.clear(); trackSub?.dispose(); trackSub = null; if (trackTimer) clearTimeout(trackTimer); trackTimer = null; };

  const track = (model: M.editor.ITextModel, s: Suggestion): void => {
    stopTracking();
    const onEdited = (): void => { host.orchestrator.editedAfterAccept(s); stopTracking(); };
    const sub = model.onDidChangeContent((e) => { if (tracker.onChange(e.changes, now())) stopTracking(); });
    trackSub = sub;
    // The window (10 s) is closed by a timer in every case: without it the content listener of the model stayed until the next edit.
    trackTimer = setTimeout(() => { if (trackSub === sub) stopTracking(); }, 10_500);
    const sample = s.text;
    const ed = monaco.editor.getEditors().find((x) => x.getModel() === model);
    const pos = ed?.getPosition();
    if (pos) {
      const end = model.getOffsetAt(pos);
      const start = end - sample.length;
      if (start >= 0 && model.getValueInRange({ startLineNumber: model.getPositionAt(start).lineNumber, startColumn: model.getPositionAt(start).column, endLineNumber: pos.lineNumber, endColumn: pos.column }).replace(/\r\n/g, '\n') === sample) { tracker.beginApplied(start, end, sample, now(), onEdited); return; }
    }
    tracker.beginPending(sample, now(), onEdited);
  };

  const provider: M.languages.InlineCompletionsProvider = {
    debounceDelayMs: 0, // the orchestrator owns the debounce
    async provideInlineCompletions(model, position, context, token) {
      const empty = { items: [] };
      if (model.getLanguageId() !== 'csharp' || host.orchestrator.disposed) return empty;
      if (model.getLineMaxColumn(position.lineNumber) > 4001) return empty; // a data line (base64 …), not code being typed: nothing to analyse
      const ed = monaco.editor.getEditors().find((e) => e.getModel() === model && e.hasTextFocus()) ?? monaco.editor.getEditors().find((e) => e.getModel() === model);
      if (ed) {
        const sel = ed.getSelection();
        if ((sel && !sel.isEmpty()) || (ed.getSelections()?.length ?? 1) > 1 || ed.getOption(monaco.editor.EditorOption.readOnly)) { host.note?.('selection-or-read-only'); return empty; }
      }
      const line = model.getLineContent(position.lineNumber).slice(0, position.column - 1);
      const ks = editorKeyState(ed);
      // With the completion list open only the continuation of its selected item is offered. Monaco shows it only while it extends
      // that item, and leaves Tab with the list (its inline-accept key is bound to "suggest widget not visible").
      const info = context.selectedSuggestionInfo;
      let selected: SelectedItem | undefined;
      if (info) {
        const r = info.range;
        if (!r || info.isSnippetText || ks.snippetActive || r.startLineNumber !== position.lineNumber || r.endLineNumber !== position.lineNumber || !/^[\p{L}_][\p{L}\p{N}_]*$/u.test(info.text)) { host.note?.('list-item-not-continuable'); return empty; }
        selected = { startColumn: r.startColumn, endColumn: r.endColumn, text: info.text };
      } else if (ghostSuppressed({ ...ks, postfixPending: isPostfixPending(line) })) { host.note?.(ks.snippetActive ? 'snippet-active' : ks.suggestVisible ? 'list-open' : 'member-access'); return empty; }
      const ctrl = new AbortController();
      const sub = token.onCancellationRequested(() => ctrl.abort());
      try {
        const trigger = context.triggerKind === monaco.languages.InlineCompletionTriggerKind.Explicit ? 'explicit' : 'auto';
        // Debounce first, analyse afterwards: tokenising + indexing the whole file is ~40 ms on a 5000-line file and must not run per keystroke.
        if (!(await host.orchestrator.settle(trigger, ctrl.signal))) return empty;
        const ctx = host.buildContext(model, position, trigger, selected);
        if (!ctx || (selected && ctx.partial !== selected.text)) return empty;
        const list = await host.orchestrator.suggest(ctx, ctrl.signal, { settled: true });
        if (ctrl.signal.aborted || !list.length) return empty;
        const range = selected ? new monaco.Range(position.lineNumber, selected.startColumn, position.lineNumber, selected.endColumn)
          : new monaco.Range(position.lineNumber, position.column - ctx.partial.length, position.lineNumber, position.column);
        const items = list.map((s) => {
          const item: M.languages.InlineCompletion = { insertText: s.text, range };
          byItem.set(item, { s, model, listed: !!selected });
          return item;
        });
        return { items, enableForwardStability: true };
      } catch {
        return empty; // never surface errors to the editor
      } finally {
        sub.dispose();
      }
    },
    handleItemDidShow(_list, item) {
      onScreen.add(item);
      setGhostVisible(true);
      const e = byItem.get(item);
      if (e && !e.listed && !shown.has(item)) { shown.add(item); host.orchestrator.shown(e.s); }
    },
    handlePartialAccept(_list, item) {
      const e = byItem.get(item);
      if (e && !e.listed && !partials.has(item)) { partials.add(item); host.orchestrator.accepted(e.s, true); }
    },
    handleEndOfLifetime(_list, item, reason) {
      onScreen.delete(item);
      setGhostVisible(onScreen.size > 0);
      const e = byItem.get(item);
      if (!e) return;
      if (e.listed) {
        // not counted; only the inserted lines are still protected from format-on-type
        const at = monaco.editor.getEditors().find((x) => x.getModel() === e.model)?.getPosition()?.lineNumber;
        if (at && reason.kind === monaco.languages.InlineCompletionEndOfLifeReasonKind.Accepted) host.onAccepted?.(e.model, e.s.text, Math.max(1, at - e.s.text.split('\n').length + 1), at);
        return;
      }
      const K = monaco.languages.InlineCompletionEndOfLifeReasonKind;
      if (reason.kind === K.Accepted) {
        if (!partials.has(item)) host.orchestrator.accepted(e.s, false);
        const lines = e.s.text.split('\n').length;
        const ed = monaco.editor.getEditors().find((x) => x.getModel() === e.model);
        const at = ed?.getPosition()?.lineNumber;
        if (at) host.onAccepted?.(e.model, e.s.text, Math.max(1, at - lines + 1), at);
        track(e.model, e.s);
      } else if (reason.kind === K.Rejected) host.orchestrator.rejected(e.s);
      else if (reason.kind === K.Ignored && reason.userTypingDisagreed && shown.has(item)) host.orchestrator.rejected(e.s);
    },
    disposeInlineCompletions(list) { for (const it of list.items) onScreen.delete(it); setGhostVisible(onScreen.size > 0); },
  };
  const reg = monaco.languages.registerInlineCompletionsProvider('csharp', provider);
  return { dispose: () => { reg.dispose(); stopTracking(); onScreen.clear(); setGhostVisible(false); } };
}
