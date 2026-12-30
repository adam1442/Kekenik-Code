import { useEffect, useState } from 'react';
import { platformReady } from '@/app/services';
import { useSetting } from '@/features/settings/api';
import { notify } from '@/state/notifications.store';
import { Button } from '@/ui/Button';
import { LocalModelPanel } from '@/features/ai/providers/local/ModelPanel';
import { GhostStats } from './GhostStats';
import { useSmartStatus } from './statusStore';
import { DIM_KEYS, DIM_TITLES, OPTION_TITLES, decide, GLOBAL_THRESHOLD, PROJECT_THRESHOLD, type StyleProfile } from './style/model';

type Bridge = typeof import('./bridge');

const label = (v: string): string => OPTION_TITLES[v] ?? v;

function ProfileTable({ title, p, th }: { title: string; p: StyleProfile | null; th: typeof GLOBAL_THRESHOLD }) {
  const rows = DIM_KEYS.map((k) => ({ k, c: p?.counts[k], d: decide(p?.counts[k], th) })).filter((r) => r.c);
  return (
    <div style={{ margin: '8px 0' }}>
      <div className="st-title">{title}</div>
      {rows.length === 0 && <div className="st-note">Nothing learned yet.</div>}
      {rows.length > 0 && (
        <table style={{ borderCollapse: 'collapse', fontSize: 'var(--fs-small)', width: '100%' }}>
          <tbody>
            {rows.map(({ k, c, d }) => {
              const total = Object.values(c ?? {}).reduce((a, b) => a + b, 0);
              return (
                <tr key={k} style={{ borderBottom: '1px solid var(--border)' }}>
                  <td style={{ padding: '2px 8px 2px 0', color: 'var(--text-2)' }}>{DIM_TITLES[k]}</td>
                  <td style={{ padding: '2px 8px', color: d ? 'var(--text)' : 'var(--text-3, var(--text-2))' }}>{d ? label(d.value) : 'not enough evidence'}</td>
                  <td style={{ padding: '2px 0', color: 'var(--text-2)', textAlign: 'right' }}>{Object.entries(c ?? {}).sort((a, b) => b[1] - a[1]).map(([o, n]) => `${label(o)} ${n.toFixed(1)}`).join(' · ')} {d ? `(${Math.round(d.confidence * 100)}%)` : `(${total.toFixed(1)} seen)`}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** Editor ▸ Smart Completion: status + learned style viewer + reset / export. The settings rows are generated above/below. */
export default function SmartCompletionPage() {
  const enabled = useSetting<boolean>('smart.enabled');
  const status = useSmartStatus();
  const [bridge, setBridge] = useState<Bridge | null>(null);
  const [tick, setTick] = useState(0);
  const [showStyle, setShowStyle] = useState(false);
  const [showGhost, setShowGhost] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    if (!enabled) { setBridge(null); return; }
    let live = true;
    void import('./bridge').then((b) => { if (live) setBridge(b); });
    return () => { live = false; };
  }, [enabled]);

  const eng = bridge?.getEngine() ?? null;
  const snap = eng?.snapshot();
  void tick;

  const exportStyle = async (): Promise<void> => {
    if (!eng) return;
    const p = await platformReady;
    const path = await p.dialog.saveAs({ defaultPath: 'kekenik-style.json' });
    if (!path) return;
    await p.fs.writeBytes(path, new TextEncoder().encode(eng.exportJson()));
    notify({ kind: 'info', title: 'Learned style exported', message: path, timeoutMs: 4000 });
  };

  return (
    <div>
      {!enabled && <div className="st-note">Smart Completion is off: nothing is running and no learned data is held in memory.</div>}
      {enabled && status.state === 'starting' && <div className="st-note">Starting…</div>}
      {enabled && status.state === 'error' && <div className="st-note" style={{ borderLeft: '3px solid var(--warn, #cca700)', padding: '4px 8px' }}>{status.message}</div>}
      {enabled && status.state === 'on' && status.message && <div className="st-note" style={{ borderLeft: '3px solid var(--warn, #cca700)', padding: '4px 8px' }}>{status.message}</div>}
      {enabled && status.state === 'on' && status.dataDir && <div className="st-note">Learned statistics are stored in <code>{status.dataDir}</code>. Only counters are saved — never your code.</div>}
      {snap?.lastError && <div className="st-note" style={{ borderLeft: '3px solid var(--warn, #cca700)', padding: '4px 8px' }}>{snap.lastError}</div>}
      <div className="st-toolbar">
        <Button disabled={!eng} onClick={() => { setShowStyle((v) => !v); setTick((t) => t + 1); }}>{showStyle ? 'Hide learned style' : 'View learned style'}</Button>
        <Button disabled={!eng} onClick={() => { setShowGhost((v) => !v); setTick((t) => t + 1); }}>{showGhost ? 'Hide ghost text statistics' : 'Ghost text statistics'}</Button>
        <Button disabled={!eng} variant={confirmReset ? 'danger' : 'default'} onClick={() => {
          if (!confirmReset) { setConfirmReset(true); setTimeout(() => setConfirmReset(false), 4000); return; }
          setConfirmReset(false);
          void eng?.reset('all').then(() => { setTick((t) => t + 1); notify({ kind: 'info', title: 'Learned style reset', timeoutMs: 3000 }); });
        }}>{confirmReset ? 'Click again to reset everything' : 'Reset learned data'}</Button>
        <Button disabled={!eng} onClick={() => void exportStyle()}>Export…</Button>
      </div>
      {enabled && <LocalModelPanel />}
      {showGhost && eng && <GhostStats ghost={bridge?.getGhost() ?? null} />}
      {showStyle && snap && (
        <div>
          <div className="st-note">{snap.learned ? `Accepted suggestions remembered: ${snap.acceptedItems}. A habit is applied only when the evidence is clear; .editorconfig rules, then the current file, then this project, then your global profile decide.` : 'Nothing learned yet — write some C# and save.'}</div>
          <ProfileTable title="This project" p={snap.project} th={PROJECT_THRESHOLD} />
          <ProfileTable title="All projects (global)" p={snap.global} th={GLOBAL_THRESHOLD} />
        </div>
      )}
    </div>
  );
}
