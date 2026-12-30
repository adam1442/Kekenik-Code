import { useEffect, useState } from 'react';
import { platformReady } from '@/app/services';
import { setSetting, useSetting } from '@/features/settings/api';
import { Button } from '@/ui/Button';
import type { AiProgress } from './backend';
import { formatBytes, formatEta, formatMs, formatRate } from './format';
import { parseMeasured } from './measure';
import { ModelTable } from './ModelTable';
import { parseMap, getLocalSettings } from './settings';
import { startOptions } from './provider';
import { overallState, percent } from './status';
import { attach, cancelDownload, cancelTest, downloadModel, importModel, installEngine, openModelsDir, pollProcess, refresh, removeModel, selectModel, startServer, stopServer, testConnection, usePanel, verifyModel } from './store';

const warn = { borderLeft: '3px solid var(--warn)', padding: '4px 8px', margin: '6px 0' } as const;
const dim = { color: 'var(--text-2)' } as const;

function Bar({ p, speed }: { p: AiProgress; speed: number }) {
  const pct = percent(p);
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <progress value={pct} max={100} style={{ width: 160 }} aria-label="Progress" />
      <span style={dim}>{p.state === 'downloading' ? `${pct}% · ${formatBytes(p.receivedBytes)} / ${formatBytes(p.totalBytes)} · ${formatRate(speed)} ${formatEta(p.totalBytes - p.receivedBytes, speed)}` : p.message}</span>
    </span>
  );
}

const STATE_COLOR: Record<string, string> = { error: 'var(--error)', running: 'var(--text)', unavailable: 'var(--warn)' };

/**
 * Editor ▸ Smart Completion ▸ Local model: status (engine, model, process, memory), downloads with size/licence/speed/cancel/resume,
 * the model table (estimates vs. measured), custom GGUF files, and the connection test. Native events and the memory poll run only
 * while this panel is mounted.
 */
export function LocalModelPanel() {
  const selected = useSetting<string>('ai.local.model') ?? '';
  const enabled = useSetting<boolean>('ai.local.enabled') === true;
  const context = useSetting<number>('ai.local.context') ?? 4096;
  const measuredRaw = useSetting<string>('ai.local.measured');
  const fimRaw = useSetting<string>('ai.local.customFim');
  const { status, catalog, local, progress, server, error, testing, report, steps, speeds, rss, busy } = usePanel();
  const [confirmEngine, setConfirmEngine] = useState(false);
  useEffect(() => attach(), []);

  const running = server?.state === 'ready';
  useEffect(() => {
    if (!running) return undefined;
    void pollProcess();
    const t = setInterval(() => void pollProcess(), 3000);
    return () => clearInterval(t);
  }, [running]);

  const opts = startOptions(getLocalSettings());
  const eng = progress.engine;
  const measured = parseMeasured(measuredRaw);
  const customFim = parseMap(fimRaw);
  const starting = server?.state === 'starting' || server?.state === 'restarting';
  const overall = overallState({ status, progress, server, selected, presentFiles: local.map((l) => l.file) });
  const importOne = async (): Promise<void> => {
    const p = await platformReady;
    const path = await p.dialog.pickFile({ title: 'Import a GGUF model', filters: [{ name: 'GGUF model', extensions: ['gguf'] }] });
    if (path) await importModel(path);
  };

  return (
    <div style={{ margin: '12px 0' }}>
      <div className="st-title">Local Model (offline)</div>
      <div className="st-note">Runs a small code model on this PC through a pinned llama.cpp engine. Nothing is sent anywhere; the engine and models are stored in <code>{status?.dataDir ?? 'data'}</code> and the model process runs only while it is needed. The switch “Use a local AI model” below turns the feature on; it is off by default.</div>
      {error && <div className="st-note" role="alert" style={warn}>{error}</div>}
      {status && !status.allowed && <div className="st-note" role="alert" style={warn}>{status.reason}</div>}
      {status?.allowed && catalog && (
        <>
          <div style={{ margin: '8px 0', padding: '6px 8px', border: '1px solid var(--border)', borderRadius: 4 }} aria-label="Status">
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <strong style={{ color: STATE_COLOR[overall.state] }} data-testid="overall">{overall.label}</strong>
              <span style={dim}>Feature: {enabled ? 'on' : 'off'}</span>
              {server?.modelFile && server.state !== 'stopped' && <span style={dim}>Model: {server.modelFile}</span>}
              {running && <span style={dim} data-testid="rss">Memory: {rss ? formatBytes(rss) : '…'}{server?.pid ? ` (process ${server.pid})` : ''}</span>}
              {(running || starting) && <Button size="sm" variant="danger" onClick={() => void stopServer()}>Stop</Button>}
            </div>
            {server?.message && <div className="st-note">{server.message}</div>}
            {server?.state === 'failed' && <div className="st-note" style={warn}>{server.error}{server.logPath ? ` Log: ${server.logPath}` : ''}</div>}
            {server?.state === 'stopped' && server.message && <div className="st-note">{server.message}</div>}
            {status.freeRamBytes != null && <div className="st-note">Free RAM {formatBytes(status.freeRamBytes)}{status.freeDiskBytes != null && ` · free disk ${formatBytes(status.freeDiskBytes)}`}</div>}
          </div>

          <div style={{ margin: '8px 0' }}>
            <strong>Engine</strong>{' '}
            {status.engine.installed ? (
              <span style={dim}>{status.engine.manual ? `manual llama-server (${status.engine.dir ?? 'data/tools/llama'}) — used instead of the pinned engine` : `llama.cpp ${status.engine.tag} installed`}</span>
            ) : eng && eng.state !== 'failed' ? (
              <><Bar p={eng} speed={speeds.engine ?? 0} />{' '}<Button size="sm" onClick={() => void cancelDownload('engine')}>Cancel</Button></>
            ) : (
              <span style={dim}>not installed</span>
            )}
            {!status.engine.installed && !(eng && eng.state !== 'failed') && (
              <>{' '}<Button size="sm" variant="primary" onClick={() => setConfirmEngine((v) => !v)}>{eng?.state === 'failed' ? 'Resume' : 'Install engine'}</Button></>
            )}
            {confirmEngine && !status.engine.installed && (
              <div className="st-note" style={{ borderLeft: '3px solid var(--accent)', padding: '4px 8px', margin: '6px 0' }}>
                Download llama.cpp {status.engine.tag} for 64-bit Windows: {formatBytes(status.engine.sizeBytes)}. License: MIT (<a href={catalog.engine.licenseUrl} target="_blank" rel="noreferrer">license</a>). It is unpacked into <code>data/tools/llama</code> after its SHA-256 is verified; a cancelled download can be resumed.
                {' '}<Button size="sm" variant="primary" onClick={() => { setConfirmEngine(false); void installEngine(); }}>Download</Button>{' '}<Button size="sm" variant="ghost" onClick={() => setConfirmEngine(false)}>Not now</Button>
              </div>
            )}
            {eng?.state === 'failed' && <div className="st-note" style={warn}>{eng.error}</div>}
            {!status.engine.installed && status.engine.missing.length > 0 && status.engine.missing.length < 5 && <div className="st-note">Incomplete install: {status.engine.missing.join(', ')}</div>}
            <div className="st-note">You can also place your own <code>llama-server.exe</code> (with its DLLs) directly in <code>data/tools/llama/</code>; it is then used instead of the pinned engine.</div>
          </div>

          <ModelTable
            status={status} catalog={catalog} local={local} progress={progress} speeds={speeds} measured={measured} selected={selected} context={context} customFim={customFim} busy={busy || testing}
            onDownload={(id) => void downloadModel(id)} onCancel={(t) => void cancelDownload(t)} onVerify={(id) => void verifyModel(id)}
            onUse={(f) => void selectModel(f)} onDelete={(f) => void removeModel(f)}
            onFim={(file, family) => { const next = { ...customFim }; if (family) next[file] = family; else delete next[file]; setSetting('ai.local.customFim', JSON.stringify(next)); }}
          />
          {progress.import && <div style={{ margin: '4px 0' }}><Bar p={progress.import} speed={speeds.import ?? 0} /></div>}
          {progress.import?.state === 'failed' && <div className="st-note" style={warn}>{progress.import.error}</div>}

          <div className="st-toolbar" style={{ marginTop: 8 }}>
            <Button onClick={() => void refresh()}>Refresh</Button>
            <Button onClick={() => void openModelsDir()}>Open models folder</Button>
            <Button onClick={() => void importOne()}>Import from file…</Button>
            <Button disabled={!status.engine.installed || !selected || starting || busy} onClick={() => void startServer(opts)}>Start</Button>
            {testing ? <Button onClick={() => cancelTest()}>Cancel test</Button> : <Button variant="primary" disabled={!status.engine.installed || !selected || busy} onClick={() => void testConnection()}>Test connection</Button>}
          </div>
          <div className="st-note">Any <code>.gguf</code> you copy into <code>data/models/</code> appears after Refresh. Catalog files are checked by SHA-256; other files are marked Custom and need a fill-in-the-middle format. Speed, quality and RAM are estimates until “Test connection” has measured them on this PC.</div>

          {(testing || report) && (
            <div className="st-note" style={{ marginTop: 6 }} aria-label="Connection test">
              <ol style={{ margin: '4px 0', paddingLeft: 18 }}>
                {steps.map((s) => <li key={s.name} style={{ color: s.ok ? undefined : 'var(--error)' }}>{s.name}: {s.ok ? 'ok' : 'failed'}{s.ms !== null ? ` (${formatMs(s.ms)})` : ''} — {s.detail}</li>)}
                {testing && <li style={dim}>running…</li>}
              </ol>
              {report && (report.ok ? (
                <div data-testid="test-ok">
                  Start-up {report.startupMs === null ? 'not measured (already running)' : formatMs(report.startupMs)} · first token {report.firstTokenMs === null ? '—' : formatMs(report.firstTokenMs)} · total {report.totalMs === null ? '—' : formatMs(report.totalMs)} · memory {report.rssBytes ? formatBytes(report.rssBytes) : '—'}{report.endpoint ? ` · ${report.endpoint}` : ''}
                  <div>Suggestion: <code>{report.text}</code></div>
                </div>
              ) : <div style={warn} role="alert" data-testid="test-failed">{report.error}</div>)}
            </div>
          )}
        </>
      )}
    </div>
  );
}
