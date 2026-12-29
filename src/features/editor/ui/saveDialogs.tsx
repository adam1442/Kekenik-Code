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
