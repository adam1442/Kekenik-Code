/**
 * Window / app close handling (desktop `onCloseRequested` in platform/tauri/shell.ts, browser `beforeunload` in app/startup.ts).
 *
 *   requestExit()  → true when the window may close.
 *     • no dirty tabs ........................ close, journal cleared, lock removed
 *     • files.hotExit = remember ............. flush the journal, keep it, remove the lock, close WITHOUT asking
 *       – a buffer could not be journaled .... Save / Don’t Save / Cancel for those files, the others are remembered
 *     • otherwise + system.confirmExit ....... Save / Don’t Save / Cancel (same dialog as closing a tab)
 *     • otherwise, confirmation disabled ..... close and discard (the user turned the prompt off)
 *   Tab close / Close All / Close Others are handled by EditorService.closeTab(s) (same dialog).
 */
import { docKey, getDocState } from '@/features/editor/service/documents';
import { confirmClose } from '@/features/editor/service/uiState';
import { dirtyPaths, saveDoc } from '@/features/editor/service/saveService';
import { getSetting } from '@/features/settings/api';
import { notify } from '@/state/notifications.store';
import { clearJournal, flushJournal, remove } from './journal';
import { releaseLock } from './recoveryService';
import { hotExitMode } from './settings';

export async function markCleanExit(clear: boolean): Promise<void> {
  if (clear) await clearJournal();
  await releaseLock();
  // tells the crash guard of the project index that this is a normal exit (literal: recovery must not import that feature)
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('kekenik:clean-exit'));
}

/** Save / Don’t Save / Cancel for `paths`; `false` = keep the window open. `stillDirty` is checked after a save. */
async function saveOrDiscard(paths: string[], stillDirty: () => boolean): Promise<boolean> {
  const choice = await confirmClose(paths);
  if (choice === 'cancel') return false;
  if (choice === 'save') {
    for (const p of paths) if (!(await saveDoc(p))) return false;
    if (stillDirty()) return false; // typed while saving: keep the window (and the journal)
  }
  return true;
}

export async function requestExit(): Promise<boolean> {
  const dirty = dirtyPaths();
  if (dirty.length === 0) {
    await markCleanExit(true);
    return true;
  }
  if (hotExitMode() === 'remember') {
    const lost = await flushJournal();
    if (lost.length > 0) {
      notify({ kind: 'warning', title: 'Hot exit cannot keep every file', message: `${lost.length} file(s) with unsaved changes do not fit in the recovery journal (or it could not be written). Save them, or they will be lost.` });
      if (!(await saveOrDiscard(lost, () => lost.some((p) => !!getDocState(p)?.dirty)))) return false;
      for (const p of lost) await remove(docKey(p)); // an older, shorter version must not come back at the next start
    }
    await markCleanExit(false);
    return true;
  }
  if (getSetting<boolean>('system.confirmExit')) {
    if (!(await saveOrDiscard(dirty, () => dirtyPaths().length > 0))) return false;
  }
  await markCleanExit(true);
  return true;
}

/** Browser: only decides whether the native “Leave site?” prompt is needed (no async work is possible there). */
export const needsUnloadPrompt = (): boolean => dirtyPaths().length > 0 && hotExitMode() !== 'remember' && getSetting<boolean>('system.confirmExit');
