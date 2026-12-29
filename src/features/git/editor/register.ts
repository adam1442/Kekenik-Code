import { EditorService } from '@/features/editor/service/EditorService';
import { attachBlame } from './blame';
import { attachConflicts } from './conflicts';
import { attachGutter } from './gutter';
import { getDoc } from '@/features/editor/service/documents';
import { saveEvents } from '@/features/editor/service/saveService';
import { isUnder } from '@/platform/path';
import { notify } from '@/state/notifications.store';
import { currentRoot, useGit } from '../controller';
import { runOp } from '../ops';
import { relPath } from '../utils';
import { findConflicts } from './conflictScan';

/** Gutter markers, blame column / inline blame and conflict widgets for every Monaco editor instance. */
export function registerEditorIntegration(): void {
  // Saving a conflicted file without markers left is the natural "done": offer to stage it instead of a trip to the Commit window.
  saveEvents.afterSave.event(({ path }) => {
    const root = currentRoot();
    if (!root || !isUnder(root, path)) return;
    const rel = relPath(root, path);
    if (!useGit.getState().status?.changes.some((c) => c.path === rel && c.kind === 'conflicted')) return;
    const model = getDoc(path)?.model;
    if (!model || findConflicts(model.getLinesContent()).length > 0) return;
    notify({
      kind: 'info', title: 'Conflicts resolved', message: `${rel} has no conflict markers left.`, timeoutMs: 10000,
      actions: [{ label: 'Mark Resolved', run: () => void runOp({ t: 'stage', paths: [rel] }, { label: 'Mark resolved', success: rel }) }],
    });
  });
  EditorService.registerEditorContribution((ed, monaco) => {
    const parts = [attachGutter(ed, monaco), attachBlame(ed, monaco), attachConflicts(ed, monaco)];
    return { dispose: () => parts.forEach((p) => p.dispose()) };
  });
}
