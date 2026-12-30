import { historyHooks } from '@/features/history/hooks';
import { platformReady } from '@/app/services';
import { createLogger } from '@/core/log';
import { decodeBytes, encodeText } from '@/features/editor/io/encoding';
import { loadMonaco } from '@/features/editor/monaco/loader';
import { disposeDoc, getDoc, getDocState, reloadDoc } from '@/features/editor/service/documents';
import { EditorService } from '@/features/editor/service/EditorService';
import { findTabGroups, isPathOpen } from '@/features/editor/service/groupsStore';
import { saveDoc } from '@/features/editor/service/saveService';
import { fromFileUri, normalize, toFileUri } from '@/platform/path';
import { notify } from '@/state/notifications.store';
import type { Range, TextEdit, WorkspaceEdit } from './types';

const log = createLogger('lsp.edit');

export interface ApplyOptions {
  label?: string;
  /** Show the "Changed N files — Undo" toast (default true when more than one file or a resource op changed). */
  toast?: boolean;
  verb?: string;
}
/** One entry per applied WorkspaceEdit, newest last (`lsp.undoLastWorkspaceEdit`, D40). */
interface EditHistoryEntry { label: string; files: number; edits: number; undoDetailed(): Promise<{ skipped: number; already: boolean }> }
const history: EditHistoryEntry[] = [];
const HISTORY_LIMIT = 10;

/** Reverts the most recent not-yet-undone WorkspaceEdit across files. `skipped` counts steps that could not be reverted (e.g. the tab was edited afterwards). */
export async function undoLastWorkspaceEdit(): Promise<{ label: string; files: number; skipped: number } | null> {
  for (let h = history.pop(); h; h = history.pop()) {
    const r = await h.undoDetailed();
    if (!r.already) return { label: h.label, files: h.files, skipped: r.skipped };
  }
  return null;
}
export const workspaceEditHistorySize = (): number => history.length;

export interface ApplyResult {
  applied: boolean;
  files: number;
  edits: number;
  failureReason?: string;
  undo?: () => Promise<void>;
}

type Op =
  | { kind: 'edit'; uri: string; version?: number | null; edits: TextEdit[] }
  | { kind: 'create'; uri: string; overwrite?: boolean; ignoreIfExists?: boolean }
  | { kind: 'rename'; oldUri: string; newUri: string; overwrite?: boolean; ignoreIfExists?: boolean }
  | { kind: 'delete'; uri: string; recursive?: boolean; ignoreIfNotExists?: boolean };

type ResourceChange = { kind: 'create' | 'rename' | 'delete'; uri?: string; oldUri?: string; newUri?: string; options?: Record<string, boolean | undefined> };

function toOps(edit: WorkspaceEdit): Op[] {
  const ops: Op[] = [];
  if (edit.documentChanges?.length) {
    for (const ch of edit.documentChanges as (ResourceChange | { textDocument: { uri: string; version?: number | null }; edits: TextEdit[] })[]) {
      if ('textDocument' in ch) ops.push({ kind: 'edit', uri: ch.textDocument.uri, version: ch.textDocument.version, edits: ch.edits });
      else if (ch.kind === 'create') ops.push({ kind: 'create', uri: ch.uri ?? '', ...ch.options });
      else if (ch.kind === 'rename') ops.push({ kind: 'rename', oldUri: ch.oldUri ?? '', newUri: ch.newUri ?? '', ...ch.options });
      else ops.push({ kind: 'delete', uri: ch.uri ?? '', ...ch.options });
    }
  } else if (edit.changes) for (const [uri, edits] of Object.entries(edit.changes)) ops.push({ kind: 'edit', uri, edits });
  return ops;
}

// ---------- pure text helpers (also used by the self-tests) ----------
function lineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 13 && text.charCodeAt(i + 1) === 10) i++;
    if (c === 13 || c === 10) starts.push(i + 1);
  }
  return starts;
}
function offsetAt(text: string, starts: number[], line: number, ch: number): number {
  if (line >= starts.length) return text.length;
  const lineStart = starts[line];
  const lineEnd = line + 1 < starts.length ? starts[line + 1] : text.length + 1;
  return Math.min(lineStart + ch, Math.max(lineStart, lineEnd - 1), text.length);
}
const cmp = (a: Range, b: Range): number => a.start.line - b.start.line || a.start.character - b.start.character;

/** Applies LSP edits to a string (sorted, overlap-validated, newlines normalised to the file's EOL). */
export function applyTextEdits(text: string, edits: TextEdit[]): string {
  const starts = lineStarts(text);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const items = edits
    .map((e, i) => ({ i, s: offsetAt(text, starts, e.range.start.line, e.range.start.character), e: offsetAt(text, starts, e.range.end.line, e.range.end.character), t: e.newText.replace(/\r\n|\r|\n/g, eol) }))
    .sort((a, b) => a.s - b.s || a.e - b.e || a.i - b.i);
  for (let k = 1; k < items.length; k++) if (items[k].s < items[k - 1].e) throw new Error('Overlapping text edits');
  let out = '';
  let pos = 0;
  for (const it of items) {
    out += text.slice(pos, it.s) + it.t;
    pos = it.e;
  }
  return out + text.slice(pos);
}

function validateOverlap(edits: TextEdit[]): void {
  const sorted = [...edits].sort((a, b) => cmp(a.range, b.range));
  for (let i = 1; i < sorted.length; i++) {
    const p = sorted[i - 1].range.end;
    const s = sorted[i].range.start;
    if (s.line < p.line || (s.line === p.line && s.character < p.character)) throw new Error('Overlapping text edits');
  }
}

/** Applies a WorkspaceEdit: open tabs through one undo stop per model, closed files through the FS (encoding/BOM/EOL kept). */
export async function applyWorkspaceEdit(edit: WorkspaceEdit, opts: ApplyOptions = {}): Promise<ApplyResult> {
  const ops = toOps(edit);
  await historyHooks.beforeOperation(opts.label ?? opts.verb ?? 'Workspace edit', ops.filter((o) => o.kind === 'edit').map((o) => normalize(fromFileUri((o as { uri: string }).uri))));
  const monaco = await loadMonaco();
  const fs = (await platformReady).fs;
  const undos: (() => Promise<boolean | void>)[] = [];
  const touched = new Set<string>();
  let editCount = 0;
  let resourceOps = 0;

  try {
    // Pre-validate everything that can be validated without side effects.
    for (const op of ops) {
      if (op.kind !== 'edit') continue;
      validateOverlap(op.edits);
      const path = fromFileUri(op.uri);
      const model = monaco.editor.getModel(monaco.Uri.parse(toFileUri(path)));
      if (op.version != null && model && isPathOpen(path) && model.getVersionId() !== op.version) throw new Error(`Document ${path} changed since the edit was computed`);
    }
    for (const op of ops) {
      if (op.kind === 'edit') {
        const path = normalize(fromFileUri(op.uri));
        editCount += op.edits.length;
        touched.add(path);
        const model = monaco.editor.getModel(monaco.Uri.parse(toFileUri(path)));
        if (model && isPathOpen(path)) {
          const before = model.getAlternativeVersionId();
          model.pushStackElement();
          model.pushEditOperations([], op.edits.map((e) => ({ range: new monaco.Range(e.range.start.line + 1, e.range.start.character + 1, e.range.end.line + 1, e.range.end.character + 1), text: e.newText })), () => null);
          model.pushStackElement();
          const after = model.getAlternativeVersionId();
          undos.push(async () => {
            if (model.isDisposed() || model.getAlternativeVersionId() !== after || after === before) return false; // edited since → leave it alone
            await model.undo();
            return true;
          });
        } else {
          const original = await fs.readBytes(path);
          const dec = decodeBytes(original);
          const next = applyTextEdits(dec.text, op.edits);
          await fs.writeBytes(path, encodeText(next, dec.encoding, dec.bom).bytes, { atomic: true });
          if (getDoc(path)) await reloadDoc(path);
          undos.push(async () => {
            await fs.writeBytes(path, original, { atomic: true });
            if (getDoc(path)) await reloadDoc(path);
          });
        }
      } else if (op.kind === 'create') {
        const path = normalize(fromFileUri(op.uri));
        resourceOps++;
        touched.add(path);
        const st = await fs.stat(path);
        // LSP: an existing file is only replaced with `overwrite`; `ignoreIfExists` skips; otherwise the operation fails.
        if (st && !op.overwrite) {
          if (op.ignoreIfExists) continue;
          throw new Error(`Cannot create: ${path} already exists`);
        }
        if (st) {
          if (st.kind !== 'file') throw new Error(`Cannot overwrite ${path}: it is not a file`);
          const old = await fs.readBytes(path);
          await fs.writeBytes(path, new Uint8Array(), { atomic: true });
          undos.push(async () => {
            if ((await fs.stat(path))?.size) return false; // written to afterwards → leave it alone
            await fs.writeBytes(path, old, { atomic: true });
          });
        } else {
          await fs.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', true);
          await fs.writeBytes(path, new Uint8Array());
          undos.push(() => fs.remove(path));
        }
      } else if (op.kind === 'rename') {
        const from = normalize(fromFileUri(op.oldUri));
        const to = normalize(fromFileUri(op.newUri));
        resourceOps++;
        touched.add(to);
        let replaced: Snapshot | null = null;
        if (await fs.stat(to)) {
          if (op.ignoreIfExists && !op.overwrite) continue;
          if (!op.overwrite) throw new Error(`Cannot rename: ${to} already exists`);
          replaced = await snapshotTree(fs, to, { files: 0, bytes: 0 }); // what the rename overwrites, for Undo
        }
        await renamePath(fs, from, to);
        undos.push(async () => {
          await renamePath(fs, to, from);
          if (replaced) await restoreTree(fs, to, replaced);
        });
      } else {
        const path = normalize(fromFileUri(op.uri));
        resourceOps++;
        touched.add(path);
        const st = await fs.stat(path);
        if (!st) {
          if (op.ignoreIfNotExists) continue;
          throw new Error(`Cannot delete missing ${path}`);
        }
        const snap = st.kind === 'symlink' ? null : await snapshotTree(fs, path, { files: 0, bytes: 0 });
        await fs.remove(path, { recursive: op.recursive });
        if (snap) undos.push(async () => {
          if (await fs.stat(path)) return false; // something new lives there now → leave it alone
          await restoreTree(fs, path, snap);
        });
      }
    }
  } catch (err) {
    log.warn('applyWorkspaceEdit failed', err);
    const reason = err instanceof Error ? err.message : String(err);
    // Roll back what already happened (best effort).
    for (const u of undos.reverse()) await u().catch(() => undefined);
    notify({ kind: 'error', title: opts.label ?? 'Edit failed', message: reason, timeoutMs: 7000 });
    return { applied: false, files: 0, edits: 0, failureReason: reason };
  }

  let undone = false;
  const undoDetailed = async (): Promise<{ skipped: number; already: boolean }> => {
    if (undone) return { skipped: 0, already: true };
    undone = true;
    let skipped = 0;
    for (const u of [...undos].reverse()) {
      try {
        if ((await u()) === false) skipped++;
      } catch (e) {
        skipped++;
        log.warn('undo step failed', e);
      }
    }
    return { skipped, already: false };
  };
  const undo = async (): Promise<void> => void (await undoDetailed());
  if (touched.size > 0) {
    history.push({ label: opts.label ?? opts.verb ?? 'Workspace edit', files: touched.size, edits: editCount, undoDetailed });
    if (history.length > HISTORY_LIMIT) history.shift();
  }
  const result: ApplyResult = { applied: true, files: touched.size, edits: editCount, undo };
  if (opts.toast ?? (touched.size > 1 || resourceOps > 0)) {
    notify({
      kind: 'success',
      title: `${opts.verb ?? opts.label ?? 'Changed'} in ${touched.size} file${touched.size === 1 ? '' : 's'}`,
      message: `${editCount} edit${editCount === 1 ? '' : 's'}${resourceOps ? `, ${resourceOps} file operation${resourceOps === 1 ? '' : 's'}` : ''}`,
      timeoutMs: 10_000,
      actions: [{ label: 'Undo', run: () => void undoDetailed().then((r) => notify(r.skipped ? { kind: 'warning', title: 'Partly undone', message: `${r.skipped} file${r.skipped === 1 ? ' was' : 's were'} edited afterwards and left as is. Use Ctrl+Z in those editors.`, timeoutMs: 7000 } : { kind: 'info', title: 'Undone', timeoutMs: 2500 })) }],
    });
  }
  return result;
}

// ---------- snapshots of what a resource operation destroys (Undo) ----------
type Snapshot = { kind: 'file'; bytes: Uint8Array } | { kind: 'dir'; children: { name: string; snap: Snapshot }[] };
type Fs = Awaited<typeof platformReady>['fs'];
/** Upper bounds for keeping a deleted/overwritten folder in memory; beyond them the operation is refused instead of losing data without Undo. */
export const SNAPSHOT_MAX_FILES = 20_000;
export const SNAPSHOT_MAX_BYTES = 64 * 1024 * 1024;

async function snapshotTree(fs: Fs, path: string, budget: { files: number; bytes: number }): Promise<Snapshot> {
  const st = await fs.stat(path);
  if (st?.kind !== 'dir') {
    if (st && (budget.bytes += st.size) > SNAPSHOT_MAX_BYTES) throw new Error(`Cannot keep ${path} for Undo: more than ${SNAPSHOT_MAX_BYTES / 1024 / 1024} MB`);
    if (++budget.files > SNAPSHOT_MAX_FILES) throw new Error(`Cannot keep ${path} for Undo: more than ${SNAPSHOT_MAX_FILES} files`);
    return { kind: 'file', bytes: await fs.readBytes(path) };
  }
  const children: { name: string; snap: Snapshot }[] = [];
  for (const e of await fs.readDir(path)) {
    if (e.kind === 'symlink') continue; // links are not followed or restored
    children.push({ name: e.name, snap: await snapshotTree(fs, `${path}/${e.name}`, budget) });
  }
  return { kind: 'dir', children };
}

async function restoreTree(fs: Fs, path: string, snap: Snapshot): Promise<void> {
  if (snap.kind === 'file') {
    await fs.mkdir(path.slice(0, path.lastIndexOf('/')) || '/', true);
    await fs.writeBytes(path, snap.bytes, { atomic: true });
    return;
  }
  await fs.mkdir(path, true);
  for (const c of snap.children) await restoreTree(fs, `${path}/${c.name}`, c.snap);
}

/** Renames a file on disk; if it is open in the editor the tab follows (saved first so no edits are lost). */
async function renamePath(fs: Fs, from: string, to: string): Promise<void> {
  const groups = findTabGroups(from);
  // A failed or cancelled save (or typing during it) stops the rename: the buffer must not be closed or disposed below.
  if (getDoc(from) && getDocState(from)?.dirty && (!(await saveDoc(from)) || getDocState(from)?.dirty)) {
    throw new Error(`Cannot rename: ${from} has unsaved changes that were not saved`);
  }
  await fs.mkdir(to.slice(0, to.lastIndexOf('/')) || '/', true);
  await fs.rename(from, to);
  if (groups.length) {
    for (const g of groups) await EditorService.closeTab(from, g);
    await EditorService.openFile(to, { groupId: groups[0] });
  } else if (getDoc(from)) disposeDoc(from);
}
