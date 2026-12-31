/** Settings ▸ AI ▸ Network. Loaded only when the page is opened; it starts nothing by being shown. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/ui/Button';
import { networkChanged } from '../remote/route';
import type { ProviderDef } from '../remote/types';
import { TauriNetworkBackend } from './backend';
import { advice, diagnose, diagnoseAll, pathsFor, policyOf, reachable, VERDICT_LABEL, type DoctorRow, type PathResult } from './doctor';
import { errorText, ServersSection } from './ServersSection';
import type { NetStatus, NetworkBackend, NetworkConfig, NetworkMode, ProxyKind, RoutePolicy } from './types';
import './network.css';

const MODES: { value: NetworkMode; label: string; help: string }[] = [
  { value: 'direct', label: 'Direct', help: 'No proxy at all.' },
  { value: 'system', label: 'System proxy', help: 'The Windows proxy settings (or HTTPS_PROXY).' },
  { value: 'manual', label: 'Manual proxy', help: 'A local client such as v2rayN, or any HTTP / SOCKS5 proxy.' },
  { value: 'xray', label: 'Built-in Xray', help: 'Runs only for AI requests; Windows proxy settings are not changed.' },
];

function Result({ r, skipped }: { r?: PathResult; skipped: boolean }) {
  if (!r) return <span className="st-note">{skipped ? 'not used' : '—'}</span>;
  const tone = r.verdict === 'ok' ? 'ok' : reachable(r.verdict) ? 'warn' : 'error';
  return (
    <span className={`net-result net-${tone}`} title={r.detail}>
      {VERDICT_LABEL[r.verdict]}
      {r.latencyMs !== undefined && <span className="st-note"> {r.latencyMs} ms</span>}
    </span>
  );
}

export default function NetworkPage({ backend: given }: { backend?: NetworkBackend }) {
  const [backend] = useState<NetworkBackend>(() => given ?? new TauriNetworkBackend());
  const [status, setStatus] = useState<NetStatus | null>(null);
  const [providers, setProviders] = useState<ProviderDef[]>([]);
  const [manual, setManual] = useState({ kind: 'socks5' as ProxyKind, host: '127.0.0.1', port: '10808' });
  const [rows, setRows] = useState<Record<string, DoctorRow>>({});
  const [testing, setTesting] = useState<Set<string>>(new Set());
  const [error, setError] = useState('');
  const abort = useRef<AbortController | null>(null);
  const alive = useRef(true);
  /** Bumped by every settings change: a result measured before it is dropped. */
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    try {
      const s = await backend.state();
      if (alive.current) setStatus(s);
    } catch (e) {
      if (alive.current) setError(errorText(e));
    }
  }, [backend]);

  useEffect(() => {
    alive.current = true;
    void (async () => {
      try {
        const [s, p] = await Promise.all([backend.state(), backend.providers()]);
        if (!alive.current) return;
        setStatus(s);
        setManual({ kind: s.config.manual.kind, host: s.config.manual.host, port: String(s.config.manual.port) });
        setProviders(p.catalog.providers.filter((d) => d.id !== 'local'));
      } catch (e) {
        if (alive.current) setError(errorText(e));
      }
    })();
    return () => {
      alive.current = false;
      abort.current?.abort();
    };
  }, [backend]);

  if (!status) return <div className="st-note">{error || 'Loading…'}</div>;
  const config = status.config;
  const context = { config, systemProxy: status.systemProxy };

  const save = async (next: NetworkConfig): Promise<void> => {
    setError('');
    try {
      await backend.saveConfig(next);
      networkChanged();
      // Old results belong to the old route.
      generation.current++;
      abort.current?.abort();
      setRows({});
      setTesting(new Set());
      await refresh();
    } catch (e) {
      setError(errorText(e));
    }
  };

  const setPolicy = (id: string, policy: RoutePolicy): void => {
    const map = { ...config.providers };
    if (policy === 'auto') delete map[id];
    else map[id] = policy;
    void save({ ...config, providers: map });
  };

  const port = Number(manual.port);
  const manualValid = /^[A-Za-z0-9._-]+$/.test(manual.host) && Number.isInteger(port) && port > 0 && port < 65536;
  const manualChanged = manual.kind !== config.manual.kind || manual.host !== config.manual.host || port !== config.manual.port;

  const done = (id: string, row: DoctorRow): void => {
    setRows((r) => ({ ...r, [id]: row }));
    setTesting((t) => new Set([...t].filter((x) => x !== id)));
  };

  const testOne = async (def: ProviderDef): Promise<void> => {
    const measured = generation.current;
    setTesting((t) => new Set(t).add(def.id));
    const row = await diagnose(backend, { ...context, def });
    if (alive.current && measured === generation.current) done(def.id, row);
    void refresh();
  };

  const testAll = async (): Promise<void> => {
    abort.current?.abort();
    const ctl = (abort.current = new AbortController());
    setRows({});
    setTesting(new Set(providers.map((p) => p.id)));
    await diagnoseAll(backend, context, providers, done, ctl.signal);
    if (alive.current) void refresh();
  };

  return (
    <div className="net-page">
      {status.config.mode !== 'xray' && status.storeError && <div className="net-error" role="alert">{status.storeError}</div>}
      {error && <div className="net-error" role="alert">{error}</div>}

      <fieldset className="net-modes">
        <legend>Connection for AI providers</legend>
        {MODES.map((m) => (
          <label key={m.value}>
            <input type="radio" name="ai-net-mode" checked={config.mode === m.value} onChange={() => void save({ ...config, mode: m.value })} />
            <span>{m.label}</span>
            <span className="st-note">{m.help}{m.value === 'system' && !status.systemProxy ? ' None is configured right now.' : ''}</span>
          </label>
        ))}
      </fieldset>

      {config.mode === 'manual' && (
        <form className="net-line" onSubmit={(e) => { e.preventDefault(); if (manualValid) void save({ ...config, manual: { kind: manual.kind, host: manual.host, port } }); }}>
          <select aria-label="Proxy type" value={manual.kind} onChange={(e) => setManual({ ...manual, kind: e.target.value as ProxyKind })}>
            <option value="socks5">SOCKS5 (DNS through proxy)</option>
            <option value="http">HTTP</option>
          </select>
          <input aria-label="Proxy host" value={manual.host} onChange={(e) => setManual({ ...manual, host: e.target.value.trim() })} spellCheck={false} />
          <input aria-label="Proxy port" className="net-port" value={manual.port} inputMode="numeric" onChange={(e) => setManual({ ...manual, port: e.target.value.trim() })} />
          <Button type="submit" variant="primary" disabled={!manualValid || !manualChanged}>Apply</Button>
          <span className="st-note">{manualValid ? 'v2rayN listens on 127.0.0.1:10808 by default.' : 'Enter a host name or IPv4 address and a port from 1 to 65535.'}</span>
        </form>
      )}

      {config.mode === 'xray' && <ServersSection backend={backend} status={status} refresh={refresh} />}

      <div className="net-line">
        <h3>Providers and Connection Doctor</h3>
        <Button onClick={() => void testAll()} loading={testing.size > 0}>Test All</Button>
      </div>
      <div className="st-note">
        Auto = direct first, the proxy only after a 403 or a failed connection. A test asks for the model list (also of providers that are off): no
        code or chat is sent, and a saved key goes only to its own provider.
      </div>
      <table className="st-table">
        <thead>
          <tr><th>Provider</th><th>Route</th><th>Direct</th><th>Through proxy</th><th>What to do</th><th /></tr>
        </thead>
        <tbody>
          {providers.map((def) => {
            const row = rows[def.id];
            const paths = pathsFor({ ...context, def });
            const busy = testing.has(def.id);
            return (
              <tr key={def.id} data-provider={def.id}>
                <td>{def.name ?? def.id}{!def.enabled && <span className="st-note"> (off)</span>}</td>
                <td>
                  <select aria-label={`Route for ${def.name ?? def.id}`} value={policyOf(config, def.id)} disabled={config.mode === 'direct'} onChange={(e) => setPolicy(def.id, e.target.value as RoutePolicy)}>
                    <option value="auto">Auto</option>
                    <option value="proxy">Always proxy</option>
                    <option value="direct">Never</option>
                  </select>
                </td>
                <td><Result r={row?.direct} skipped={!paths.includes('direct')} /></td>
                <td><Result r={row?.proxy} skipped={!paths.includes('proxy')} /></td>
                <td className="net-advice">{busy ? 'Testing…' : row ? advice(row, { ...context, def }) : ''}</td>
                <td><Button size="sm" aria-label={`Test ${def.name ?? def.id}`} disabled={busy} onClick={() => void testOne(def)}>Test</Button></td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
