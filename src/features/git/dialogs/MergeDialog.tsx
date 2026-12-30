import { useEffect, useState } from 'react';
import { decodeBytes, encodeText, type EncodingId } from '@/features/editor/io/encoding';
import { getDoc, getDocState } from '@/features/editor/service/documents';
import { saveDoc } from '@/features/editor/service/saveService';
import { confirmDialog, showDialog } from '@/features/project/dialogs';
import { join } from '@/platform/path';
import { platform } from '@/app/services';
import { notify } from '@/state/notifications.store';
import { Dialog } from '@/ui/Dialog';
import { currentRoot, getService } from '../controller';
import { runOp } from '../ops';
import { GitErrorPane, gitErrorText } from '../ui/GitErrorPane';
import { MiniEditor } from '../ui/MiniEditor';

/** Encoding and BOM of the working file (the conflicted file on disk), which the merge result is written back in. */
interface Format { encoding: EncodingId; bom: boolean }
const UTF8_PLAIN: Format = { encoding: 'utf-8', bom: false };

interface Loaded {
  yours: string;
  theirs: string;
  result: string;
  format: Format;
}

const dec = (b: Uint8Array | null): string => (b ? decodeBytes(b).text : '');

/**
 * An open file is updated through its model and the normal save path: writing only the disk would let a stale dirty
 * buffer be saved over the result by the save that runs before `git add`. Returns false when the save failed.
 */
async function writeResult(abs: string, text: string, format: Format): Promise<boolean> {
  const doc = getDoc(abs);
  if (!doc || getDocState(abs)?.readOnly) {
    let enc = encodeText(text, format.encoding, format.bom);
    if (enc.lossy > 0) {
      // Never turn characters into "?": keep the content and change the encoding instead (BOM kept), and say so.
      enc = encodeText(text, 'utf-8', format.bom);
      notify({ kind: 'warning', title: 'Saved as UTF-8', message: `${abs.slice(abs.lastIndexOf('/') + 1)} contains characters that ${format.encoding} cannot represent, so the merge result was written as UTF-8.`, timeoutMs: 9000 });
    } else if (enc.substituted) {
      notify({ kind: 'info', title: 'Persian letters substituted', message: `${enc.substituted} character(s) (ی/ک) were saved as their Arabic forms (ي/ك) because ${format.encoding} has no Persian variants.` });
    }
    await platform().fs.writeBytes(abs, enc.bytes, { atomic: true });
    return true;
  }
  doc.model.pushStackElement();
  doc.model.pushEditOperations([], [{ range: doc.model.getFullModelRange(), text }], () => null);
  doc.model.pushStackElement();
  return saveDoc(abs, { raw: true, overwrite: true }); // the merge result is meant to replace the conflicted file
}

function MergeBody({ path, close }: { path: string; close(): void }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [result, setResult] = useState('');
  const [ver, setVer] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const root = currentRoot();
    if (!root) return;
    let live = true;
    setError(null);
    const svc = getService();
    void Promise.all([svc.readFile(root, ':2', path), svc.readFile(root, ':3', path), platform().fs.readBytes(join(root, path)).catch(() => null)]).then(([y, t, w]) => {
      if (!live) return;
      const wd = w ? decodeBytes(w) : null;
      const d: Loaded = { yours: dec(y), theirs: dec(t), result: wd?.text ?? '', format: wd ? { encoding: wd.encoding, bom: wd.bom } : UTF8_PLAIN };
      setData(d);
      setResult(d.result);
    }).catch((e) => live && setError(gitErrorText(e)));
    return () => { live = false; };
  }, [path, attempt]);

  const apply = async (): Promise<void> => {
    const root = currentRoot();
    if (!root) return;
    if (!(await writeResult(join(root, path), result, data?.format ?? UTF8_PLAIN))) return;
    await runOp({ t: 'stage', paths: [path] }, { label: 'Mark resolved', success: `${path} resolved` });
    close();
  };
  const take = (t: string): void => {
    setResult(t);
    setVer((v) => v + 1);
  };

  return (
    <Dialog open title={`Merge: ${path}`} width={1100} onClose={close} buttons={[
      { id: 'y', label: 'Take Yours', onClick: () => data && take(data.yours) },
      { id: 't', label: 'Take Theirs', onClick: () => data && take(data.theirs) },
      { id: 'c', label: 'Cancel', onClick: close },
      { id: 'a', label: 'Apply and Mark Resolved', primary: true, disabled: !data || /^(<{7}|>{7}) /m.test(result), onClick: () => void apply() },
    ]}>
      {error !== null ? <GitErrorPane title="Could not load the conflicting versions" message={error} onRetry={() => setAttempt((n) => n + 1)} /> : !data ? <p className="git-hint">Loading…</p> : (
        <div className="git-merge3">
          <div><div className="git-merge-label">Yours (current)</div><MiniEditor value={data.yours} path={path} readOnly /></div>
          <div><div className="git-merge-label">Result (editable — remove conflict markers)</div><MiniEditor value={result} path={path} onChange={setResult} version={ver} /></div>
          <div><div className="git-merge-label">Theirs (incoming)</div><MiniEditor value={data.theirs} path={path} readOnly /></div>
        </div>
      )}
      <p className="git-hint">Three-pane view: Result starts from the working file; “Apply” is disabled while conflict markers remain.</p>
    </Dialog>
  );
}

export async function showMergeDialog(path: string): Promise<void> {
  const root = currentRoot();
  if (root && getDocState(join(root, path))?.dirty) {
    const ok = await confirmDialog({
      title: 'Unsaved changes',
      message: `${path} has unsaved changes in the editor. Merge starts from the file on disk, and “Apply” replaces the editor content (Undo brings it back).`,
      confirmLabel: 'Open Merge',
    });
    if (!ok) return;
  }
  await showDialog<void>((close) => <MergeBody path={path} close={() => close()} />);
}
