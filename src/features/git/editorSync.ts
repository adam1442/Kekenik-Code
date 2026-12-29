import { listDocs, getDocState } from '@/features/editor/service/documents';
import { saveDoc } from '@/features/editor/service/saveService';
import { isUnder } from '@/platform/path';
import type { GitOp } from './types';

/** Operations that read or overwrite working-tree files: git must see what the editor shows. */
const NEEDS_SAVE: ReadonlySet<GitOp['t']> = new Set<GitOp['t']>([
  'stage', 'commit', 'discard', 'checkout', 'merge', 'mergeAbort', 'rebase', 'rebaseContinue', 'rebaseAbort', 'cherryPick',
  'cherryPickAbort', 'revert', 'revertAbort', 'reset', 'pull', 'stashPush', 'stashApply', 'stashPop', 'resolve', 'applyPatch',
]);
export const needsSave = (op: GitOp['t']): boolean => NEEDS_SAVE.has(op);

/** Saves unsaved editor buffers of the repository. Files that also changed on disk are left for the user to decide. */
export async function saveDirtyDocs(root: string): Promise<void> {
  for (const doc of listDocs()) {
    const st = getDocState(doc.path);
    if (!st?.dirty || st.readOnly || st.external !== 'none' || !isUnder(root, doc.path)) continue;
    if (!(await saveDoc(doc.path))) throw new Error(`Could not save ${doc.path}; the Git operation was not run.`);
  }
}
