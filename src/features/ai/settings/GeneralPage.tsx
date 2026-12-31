/** Settings ▸ AI ▸ General: the form is generated from `general.ts`; this adds the data actions. */
import { useState } from 'react';
import { openSettings } from '@/features/settings/dialogStore';
import { Button } from '@/ui/Button';
import { deleteAllAiData } from '../chat/services';
import './ai-settings.css';

export default function GeneralPage() {
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  const remove = async (): Promise<void> => {
    setConfirm(false);
    setBusy(true);
    setNote('');
    try {
      await deleteAllAiData();
      setNote('All AI data was deleted.');
    } catch (e) {
      setNote(`Not everything could be deleted: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="ai-set">
      <div className="ai-row">
        <Button size="sm" onClick={() => openSettings('AI ▸ Providers')}>Providers and keys</Button>
        <Button size="sm" onClick={() => openSettings('AI ▸ Usage')}>Usage</Button>
        <Button size="sm" onClick={() => openSettings('AI ▸ Network')}>Network</Button>
        {!confirm && <Button size="sm" disabled={busy} onClick={() => setConfirm(true)}>Delete all AI data…</Button>}
      </div>
      {confirm && (
        <div className="ai-card" role="alertdialog" aria-label="Delete all AI data">
          <div>This deletes API keys, proxy servers, all chats of every project, the usage history, and the provider and network settings. Downloaded models and tools stay. It cannot be undone.</div>
          <div className="ai-row">
            <Button size="sm" onClick={() => void remove()}>Delete everything</Button>
            <Button size="sm" onClick={() => setConfirm(false)}>Cancel</Button>
          </div>
        </div>
      )}
      {note && <div role="status">{note}</div>}
    </div>
  );
}
