import { useBookmarks } from '@/features/bookmarks/store';
import { historyHooks } from '@/features/history/hooks';
/** File-system operations used by the Explorer (rename / move / copy with "Copy of …" / merge / delete) + open-tab retargeting. */
import { platformReady } from '@/app/services';
import { disposeDoc, getDocState, listDocs } from '@/features/editor/service/documents';
import { EditorService } from '@/features/editor/service/EditorService';
import { allOpenPaths, isPathOpen, useGroups } from '@/features/editor/service/groupsStore';
import { basename, dirname, extname, isUnder, join, normalizeKey } from '@/platform/path';
import { confirmDialog } from '../project/dialogs';
import { syncLegacyProjects } from '../project/legacySync';
import { useBreakpoints } from '../debug/breakpoints';

const exists = async (p: string): Promise<boolean> => !!(await (await platformReady).fs.stat(p));

/** `Copy of Foo.cs`, `Copy of Foo (2).cs`, … (extension stays last; folders have none). */
export async function uniqueCopyName(destDir: string, name: string, isDir: boolean): Promise<string> {
  const ext = isDir ? '' : extname(name);
  const base = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; i < 1000; i++) {
    const candidate = `Copy of ${base}${i > 1 ? ` (${i})` : ''}${ext}`;
    if (!(await exists(join(destDir, candidate)))) return candidate;
  }
  throw new Error('Could not find a free name');
}

export function retargetOpenTabs(oldPath: string, newPath: string): void {
  // Tabs, not models: an inactive tab may have been unloaded (`maxLiveModels`). A document can also exist without a tab.
  const paths = new Map<string, string>();
  for (const p of [...listDocs().map((d) => d.path), ...allOpenPaths()]) paths.set(normalizeKey(p), p);
  for (const p of paths.values()) {
    if (isUnder(oldPath, p, true)) EditorService.renameFile(p, newPath + p.slice(oldPath.length));
  }
}

/** A dirty buffer already sitting at the target (its file was deleted outside) would be replaced by the moved one. */
function assertNoUnsavedAt(src: string, target: string): void {
  if (normalizeKey(src) === normalizeKey(target)) return;
  if (listDocs().some((d) => isUnder(target, d.path, true) && getDocState(d.path)?.dirty)) {
    throw new Error(`“${basename(target)}” has unsaved changes in the editor; save or close it first`);
  }
}

export async function copyEntry(src: string, destDir: string): Promise<string> {
  const fs = (await platformReady).fs;
  const st = await fs.stat(src);
  if (!st) throw new Error(`${basename(src)} no longer exists`);
  const isDir = st.kind === 'dir';
  if (isDir && isUnder(src, destDir, true)) throw new Error('Cannot copy a folder into itself');
  let target = join(destDir, basename(src));
  const taken = await exists(target);
  if (!taken) {
    await fs.copy(src, target);
    return target;
  }
  if (!isDir || normalizeKey(target) === normalizeKey(src)) {
    target = join(destDir, await uniqueCopyName(destDir, basename(src), isDir));
    await fs.copy(src, target);
    return target;
  }
  for (const child of await fs.readDir(src)) await copyEntry(child.path, target); // merge folders
  return target;
}

export async function moveEntry(src: string, destDir: string): Promise<string> {
  const fs = (await platformReady).fs;
  const st = await fs.stat(src);
  if (!st) throw new Error(`${basename(src)} no longer exists`);
  const target = join(destDir, basename(src));
  if (normalizeKey(dirname(src)) === normalizeKey(destDir)) return src;
  if (st.kind === 'dir' && isUnder(src, destDir, true)) throw new Error('Cannot move a folder into itself');
  const targetStat = await fs.stat(target);
  if (!targetStat) {
    assertNoUnsavedAt(src, target);
    await fs.rename(src, target);
    retargetOpenTabs(src, target);
    useBreakpoints.getState().renamePath(src, target);
    useBookmarks.getState().renamePath(src, target);
    await syncLegacyProjects(src, target);
    void historyHooks.afterMove(src, target);
    return target;
  }
  if (st.kind !== 'dir' || targetStat.kind !== 'dir') throw new Error(`“${basename(src)}” already exists in the destination`);
  for (const child of await fs.readDir(src)) await moveEntry(child.path, target); // merge
  await fs.remove(src, { recursive: true });
  return target;
}

export async function renameEntry(src: string, newName: string): Promise<string> {
  const fs = (await platformReady).fs;
  const target = join(dirname(src), newName);
  if (normalizeKey(target) !== normalizeKey(src) && (await exists(target))) throw new Error(`“${newName}” already exists`);
  assertNoUnsavedAt(src, target);
  await fs.rename(src, target);
  retargetOpenTabs(src, target);
  useBreakpoints.getState().renamePath(src, target);
    useBookmarks.getState().renamePath(src, target);
  await syncLegacyProjects(src, target);
  void historyHooks.afterMove(src, target);
  return target;
}

/**
 * Deletes after closing every affected tab with ONE unsaved-changes question. Returns false, having deleted nothing,
 * when the user cancels (or a requested save fails).
 */
export async function deleteEntries(paths: string[], toTrash = true): Promise<boolean> {
  const fs = (await platformReady).fs;
  const doomed = (p: string): boolean => paths.some((root) => isUnder(root, p, true));
  // A dirty document without a tab (edited by a tool) gets a background one, so it is part of the question.
  for (const d of listDocs()) {
    if (doomed(d.path) && getDocState(d.path)?.dirty && !isPathOpen(d.path)) await EditorService.openFile(d.path, { activate: false });
  }
  const tabs = Object.values(useGroups.getState().groups).flatMap((g) => g.tabs.filter((t) => doomed(t.path)).map((t) => ({ path: t.path, groupId: g.id })));
  if (!(await EditorService.closeTabs(tabs))) return false;
  await historyHooks.beforeDelete(paths); // after the question: "Save" changes what there is to snapshot
  for (const p of paths) {
    try {
      await fs.remove(p, { recursive: true, toTrash });
    } catch (e) {
      // Only the "cannot recycle" failure may turn into a permanent delete, and only if the user says so.
      if (!toTrash || !String(e instanceof Error ? e.message : e).includes('could not be moved to the Recycle Bin')) throw e;
      const ok = await confirmDialog({ title: 'Delete permanently?', message: `“${basename(p)}” could not be moved to the Recycle Bin. Delete it permanently?`, confirmLabel: 'Delete permanently' });
      if (!ok) continue;
      await fs.remove(p, { recursive: true });
    }
    // Closed clean documents linger for a grace period; their file is gone now.
    for (const d of listDocs()) if (isUnder(p, d.path, true)) disposeDoc(d.path);
    await syncLegacyProjects(p, null);
  }
  return true;
}
