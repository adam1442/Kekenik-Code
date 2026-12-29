/** Questions the save pipeline asks before it would destroy something. Loaded only when one of them is needed. */
import { showDialog } from '@/features/project/dialogs';
import { Dialog } from '@/ui/Dialog';
import { basename } from '@/platform/path';

export type ConflictChoice = 'overwrite' | 'reload' | 'compare' | 'cancel';

export function askSaveConflict(path: string): Promise<ConflictChoice> {
  return showDialog<ConflictChoice>((close) => (
    <Dialog
      open
      title="File changed on disk"
      width={520}
      onClose={() => close('cancel')}
      buttons={[
        { id: 'cancel', label: 'Cancel', onClick: () => close('cancel') },
        { id: 'overwrite', label: 'Overwrite', onClick: () => close('overwrite') },
        { id: 'reload', label: 'Reload', onClick: () => close('reload') },
        { id: 'compare', label: 'Compare', primary: true, onClick: () => close('compare') },
      ]}
    >
      <div className="kk-dialog-text">
        <p><bdi>{basename(path)}</bdi> was changed by another program since you opened or last saved it.</p>
        <p><b>Overwrite</b> replaces the file on disk with your text. <b>Reload</b> replaces your text with the file on disk.</p>
      </div>
    </Dialog>
  )).then((v) => v ?? 'cancel');
}

export type LossyChoice = 'utf-8' | 'lossy' | 'cancel';

export function askLossySave(path: string, count: number, encoding: string): Promise<LossyChoice> {
  return showDialog<LossyChoice>((close) => (
    <Dialog
      open
      title="Characters would be lost"
      width={520}
      onClose={() => close('cancel')}
      buttons={[
        { id: 'cancel', label: 'Cancel', onClick: () => close('cancel') },
        { id: 'lossy', label: 'Save with “?”', onClick: () => close('lossy') },
        { id: 'utf-8', label: 'Save as UTF-8', primary: true, onClick: () => close('utf-8') },
      ]}
    >
      <div className="kk-dialog-text">
        <p>{count} character(s) in <bdi>{basename(path)}</bdi> cannot be represented in {encoding} and would be written as “?”.</p>
      </div>
    </Dialog>
  )).then((v) => v ?? 'cancel');
}
