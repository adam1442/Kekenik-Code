import { track } from '@/core/registrationScope';
import type { editor, IDisposable } from 'monaco-editor';
import { Emitter } from '@/core/events';
import { platformReady } from '@/app/services';
import { createLogger } from '@/core/log';
import { notify } from '@/state/notifications.store';
import { getEditorSettings } from '../editorSettings';
import { encodeText, encodingLabel, type EncodingId } from '../io/encoding';
import { loadMonaco } from '../monaco/loader';
import { linesEndingInString } from './stringLines';
import { docEvents, docKey, getDoc, getDocState, KEPT_DELETED, listDocs, patchDoc, reloadDoc, useDocs, type Doc } from './documents';

const log = createLogger('editor.save');

export interface FormatterContext {
  path: string;
  model: editor.ITextModel;
}
type Formatter = (ctx: FormatterContext) => void | Promise<void>;
const formatters: Formatter[] = [];

/** Format-on-save hook: agent 3 registers the Roslyn formatter here (it applies its edits to `ctx.model`). */
export function registerFormatter(fn: Formatter): IDisposable {
  formatters.push(fn);
  return track({ dispose: () => void formatters.splice(formatters.indexOf(fn), 1) });
}

/** Fired after every successful save with the exact bytes written (Local History, format-on-save follow-ups). */
export const saveEvents = { afterSave: new Emitter<{ path: string; bytes: Uint8Array; auto?: boolean }>() };

export interface SaveOptions {
  encoding?: EncodingId;
  bom?: boolean;
  /** Skip format / trim / final newline (used by "Save with encoding"). */
  raw?: boolean;
  /** Autosave: no formatting, caret lines are not trimmed, never asks, and never writes over a file that changed or disappeared on disk. */
  auto?: boolean;
  /** The caller already decided that the buffer replaces whatever is on disk (merge result). */
  overwrite?: boolean;
}

/**
 * Trailing-whitespace and final-newline edits are applied as a normal (undoable) edit BEFORE encoding.
 * `keepCaretLines`: an autosave fires while the user is in the middle of typing, so lines with a caret stay as they are.
 */
async function applyWhitespaceEdits(path: string, keepCaretLines: boolean): Promise<void> {
  const doc = getDoc(path);
  if (!doc) return;
  const monaco = await loadMonaco();
  const s = getEditorSettings();
  const trim = doc.props.trim_trailing_whitespace ?? s.trimWhitespace;
  const finalNl = doc.props.insert_final_newline ?? s.finalNewline;
  const model = doc.model;
  const caretLines = new Set<number>(
    keepCaretLines ? monaco.editor.getEditors().filter((e) => e.getModel() === model).flatMap((e) => (e.getSelections() ?? []).map((s) => s.positionLineNumber)) : [],
  );
  const ops: editor.IIdentifiedSingleEditOperation[] = [];
  if (trim) {
    // Without an explicit limit Monaco returns only the first 999 matches.
    const found = model.findMatches('[ \\t]+$', false, true, false, null, false, Number.MAX_SAFE_INTEGER);
    const isCs = model.getLanguageId() === 'csharp' || /\.csx?$/i.test(doc.path);
    const inString = isCs && found.length ? linesEndingInString(model.getValue()) : undefined;
    for (const m of found) {
      const line = m.range.startLineNumber;
      if (!caretLines.has(line) && !inString?.has(line)) ops.push({ range: m.range, text: '' });
    }
  }
  if (finalNl && !caretLines.has(model.getLineCount())) {
    const last = model.getLineCount();
    const col = model.getLineMaxColumn(last);
    if (col > 1) ops.push({ range: new monaco.Range(last, col, last, col), text: model.getEOL() });
  }
  if (ops.length) {
    model.pushStackElement();
    model.pushEditOperations([], ops, () => null);
    model.pushStackElement();
  }
}

/** `true` = overwrite the file. "Reload" and "Compare" are handled here and, like "Cancel", end the save. */
async function resolveConflict(path: string): Promise<boolean> {
  const { askSaveConflict } = await import('../ui/saveDialogs');
  const choice = await askSaveConflict(path);
  if (choice === 'reload') await reloadDoc(path);
  else if (choice === 'compare') (await import('./EditorService')).EditorService.compareWithDisk(path);
  return choice === 'overwrite';
}

/** Autosave runs again and again: say once per document why it is not saving. */
const lossyWarned = new WeakSet<Doc>();
function warnLossyAutosave(doc: Doc, count: number, encoding: EncodingId): void {
  if (lossyWarned.has(doc)) return;
  lossyWarned.add(doc);
  notify({ kind: 'warning', title: 'Autosave paused', message: `${doc.path}: ${count} character(s) cannot be represented in ${encodingLabel(encoding, false)}. Save the file yourself to choose what to do.` });
}

/** Saves of one document run one after another, so an older snapshot can never land on disk after a newer one. */
const queues = new Map<string, Promise<unknown>>();

export function saveDoc(path: string, opts: SaveOptions = {}): Promise<boolean> {
  const key = docKey(path);
  const run = (queues.get(key) ?? Promise.resolve()).then(() => saveNow(path, opts));
  const settled: Promise<void> = run.catch(() => undefined).then(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  queues.set(key, settled);
  return run;
}

async function saveNow(path: string, opts: SaveOptions): Promise<boolean> {
  const doc = getDoc(path);
  const st = getDocState(path);
  if (!doc || !st) return false;
  if (opts.auto && (st.external !== 'none' || !st.dirty)) return false;
  if (st.readOnly) {
    notify({ kind: 'warning', title: 'Cannot save', message: `${path} is read-only.`, timeoutMs: 3000 });
    return false;
  }
  try {
    const monaco = await loadMonaco();
    const platform = await platformReady;
    if (!opts.raw) {
      // Every formatter checks its own setting (`format.onSave`, `xaml.format.onSave`), so there is no common switch here.
      if (!opts.auto) {
        for (const f of formatters) {
          try {
            await f({ path, model: doc.model });
          } catch (err) {
            log.warn('formatter failed', err);
          }
        }
      }
      await applyWhitespaceEdits(path, !!opts.auto);
    }
    let encoding = opts.encoding ?? st.encoding;
    let bom = opts.bom ?? st.bom;
    // Taken together with the text: whatever is typed while the file is being written is NOT on disk.
    const version = doc.model.getAlternativeVersionId();
    const text = doc.model.getValue(monaco.editor.EndOfLinePreference.TextDefined);
    let encoded = encodeText(text, encoding, bom);
    if (encoded.lossy > 0) {
      if (opts.auto) {
        warnLossyAutosave(doc, encoded.lossy, encoding);
        return false;
      }
      const { askLossySave } = await import('../ui/saveDialogs');
      const choice = await askLossySave(path, encoded.lossy, encodingLabel(encoding, false));
      if (choice === 'cancel') return false;
      if (choice === 'utf-8') {
        encoding = 'utf-8';
        bom = false;
        encoded = encodeText(text, encoding, bom);
      }
    }
    const { bytes, substituted } = encoded;
    if (substituted) {
      notify({ kind: 'info', title: 'Persian letters substituted', message: `${substituted} character(s) (ی/ک) were saved as their Arabic forms (ي/ك) because ${encoding} has no Persian variants.` });
    }
    // Last thing before the write: did someone else (git, another tool) touch the file? The watcher may not have told us yet.
    const disk = await platform.fs.stat(path);
    const external = getDocState(path)?.external;
    const changed = !!disk && (external === 'changed' || Math.abs(disk.mtimeMs - doc.mtimeMs) >= 1);
    if (opts.auto) {
      const gone = !disk && doc.mtimeMs !== KEPT_DELETED;
      if (changed || gone || external !== 'none') {
        if (changed || gone) patchDoc(doc.key, { external: changed ? 'changed' : 'deleted' });
        return false;
      }
    } else if (changed && !opts.overwrite) {
      patchDoc(doc.key, { external: 'changed' });
      if (!(await resolveConflict(path))) return false;
    }
    await platform.fs.writeBytes(path, bytes, { atomic: true });
    lossyWarned.delete(doc);
    const after = await platform.fs.stat(path);
    // The tab may have been closed and the model disposed in the meantime.
    if (getDoc(path) === doc) {
      doc.mtimeMs = after?.mtimeMs ?? Date.now();
      doc.savedVersion = version;
      patchDoc(doc.key, { dirty: doc.model.getAlternativeVersionId() !== version, encoding, bom, external: 'none', sizeBytes: bytes.length });
      docEvents.dirtyChanged.fire(doc);
    }
    saveEvents.afterSave.fire({ path, bytes, auto: opts.auto });
    return true;
  } catch (err) {
    log.error('save failed', err);
    notify({ kind: 'error', title: 'Save failed', message: err instanceof Error ? err.message : String(err) });
    return false;
  }
}

export async function saveAll(opts: Pick<SaveOptions, 'auto'> = {}): Promise<number> {
  const dirty = Object.values(useDocs.getState().docs).filter((d) => d.dirty && !d.readOnly && !(opts.auto && d.external !== 'none'));
  let saved = 0;
  for (const d of dirty) if (await saveDoc(d.path, opts)) saved++;
  return saved;
}

/** Autosave: "on window blur" (default) or "after N seconds idle". Timers only exist while edits are pending. */
export function installAutosave(): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const onBlur = (): void => {
    if (getEditorSettings().autosave === 'onBlur') void saveAll({ auto: true });
  };
  const onVisibility = (): void => {
    if (document.visibilityState === 'hidden') onBlur();
  };
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVisibility);
  const off = docEvents.contentChanged.event((doc) => {
    const s = getEditorSettings();
    if (s.autosave !== 'afterDelay') return;
    const prev = timers.get(doc.key);
    if (prev) clearTimeout(prev);
    timers.set(
      doc.key,
      setTimeout(() => {
        timers.delete(doc.key);
        void saveDoc(doc.path, { auto: true });
      }, s.autosaveDelay * 1000),
    );
  });
  return () => {
    window.removeEventListener('blur', onBlur);
    document.removeEventListener('visibilitychange', onVisibility);
    off();
    timers.forEach(clearTimeout);
  };
}

export function dirtyPaths(): string[] {
  return listDocs().filter((d) => getDocState(d.path)?.dirty).map((d) => d.path);
}
