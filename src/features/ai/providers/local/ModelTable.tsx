import { useState } from 'react';
import { Select } from '@/ui/Select';
import { Button } from '@/ui/Button';
import type { AiProgress, Catalog, CatalogModel, LocalModelFile, AiLocalStatus } from './backend';
import { estimateFor, ramWarning, requiredFreeRamBytes, stars } from './modelInfo';
import { formatBytes, formatEta, formatMs, formatRate } from './format';
import { tokensPerSecond, type MeasuredMap } from './measure';
import { percent } from './status';

const small = { fontSize: 'var(--fs-small)' } as const;
const dim = { color: 'var(--text-2)' } as const;
const cell = { padding: '6px 8px 6px 0', verticalAlign: 'top' } as const;

export interface TableProps {
  status: AiLocalStatus;
  catalog: Catalog;
  local: LocalModelFile[];
  progress: Record<string, AiProgress>;
  speeds: Record<string, number>;
  measured: MeasuredMap;
  selected: string;
  context: number;
  customFim: Record<string, string>;
  busy: boolean;
  onDownload(id: string): void;
  onCancel(target: string): void;
  onVerify(id: string): void;
  onUse(file: string): void;
  onDelete(file: string): void;
  onFim(file: string, family: string): void;
}

/** One value that is either an estimate (labelled) or what the last connection test measured on this PC. */
function Value({ estimate, measured, unit }: { estimate: string; measured?: string; unit?: string }) {
  if (measured) return <span title={`Measured on this PC${unit ? ` (${unit})` : ''}`}>{measured} <span style={{ ...dim, ...small }}>measured</span></span>;
  return <span>{estimate} <span style={{ ...dim, ...small }}>estimate</span></span>;
}

/** RAM column: what Start needs free (an estimate that equals the start gate) or the memory measured by the last connection test; a warning when it would be refused. */
function Ram({ size, t, rss }: { size: number; t: TableProps; rss: number | undefined }) {
  const warn = ramWarning(t.status.freeRamBytes, size, t.context);
  return (
    <>
      {rss ? <span title="Resident memory of the model process, measured on this PC">{formatBytes(rss)} <span style={{ ...dim, ...small }}>measured</span></span>
        : <span title="Free RAM the start check requires (weights + context + reserve). Not the memory the process will really use.">needs ~{formatBytes(requiredFreeRamBytes(size, t.context))} free <span style={{ ...dim, ...small }}>estimate</span></span>}
      {warn && <div role="alert" style={{ ...small, color: 'var(--warn, #d9a400)' }}>{warn}</div>}
    </>
  );
}

function Download({ p, speed }: { p: AiProgress; speed: number }) {
  const pct = percent(p);
  return (
    <div>
      <progress value={pct} max={100} style={{ width: 150 }} aria-label="Download progress" />
      <div style={{ ...dim, ...small }}>
        {p.state === 'downloading' ? `${pct}% · ${formatBytes(p.receivedBytes)} / ${formatBytes(p.totalBytes)} · ${formatRate(speed)} ${formatEta(p.totalBytes - p.receivedBytes, speed)}` : p.message}
      </div>
    </div>
  );
}

function Row({ m, t, confirm, setConfirm }: { m: CatalogModel; t: TableProps; confirm: string | null; setConfirm(v: string | null): void }) {
  const st = t.status.models.find((x) => x.id === m.id);
  const state = st?.state ?? 'not-downloaded';
  const present = state === 'ready' || state === 'unverified';
  const file = t.local.find((l) => l.catalogId === m.id)?.file ?? m.file;
  const dl = t.progress[`model:${m.id}`];
  const ver = t.progress[`verify:${m.id}`];
  const active = dl && dl.state !== 'failed' ? dl : ver && ver.state !== 'failed' ? ver : undefined;
  const failed = dl?.state === 'failed' ? dl : ver?.state === 'failed' ? ver : undefined;
  const est = estimateFor(m.id, m.size);
  const meas = t.measured[file];
  const tps = meas ? tokensPerSecond(meas) : null;
  const inUse = t.selected === file;
  const askDelete = confirm === `del:${file}`;
  const askDownload = confirm === `dl:${m.id}`;
  return (
    <>
      <tr style={{ borderTop: '1px solid var(--border)' }}>
        <td style={cell}>
          <div>{m.label}{m.recommended ? ' ★' : ''}</div>
          <div style={{ ...dim, ...small }}>{m.quant} · {formatBytes(m.size)} · <a href={m.licenseUrl} target="_blank" rel="noreferrer">{m.license}</a></div>
          {m.note && <div style={{ ...dim, ...small }}>{m.note}</div>}
        </td>
        <td style={cell}><Value estimate={`${stars(est.speed)}`} measured={meas ? `${meas.firstTokenMs !== null ? formatMs(meas.firstTokenMs) + ' to first token' : formatMs(meas.totalMs)}${tps ? `, ${tps} tok/s` : ''}` : undefined} /></td>
        <td style={cell}><span>{stars(est.quality)} <span style={{ ...dim, ...small }}>estimate</span></span></td>
        <td style={cell}><Ram size={m.size} t={t} rss={meas?.rssBytes ?? undefined} /></td>
        <td style={{ ...cell, ...small, maxWidth: 190 }}>{est.use} <span style={dim}>(estimate)</span></td>
        <td style={cell}>
          {active ? <Download p={active} speed={t.speeds[active.target] ?? 0} /> : (
            <span style={dim}>
              {state === 'ready' ? 'Installed, verified' : state === 'unverified' ? 'Present, not verified' : state === 'partial' ? `Partial (${formatBytes(st?.bytes ?? 0)})` : 'Not installed'}
              {failed && <span style={{ color: 'var(--error)' }}> — {failed.error}</span>}
            </span>
          )}
        </td>
        <td style={{ ...cell, textAlign: 'right', whiteSpace: 'nowrap' }}>
          {active ? <Button size="sm" onClick={() => t.onCancel(active.target)}>Cancel</Button> : (
            <>
              {present && <Button size="sm" variant={inUse ? 'primary' : 'default'} disabled={t.busy || inUse} onClick={() => t.onUse(file)}>{inUse ? 'In use' : 'Use'}</Button>}{' '}
              {state === 'unverified' && <Button size="sm" onClick={() => t.onVerify(m.id)} title="Compute the SHA-256 of the file and compare it with the catalog">Verify</Button>}{' '}
              {!present && <Button size="sm" disabled={!m.enabled} title={m.disabledReason} onClick={() => setConfirm(askDownload ? null : `dl:${m.id}`)}>{state === 'partial' ? 'Resume' : 'Download'}</Button>}
              {(present || state === 'partial') && (askDelete ? <Button size="sm" variant="danger" onClick={() => { setConfirm(null); t.onDelete(file); }}>Delete?</Button> : <Button size="sm" variant="ghost" disabled={t.busy} onClick={() => setConfirm(`del:${file}`)}>Delete</Button>)}
            </>
          )}
        </td>
      </tr>
      {askDownload && (
        <tr><td colSpan={7} style={{ padding: '4px 0 8px' }}>
          <div className="st-note" style={{ borderLeft: '3px solid var(--accent)', padding: '4px 8px' }}>
            Download <strong>{m.label}</strong>: {formatBytes(m.size)}{state === 'partial' ? ` (${formatBytes(st?.bytes ?? 0)} already there, the download resumes)` : ''}. License: <a href={m.licenseUrl} target="_blank" rel="noreferrer">{m.license}</a>. The file is saved in <code>data/models</code> and checked against its SHA-256.
            {' '}<Button size="sm" variant="primary" onClick={() => { setConfirm(null); t.onDownload(m.id); }}>Download</Button>{' '}<Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>Not now</Button>
          </div>
        </td></tr>
      )}
    </>
  );
}

function CustomRow({ l, t, confirm, setConfirm }: { l: LocalModelFile; t: TableProps; confirm: string | null; setConfirm(v: string | null): void }) {
  const est = estimateFor(null, l.size);
  const meas = t.measured[l.file];
  const tps = meas ? tokensPerSecond(meas) : null;
  const inUse = t.selected === l.file;
  const families = t.catalog.models.filter((m, i, a) => a.findIndex((x) => x.family === m.family) === i);
  const options = [{ value: '', label: 'Built into the file (auto)' }, ...families.map((m) => ({ value: m.id, label: `Like ${m.family}` }))];
  const askDelete = confirm === `del:${l.file}`;
  return (
    <tr style={{ borderTop: '1px solid var(--border)' }}>
      <td style={cell}>
        <div>{l.file} <span className="st-badge" title="Not in the catalog: nothing is known about this file except its format.">Custom</span></div>
        <div style={{ ...dim, ...small }}>{formatBytes(l.size)} · license unknown — check the model's own terms</div>
        <div style={{ ...small, marginTop: 4 }}>
          <span style={dim}>Fill-in-the-middle format: </span>
          <Select value={t.customFim[l.file] ?? ''} options={options} onChange={(v) => t.onFim(l.file, v)} aria-label={`FIM format of ${l.file}`} />
        </div>
      </td>
      <td style={cell}><Value estimate={stars(est.speed)} measured={meas ? `${meas.firstTokenMs !== null ? formatMs(meas.firstTokenMs) + ' to first token' : formatMs(meas.totalMs)}${tps ? `, ${tps} tok/s` : ''}` : undefined} /></td>
      <td style={cell}><span>{stars(est.quality)} <span style={{ ...dim, ...small }}>estimate</span></span></td>
      <td style={cell}><Ram size={l.size} t={t} rss={meas?.rssBytes ?? undefined} /></td>
      <td style={{ ...cell, ...small }}>{est.use}</td>
      <td style={{ ...cell, ...dim }}>{l.imported ? 'Imported (copied)' : 'Found in data/models'}</td>
      <td style={{ ...cell, textAlign: 'right', whiteSpace: 'nowrap' }}>
        <Button size="sm" variant={inUse ? 'primary' : 'default'} disabled={t.busy || inUse} onClick={() => t.onUse(l.file)}>{inUse ? 'In use' : 'Use'}</Button>{' '}
        {askDelete ? <Button size="sm" variant="danger" onClick={() => { setConfirm(null); t.onDelete(l.file); }}>Delete?</Button> : <Button size="sm" variant="ghost" disabled={t.busy} onClick={() => setConfirm(`del:${l.file}`)}>Delete</Button>}
      </td>
    </tr>
  );
}

/** Catalog models first, then every other `.gguf` found in `data/models` (labelled Custom). */
export function ModelTable(t: TableProps) {
  const [confirm, setConfirm] = useState<string | null>(null);
  const custom = t.local.filter((l) => !l.catalogId);
  return (
    <table style={{ borderCollapse: 'collapse', width: '100%', ...small }} aria-label="Models">
      <thead>
        <tr style={{ textAlign: 'left', ...dim }}>
          <th style={cell}>Model</th><th style={cell}>Speed</th><th style={cell}>Quality</th><th style={cell} title={`With a context of ${t.context} tokens`}>RAM</th><th style={cell}>Best for</th><th style={cell}>Status</th><th style={cell} />
        </tr>
      </thead>
      <tbody>
        {t.catalog.models.map((m) => <Row key={m.id} m={m} t={t} confirm={confirm} setConfirm={setConfirm} />)}
        {custom.map((l) => <CustomRow key={l.file} l={l} t={t} confirm={confirm} setConfirm={setConfirm} />)}
      </tbody>
    </table>
  );
}
