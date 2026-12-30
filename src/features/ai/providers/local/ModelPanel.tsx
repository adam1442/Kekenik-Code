import { useEffect } from 'react';
import { platformReady } from '@/app/services';
import { setSetting, useSetting } from '@/features/settings/api';
import { Button } from '@/ui/Button';
import type { AiProgress, CatalogModel } from './backend';
import { attach, cancelDownload, downloadModel, importModel, installEngine, startServer, stopServer, testModel, usePanel } from './store';

const mb = (n: number): string => (n >= 1 << 30 ? `${(n / (1 << 30)).toFixed(2)} GB` : `${Math.round(n / (1 << 20))} MB`);
const warn = { borderLeft: '3px solid var(--warn, #cca700)', padding: '4px 8px', margin: '6px 0' } as const;

function Bar({ p }: { p: AiProgress }) {
  const pct = p.totalBytes > 0 ? Math.min(100, Math.round((p.receivedBytes / p.totalBytes) * 100)) : 0;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <progress value={pct} max={100} style={{ width: 140 }} />
      <span style={{ color: 'var(--text-2)' }}>{p.state === 'downloading' ? `${pct}% · ${mb(p.receivedBytes)} / ${mb(p.totalBytes)}` : p.message}</span>
    </span>
  );
}

function ModelRow({ m, state, bytes, prog, selected, onUse }: { m: CatalogModel; state: string; bytes: number; prog?: AiProgress; selected: boolean; onUse(): void }) {
  const ready = state === 'ready' || state === 'unverified';
  return (
    <tr style={{ borderBottom: '1px solid var(--border)' }}>
      <td style={{ padding: '4px 8px 4px 0' }}>
        <div>{m.label}{m.recommended ? ' ★' : ''}</div>
        <div style={{ color: 'var(--text-2)', fontSize: 'var(--fs-small)' }}>{mb(m.size)} · <a href={m.licenseUrl} target="_blank" rel="noreferrer">{m.license}</a></div>
        {m.note && <div style={{ color: 'var(--text-2)', fontSize: 'var(--fs-small)' }}>{m.note}</div>}
      </td>
      <td style={{ padding: '4px 8px' }}>
        {prog && prog.state !== 'failed' ? <Bar p={prog} /> : (
          <span style={{ color: 'var(--text-2)' }}>
            {state === 'ready' ? 'Downloaded, verified' : state === 'unverified' ? 'Present, not verified' : state === 'partial' ? `Partial (${mb(bytes)})` : 'Not downloaded'}
            {prog?.state === 'failed' && <span style={{ color: 'var(--error, #f14c4c)' }}> — {prog.error}</span>}
          </span>
        )}
      </td>
      <td style={{ padding: '4px 0', textAlign: 'right', whiteSpace: 'nowrap' }}>
        {prog && prog.state !== 'failed' ? <Button size="sm" onClick={() => void cancelDownload(`model:${m.id}`)}>Cancel</Button> : null}
        {!prog || prog.state === 'failed' ? (ready ? <Button size="sm" variant={selected ? 'primary' : 'default'} onClick={onUse}>{selected ? 'In use' : 'Use'}</Button> : <Button size="sm" disabled={!m.enabled} title={m.disabledReason} onClick={() => void downloadModel(m.id)}>{state === 'partial' ? 'Resume' : 'Download'}</Button>) : null}
      </td>
    </tr>
  );
}

/** Settings ▸ Smart Completion ▸ local model: engine, models, start/stop/test. Native events are listened to only while this panel is mounted. */
export function LocalModelPanel() {
  const selected = useSetting<string>('ai.local.model') ?? '';
  const threads = useSetting<number>('ai.local.threads') ?? 0;
  const context = useSetting<number>('ai.local.context') ?? 4096;
  const idle = useSetting<number>('ai.local.idleMinutes') ?? 10;
  const { status, catalog, local, progress, server, error, testing, testResult } = usePanel();
  useEffect(() => attach(), []);

  const opts = { modelFile: selected, threads, context, idleMinutes: idle };
  const eng = progress.engine;
  const imported = local.filter((l) => !l.catalogId);
  const importOne = async (): Promise<void> => {
    const p = await platformReady;
    const path = await p.dialog.pickFile({ title: 'Import a GGUF model', filters: [{ name: 'GGUF model', extensions: ['gguf'] }] });
    if (path) await importModel(path);
  };
  const busy = server?.state === 'starting' || server?.state === 'restarting';

  return (
    <div style={{ margin: '12px 0' }}>
      <div className="st-title">Local model (offline)</div>
      <div className="st-note">Runs a small code model on this PC through a pinned llama.cpp engine. Nothing is sent anywhere; the engine and models are stored in <code>{status?.dataDir ?? 'data'}</code> and the model process runs only while it is needed.</div>
      {error && <div className="st-note" style={warn}>{error}</div>}
      {status && !status.allowed && <div className="st-note" style={warn}>{status.reason}</div>}
      {status?.allowed && (
        <>
          <div style={{ margin: '8px 0' }}>
            <strong>Engine</strong>{' '}
            {status.engine.installed ? <span style={{ color: 'var(--text-2)' }}>llama.cpp {status.engine.tag} installed</span> : eng && eng.state !== 'failed' ? <Bar p={eng} /> : <span style={{ color: 'var(--text-2)' }}>not installed ({mb(status.engine.sizeBytes)} download, SHA-256 verified)</span>}
            {' '}
            {!status.engine.installed && (eng && eng.state !== 'failed' ? <Button size="sm" onClick={() => void cancelDownload('engine')}>Cancel</Button> : <Button size="sm" variant="primary" onClick={() => void installEngine()}>Install engine</Button>)}
            {eng?.state === 'failed' && <div className="st-note" style={warn}>{eng.error}</div>}
            {catalog && <div style={{ color: 'var(--text-2)', fontSize: 'var(--fs-small)' }}>llama.cpp is MIT licensed (<a href={catalog.engine.licenseUrl} target="_blank" rel="noreferrer">license</a>).</div>}
          </div>
          <table style={{ borderCollapse: 'collapse', width: '100%', fontSize: 'var(--fs-small)' }}>
            <tbody>
              {catalog?.models.map((m) => {
                const st = status.models.find((x) => x.id === m.id);
                const file = local.find((l) => l.catalogId === m.id)?.file ?? m.file;
                return <ModelRow key={m.id} m={m} state={st?.state ?? 'not-downloaded'} bytes={st?.bytes ?? 0} prog={progress[`model:${m.id}`]} selected={selected === file} onUse={() => void setSetting('ai.local.model', file)} />;
              })}
              {imported.map((l) => (
                <tr key={l.file} style={{ borderBottom: '1px solid var(--border)' }}>
                  <td style={{ padding: '4px 8px 4px 0' }}>{l.file}<div style={{ color: 'var(--text-2)' }}>{mb(l.size)} · imported (must contain FIM tokens)</div></td>
                  <td style={{ padding: '4px 8px', color: 'var(--text-2)' }}>Copied into data/models</td>
                  <td style={{ padding: '4px 0', textAlign: 'right' }}><Button size="sm" variant={selected === l.file ? 'primary' : 'default'} onClick={() => void setSetting('ai.local.model', l.file)}>{selected === l.file ? 'In use' : 'Use'}</Button></td>
                </tr>
              ))}
            </tbody>
          </table>
          {progress.import && <div style={{ margin: '4px 0' }}><Bar p={progress.import} /></div>}
          <div className="st-toolbar" style={{ marginTop: 8 }}>
            <Button onClick={() => void importOne()}>Import GGUF…</Button>
            <Button disabled={!status.engine.installed || !selected || busy || testing} onClick={() => void startServer(opts)}>Start</Button>
            <Button disabled={server?.state === 'stopped' || !server} onClick={() => void stopServer()}>Stop</Button>
            <Button disabled={!status.engine.installed || !selected || testing} loading={testing} onClick={() => void testModel(opts)}>Test model</Button>
          </div>
          <div className="st-note">
            Model server: <strong>{server?.state ?? 'stopped'}</strong>{server?.message ? ` — ${server.message}` : ''}{server?.modelFile ? ` (${server.modelFile})` : ''}
            {status.freeRamBytes != null && ` · free RAM ${mb(status.freeRamBytes)}`}{status.freeDiskBytes != null && ` · free disk ${mb(status.freeDiskBytes)}`}
          </div>
          {server?.state === 'failed' && <div className="st-note" style={warn}>{server.error}{server.logPath ? ` Log: ${server.logPath}` : ''}</div>}
          {testResult && <div className="st-note" style={testResult.ok ? undefined : warn}>{testResult.message}{testResult.ok ? <> — suggestion: <code>{testResult.text}</code> ({testResult.endpoint})</> : null}</div>}
        </>
      )}
    </div>
  );
}
