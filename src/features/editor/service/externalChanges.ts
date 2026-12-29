import { platformReady } from '@/app/services';
import { getSetting } from '@/features/settings/api';
import { createLogger } from '@/core/log';
import { Emitter } from '@/core/events';
import { basename, dirname, isUnder, normalizeKey } from '@/platform/path';
import type { FsChange, Unsubscribe } from '@/platform/types';
import { useWorkspace } from '@/state/workspace.store';
import { docEvents, KEPT_DELETED, getDoc, getDocState, invalidateEditorConfig, listDocs, patchDoc, refreshEditorConfig, reloadDoc, type Doc } from './documents';

const log = createLogger('editor.external');

/** Every watcher change (before the open-document filter) — Local History records external edits / deletions from it. */
export const externalEvents = new Emitter<FsChange>();

const watched = new Map<string, { root: string; off: Unsubscribe }>();

/** Compares an open document with the disk: gone → “deleted”, different → reload (clean) or flag (dirty / prompt). */
async function refresh(doc: Doc): Promise<void> {
  try {
    const st = await (await platformReady).fs.stat(doc.path);
    if (getDoc(doc.path) !== doc) return; // closed or renamed in the meantime
    if (!st) {
      if (doc.mtimeMs !== KEPT_DELETED) patchDoc(doc.key, { external: 'deleted' }); // “Keep” already answered this
      return;
    }
    const state = getDocState(doc.path);
    if (Math.abs(st.mtimeMs - doc.mtimeMs) < 1) {
      if (state?.external !== 'deleted') return; // our own write
      // The very same file is back (renamed away and back): nothing to warn about.
      if (state.dirty && st.size === state.sizeBytes) return patchDoc(doc.key, { external: 'none' });
    }
    if (state?.dirty || getSetting<string>('system.fileReload') === 'prompt') patchDoc(doc.key, { external: 'changed' });
    else await reloadDoc(doc.path);
  } catch (err) {
    log.warn(`cannot re-check ${doc.path}`, err);
  }
}

async function handle(batch: FsChange[]): Promise<void> {
  let editorConfigChanged = false;
  for (const ch of batch) {
    externalEvents.fire(ch);
    if (ch.rescan) {
      // The watcher overflowed (big branch switch): re-check every open file below its root, and any .editorconfig.
      invalidateEditorConfig();
      editorConfigChanged = true;
      for (const d of listDocs()) if (isUnder(ch.path, d.path, true)) await refresh(d);
      continue;
    }
    if (basename(ch.path).toLowerCase() === '.editorconfig') {
      invalidateEditorConfig(ch.path);
      editorConfigChanged = true;
      continue;
    }
    // Both ends of a rename are looked up on disk: the old name may exist again (backup-then-replace), and the new name
    // may be an open file that another tool saved by renaming a temporary file over it.
    const from = ch.type === 'renamed' && ch.oldPath ? getDoc(ch.oldPath) : undefined;
    if (from) await refresh(from);
    const doc = getDoc(ch.path);
    if (!doc || doc === from) continue;
    if (ch.type === 'deleted') patchDoc(doc.key, { external: 'deleted' });
    else await refresh(doc);
  }
  if (editorConfigChanged) void refreshEditorConfig();
}

/** Makes sure a watcher covers `path` (workspace root when inside it, otherwise the file's directory). */
export async function ensureWatching(path: string): Promise<void> {
  for (const w of watched.values()) if (isUnder(w.root, path)) return;
  const wsRoot = useWorkspace.getState().root;
  const root = wsRoot && isUnder(wsRoot, path) ? wsRoot : dirname(path);
  const key = normalizeKey(root);
  if (watched.has(key)) return;
  const platform = await platformReady;
  const off = await platform.fs.watch(root, (batch) => void handle(batch), { ignore: ['**/.git/**', '**/node_modules/**', '**/bin/**', '**/obj/**'] });
  watched.set(key, { root, off });
}

/** Drops file watchers that no longer serve anything (the closed workspace's folder, files that were closed): they cost memory and CPU. */
function pruneWatchers(): void {
  const root = useWorkspace.getState().root;
  const docs = listDocs();
  for (const [key, w] of watched) {
    if (root && (isUnder(w.root, root, true) || isUnder(root, w.root, true))) continue;
    if (docs.some((d) => isUnder(w.root, d.path, true))) continue;
    w.off();
    watched.delete(key);
  }
}

export function startExternalWatch(): () => void {
  const sub = docEvents.opened.event((doc) => void ensureWatching(doc.path));
  const unsubWs = useWorkspace.subscribe((s, prev) => {
    if (s.root === prev.root) return;
    pruneWatchers();
    if (s.root) void ensureWatching(`${s.root}/.`);
  });
  return () => {
    sub();
    unsubWs();
    watched.forEach((w) => w.off());
    watched.clear();
  };
}
