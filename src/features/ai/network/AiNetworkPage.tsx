import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { platformReady } from '@/app/services';
import { notify } from '@/state/notifications.store';
import { Button } from '@/ui/Button';
import { Checkbox } from '@/ui/Checkbox';
import { Input } from '@/ui/Input';
import { Select } from '@/ui/Select';
import type { ProviderDef, RemoteBackend, RemoteConfig } from '../remote/types';
import { buildInitialDoctorRows, formatLatency, outcomeLabel } from './doctor';
import { defaultNetworkConfig, validateManualProxy } from './routing';
import type { XrayProgress } from './tauriNetworkBackend';
import type {
  DoctorLegResult, DoctorOutcome, DoctorProviderResult, ManualProxyKind, NetworkBackend, NetworkConfig, NetworkMode, NetworkSnapshot,
  ProviderProxyPolicy, XrayProfileSummary, XrayStatus,
} from './types';
import { parseSubscriptionText, parseXrayJson } from './xrayParser';

export type PageBackend = NetworkBackend & { subscribeProgress?(on: (p: XrayProgress) => void): Promise<() => void> };

const dim = { color: 'var(--text-2)' } as const;
const box = { border: '1px solid var(--border)', borderRadius: 6, padding: '8px 10px', margin: '8px 0' } as const;
const warn = { borderLeft: '3px solid var(--warn)', padding: '4px 8px', margin: '6px 0' } as const;
const cell = { padding: '3px 8px 3px 0', borderBottom: '1px solid var(--border)', verticalAlign: 'top' } as const;

const MODES: { id: NetworkMode; title: string; text: string }[] = [
  { id: 'direct', title: 'Direct', text: 'No proxy. Requests go straight to the provider.' },
  { id: 'system', title: 'System proxy', text: 'The proxy of the environment (HTTPS_PROXY, ALL_PROXY) or of Windows Internet Settings. Read only; nothing is changed.' },
  { id: 'manual', title: 'Manual proxy', text: 'An HTTP or SOCKS5 proxy you run yourself, for example v2rayN (SOCKS5 127.0.0.1:10808).' },
  { id: 'xray', title: 'Built-in Xray', text: 'Kekenik Code runs Xray for you from your own config. It listens on 127.0.0.1 only, serves only AI requests and never touches the system proxy.' },
];

const POLICIES: { value: ProviderProxyPolicy; label: string }[] = [
  { value: 'auto', label: 'Auto (direct first)' },
  { value: 'always', label: 'Always proxy' },
  { value: 'never', label: 'Never proxy' },
];

const OUTCOME_COLOR: Partial<Record<DoctorOutcome, string>> = { ok: 'var(--ok)', 'bad-key': 'var(--error)', forbidden: 'var(--error)', timeout: 'var(--warn)', dns: 'var(--warn)', network: 'var(--error)' };

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const mb = (n: number): string => `${Math.max(1, Math.round(n / (1024 * 1024)))} MB`;

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section style={{ margin: '14px 0' }}>
      <div className="st-title" style={{ fontWeight: 600 }}>{title}</div>
      {children}
    </section>
  );
}

function Leg({ leg }: { leg: DoctorLegResult }) {
  return (
    <span title={leg.detail}>
      <span style={{ color: OUTCOME_COLOR[leg.outcome] }}>{outcomeLabel(leg.outcome, leg.httpStatus)}</span>
      {leg.latencyMs !== undefined && <span style={dim}> · {formatLatency(leg.latencyMs)}</span>}
    </span>
  );
}

/** Splits what the user pasted into what the page can check itself (links) and what the Rust side must fetch or read. */
export function classifyInput(text: string): { kind: 'empty' } | { kind: 'url'; url: string } | { kind: 'json' } | { kind: 'links' } {
  const t = text.trim();
  if (!t) return { kind: 'empty' };
  if (t.startsWith('{') || t.startsWith('[')) return { kind: 'json' };
  if (/^https?:\/\/\S+$/i.test(t)) return { kind: 'url', url: t };
  return { kind: 'links' };
}

export interface AiNetworkPageProps {
  backend?: PageBackend;
  /** Provider list for the policy and Doctor tables. */
  remote?: Pick<RemoteBackend, 'config'>;
}

/** Settings ▸ AI ▸ Network */
export default function AiNetworkPage({ backend: injected, remote: injectedRemote }: AiNetworkPageProps) {
  const [backend, setBackend] = useState<PageBackend | null>(injected ?? null);
  const [remote, setRemote] = useState<Pick<RemoteBackend, 'config'> | null>(injectedRemote ?? null);
  const [snap, setSnap] = useState<NetworkSnapshot | null>(null);
  const [draft, setDraft] = useState<NetworkConfig>(defaultNetworkConfig());
  const [user, setUser] = useState('');
  const [pass, setPass] = useState('');
  const [clearAuth, setClearAuth] = useState(false);
  const [cfg, setCfg] = useState<RemoteConfig | null>(null);
  const [problem, setProblem] = useState('');
  const [saved, setSaved] = useState('');
  const [status, setStatus] = useState<XrayStatus | null>(null);
  const [progress, setProgress] = useState<XrayProgress | null>(null);
  const [busy, setBusy] = useState('');
  const [text, setText] = useState('');
  const [viaProxy, setViaProxy] = useState(false);
  const [importMsg, setImportMsg] = useState<{ ok: string; errors: string[] }>({ ok: '', errors: [] });
  const [logs, setLogs] = useState<string[] | null>(null);
  const [rows, setRows] = useState<Record<string, DoctorProviderResult>>({});
  const [testing, setTesting] = useState<Set<string>>(new Set());
  const stop = useRef<AbortController | null>(null);

  // The adapter (and with it the Tauri bridge) is created only when the page opens.
  useEffect(() => {
    if (backend && remote) return;
    let live = true;
    void Promise.all([import('./tauriNetworkBackend'), import('../remote/tauriBackend')]).then(([n, r]) => {
      if (!live) return;
      const rb = new r.TauriRemoteBackend();
      setBackend((b) => b ?? new n.TauriNetworkBackend(undefined, rb));
      setRemote((x) => x ?? rb);
    });
    return () => { live = false; };
  }, [backend, remote]);

  const apply = useCallback((s: NetworkSnapshot) => {
    setSnap(s);
    setStatus(s.xrayStatus);
  }, []);

  const reload = useCallback(async () => {
    if (!backend) return;
    try {
      const s = await backend.getSnapshot();
      apply(s);
      setDraft(s.config);
      setProblem('');
      if (remote) setCfg(await remote.config());
    } catch (e) {
      setProblem(errText(e));
    }
  }, [backend, remote, apply]);

  useEffect(() => { void reload(); }, [reload]);

  // Listeners exist only while this page is open.
  useEffect(() => {
    if (!backend) return;
    let live = true;
    const offs: (() => void)[] = [];
    void backend.subscribeStatus((s) => { if (live) setStatus(s); }).then((off) => (live ? offs.push(off) : off())).catch(() => undefined);
    if (backend.subscribeProgress) void backend.subscribeProgress((p) => { if (live) setProgress(p); }).then((off) => (live ? offs.push(off) : off())).catch(() => undefined);
    return () => { live = false; offs.forEach((f) => f()); stop.current?.abort(); };
  }, [backend]);

  const run = async (name: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(name);
    try {
      await fn();
    } catch (e) {
      setProblem(errText(e));
    } finally {
      setBusy('');
    }
  };

  const dirty = !!snap && (JSON.stringify(draft) !== JSON.stringify(snap.config) || !!pass || !!user || clearAuth);
  const providers: ProviderDef[] = useMemo(() => (cfg?.catalog.providers ?? []).filter((p) => p.id !== 'local'), [cfg]);
  const doctorRows = useMemo(() => (cfg ? buildInitialDoctorRows(cfg, draft).filter((r) => r.providerId !== 'local').map((r) => rows[r.providerId] ?? r) : []), [cfg, draft, rows]);
  const profiles: XrayProfileSummary[] = snap?.profiles ?? [];
  const allowed = snap ? snap.allowed : true;

  const save = (): Promise<void> => run('save', async () => {
    if (!backend) return;
    if (draft.mode === 'manual') {
      const v = validateManualProxy(draft.manualKind, draft.manualHost, draft.manualPort);
      if (!v.ok) { setProblem(v.error ?? 'The proxy address is not valid.'); return; }
    }
    const s = await backend.saveNetwork({ config: draft, manualUsername: user || undefined, manualPassword: pass || undefined, clearManualAuth: clearAuth || undefined });
    apply(s);
    setDraft(s.config);
    setUser(''); setPass(''); setClearAuth(false);
    setProblem('');
    setSaved('Saved.');
    setTimeout(() => setSaved(''), 2500);
  });

  const doImport = (): Promise<void> => run('import', async () => {
    if (!backend) return;
    const kind = classifyInput(text);
    if (kind.kind === 'empty') { setImportMsg({ ok: '', errors: ['Paste a link, a subscription address or a JSON config first.'] }); return; }
    // Clear errors for pasted links are found here, before anything is sent.
    const early = kind.kind === 'links' ? parseSubscriptionText(text) : kind.kind === 'json' ? parseXrayJson(text) : null;
    if (early && early.profiles.length === 0) { setImportMsg({ ok: '', errors: early.errors.length ? early.errors : ['Nothing usable was found.'] }); return; }
    const r = kind.kind === 'url' ? await backend.importXraySubscription(kind.url, viaProxy) : kind.kind === 'json' ? await backend.importXrayJson(undefined, text) : await backend.importXrayLinks(text);
    setImportMsg({ ok: r.profiles.length ? `Imported ${r.profiles.length} profile${r.profiles.length === 1 ? '' : 's'}.` : '', errors: r.errors });
    if (r.profiles.length) setText('');
    await reload();
  });

  const pickAndImportZip = (): Promise<void> => run('zip', async () => {
    if (!backend) return;
    const p = await platformReady;
    const path = await p.dialog.pickFile({ title: 'Import Xray (Xray-windows-64.zip)', filters: [{ name: 'Xray release', extensions: ['zip'] }] });
    if (!path) return;
    await backend.importXrayZip(path);
    notify({ kind: 'info', title: 'Xray imported', timeoutMs: 3000 });
    await reload();
  });

  const openJsonFile = (): Promise<void> => run('file', async () => {
    const p = await platformReady;
    const path = await p.dialog.pickFile({ title: 'Open an Xray / v2rayN JSON config', filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (!path) return;
    const bytes = await p.fs.readBytes(path);
    if (bytes.length > 2 * 1024 * 1024) throw new Error('The file is larger than 2 MB.');
    setText(new TextDecoder().decode(bytes));
  });

  const install = (): Promise<void> => run('install', async () => {
    if (!backend) return;
    setProgress(null);
    await backend.installXray();
    await reload();
  });

  const testProfile = (id: string): Promise<void> => run(`test:${id}`, async () => {
    if (!backend) return;
    const r = await backend.testXrayProfile(id);
    if (!r.ok) notify({ kind: 'warning', title: 'Profile test failed', message: r.error ?? 'No answer', timeoutMs: 6000 });
    await reload();
  });

  const testOne = async (id: string): Promise<void> => {
    if (!backend) return;
    setTesting((t) => new Set(t).add(id));
    try {
      const r = await backend.testDoctorProvider(id);
      setRows((x) => ({ ...x, [id]: r }));
    } catch (e) {
      setProblem(errText(e));
    } finally {
      setTesting((t) => { const n = new Set(t); n.delete(id); return n; });
    }
  };

  const testAllRows = async (): Promise<void> => {
    if (!backend) return;
    stop.current?.abort();
    const ctl = new AbortController();
    stop.current = ctl;
    setBusy('doctor');
    try {
      await backend.testDoctorAll(`d${Date.now().toString(36)}`, (r) => setRows((x) => ({ ...x, [r.providerId]: r })), ctl.signal);
    } catch (e) {
      setProblem(errText(e));
    } finally {
      setBusy('');
    }
  };

  const running = status?.state === 'running';
  const setField = <K extends keyof NetworkConfig>(k: K, v: NetworkConfig[K]): void => setDraft((d) => ({ ...d, [k]: v }));

  if (!backend) return <div className="st-note">Loading…</div>;

  return (
    <div>
      <div className="st-note">Only AI requests use these settings; the rest of the application and of Windows is never routed or changed. With a proxy available, each provider is tried directly first and through the proxy only after a 403 or when it cannot be reached (see the policy per provider below).</div>
      {problem && <div role="alert" style={warn}>{problem}</div>}
      {snap && !allowed && <div style={warn}>{snap.reason ?? 'Network settings are not available here.'}</div>}

      <Section title="Connection">
        {MODES.map((m) => (
          <label key={m.id} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', margin: '4px 0' }}>
            <input type="radio" name="ai-net-mode" checked={draft.mode === m.id} onChange={() => setField('mode', m.id)} aria-label={m.title} />
            <span><b>{m.title}</b><br /><span className="st-note">{m.text}</span></span>
          </label>
        ))}

        {draft.mode === 'system' && snap && (
          <div className="st-note" style={{ marginTop: 4 }}>
            {snap.systemProxy.detected ? `A system proxy is set (${snap.systemProxy.source === 'env' ? 'environment variable' : 'Windows Internet Settings'}).` : 'No system proxy was found: requests go direct.'}
            {' '}<Button onClick={() => void run('detect', async () => { const s = await backend.detectSystemProxy(); setSnap((x) => (x ? { ...x, systemProxy: s } : x)); })}>Check again</Button>
          </div>
        )}

        {draft.mode === 'manual' && (
          <div style={box}>
            <div className="st-toolbar">
              <Select aria-label="Proxy type" value={draft.manualKind} onChange={(v) => setDraft((d) => ({ ...d, manualKind: v as ManualProxyKind, manualPort: v === 'http' && d.manualPort === 10808 ? 10809 : v === 'socks5' && d.manualPort === 10809 ? 10808 : d.manualPort }))} options={[{ value: 'socks5', label: 'SOCKS5' }, { value: 'http', label: 'HTTP' }]} />
              <Input aria-label="Proxy host" value={draft.manualHost} onChange={(e) => setField('manualHost', e.target.value)} style={{ width: 180 }} placeholder="127.0.0.1" />
              <span style={dim}>:</span>
              <Input aria-label="Proxy port" value={String(draft.manualPort || '')} inputMode="numeric" onChange={(e) => setField('manualPort', Number(e.target.value.replace(/\D/g, '')) || 0)} style={{ width: 80 }} placeholder="10808" />
            </div>
            <div className="st-toolbar">
              <Input aria-label="Proxy user name" value={user} onChange={(e) => setUser(e.target.value)} style={{ width: 150 }} placeholder={snap?.hasManualAuth ? 'user (saved)' : 'user name (optional)'} autoComplete="off" />
              <Input aria-label="Proxy password" type="password" value={pass} onChange={(e) => setPass(e.target.value)} style={{ width: 150 }} placeholder={snap?.hasManualAuth ? 'password (saved)' : 'password (optional)'} autoComplete="new-password" />
              {snap?.hasManualAuth && <Checkbox checked={clearAuth} onChange={setClearAuth} label="Remove the saved login" />}
            </div>
            <div className="st-note">{draft.manualKind === 'socks5' ? 'SOCKS5: the server name is sent to the proxy, which resolves it (no DNS leak). ' : ''}The login is encrypted with Windows data protection and is never shown again.</div>
          </div>
        )}

        <div className="st-toolbar">
          <Button variant="primary" disabled={!dirty || busy === 'save' || !allowed} onClick={() => void save()}>Save</Button>
          <Button disabled={!dirty} onClick={() => { if (snap) setDraft(snap.config); setUser(''); setPass(''); setClearAuth(false); }}>Revert</Button>
          {saved && <span role="status" style={dim}>{saved}</span>}
        </div>
      </Section>

      <Section title="Built-in Xray">
        {!snap?.platformSupported && snap && <div style={warn}>Built-in Xray is available on Windows only.</div>}
        <div className="st-note">
          {snap?.xrayBinary.installed
            ? `Xray ${snap.xrayBinary.manual ? '(imported by you)' : snap.xrayBinary.tag} is installed.`
            : `Xray is not installed (official release ${snap?.xrayBinary.tag ?? ''}, ${snap ? mb(snap.xrayBinary.sizeBytes) : ''}, checked with SHA-256). If GitHub is not reachable, download Xray-windows-64.zip another way and use “Import zip…”.`}
        </div>
        <div className="st-toolbar">
          {!snap?.xrayBinary.installed && <Button disabled={!allowed || busy === 'install'} onClick={() => void install()}>Download Xray</Button>}
          {busy === 'install' && <Button onClick={() => void backend.cancelDownload('xray')}>Cancel</Button>}
          <Button disabled={!allowed || !!busy} onClick={() => void pickAndImportZip()}>Import zip…</Button>
        </div>
        {progress && busy === 'install' && (
          <div role="status" style={dim}>
            <progress value={progress.totalBytes ? Math.round((progress.receivedBytes / progress.totalBytes) * 100) : undefined} max={100} aria-label="Xray download" style={{ width: 160 }} /> {progress.message}
          </div>
        )}

        <div className="st-title" style={{ marginTop: 10 }}>Configs</div>
        {profiles.length === 0 && <div className="st-note">No config yet. Paste a link below.</div>}
        {profiles.length > 0 && (
          <table style={{ borderCollapse: 'collapse', fontSize: 'var(--fs-small)', width: '100%' }}>
            <tbody>
              {profiles.map((p) => (
                <tr key={p.id}>
                  <td style={cell}>
                    <label style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                      <input type="radio" name="ai-xray-profile" aria-label={`Use ${p.name}`} checked={draft.xrayActiveProfile === p.id} onChange={() => setField('xrayActiveProfile', p.id)} />
                      <span>{p.name}</span>
                    </label>
                  </td>
                  <td style={{ ...cell, ...dim }}>{p.protocol} · {p.security} · {p.transport}</td>
                  <td style={{ ...cell, ...dim }}>{p.latencyMs !== undefined ? formatLatency(p.latencyMs) : p.lastError ? <span title={p.lastError} style={{ color: 'var(--error)' }}>failed</span> : '—'}</td>
                  <td style={{ ...cell, textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <Button size="sm" disabled={!snap?.xrayBinary.installed || busy === `test:${p.id}`} onClick={() => void testProfile(p.id)} aria-label={`Test ${p.name}`}>Test</Button>{' '}
                    <Button size="sm" variant="danger" onClick={() => void run('delete', async () => { apply(await backend.deleteXrayProfile(p.id)); })} aria-label={`Delete ${p.name}`}>Delete</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}

        <textarea
          aria-label="Link, subscription or JSON"
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={4}
          spellCheck={false}
          placeholder="vless://…  vmess://…  trojan://…  ss://…  (one per line) · a subscription address (https://…) · or an Xray / v2rayN JSON config"
          style={{ width: '100%', marginTop: 8, fontFamily: 'var(--font-mono, monospace)', fontSize: 'var(--fs-small)' }}
        />
        <div className="st-toolbar">
          <Button variant="primary" disabled={!text.trim() || busy === 'import' || !allowed} onClick={() => void doImport()}>Import</Button>
          <Button disabled={!!busy} onClick={() => void openJsonFile()}>Open JSON file…</Button>
          {classifyInput(text).kind === 'url' && <Checkbox checked={viaProxy} onChange={setViaProxy} label="Download the subscription through the current proxy" />}
        </div>
        {importMsg.ok && <div role="status" className="st-note">{importMsg.ok}</div>}
        {importMsg.errors.length > 0 && (
          <ul role="alert" style={{ ...warn, listStyle: 'none', margin: '6px 0' }}>
            {importMsg.errors.slice(0, 8).map((e, i) => <li key={i}>{e}</li>)}
            {importMsg.errors.length > 8 && <li style={dim}>… and {importMsg.errors.length - 8} more</li>}
          </ul>
        )}
        <div className="st-note">Links are encrypted with Windows data protection and never written to a log. Only the first proxy of a JSON file is used; its inbounds and routing are ignored.</div>

        <div className="st-toolbar" style={{ marginTop: 10 }}>
          {running ? (
            <Button disabled={busy === 'stop'} onClick={() => void run('stop', async () => { setStatus(await backend.stopXray()); })}>Stop</Button>
          ) : (
            <Button variant="primary" disabled={!allowed || !snap?.xrayBinary.installed || !draft.xrayActiveProfile || busy === 'start'} onClick={() => void run('start', async () => { setStatus(await backend.startXray(draft.xrayActiveProfile)); })}>Start</Button>
          )}
          <span role="status" style={dim}>
            {status?.state === 'running' ? `Running on 127.0.0.1:${status.port ?? '?'}${status.profileName ? ` · ${status.profileName}` : ''}` : status?.state === 'starting' ? 'Starting…' : status?.state === 'failed' ? `Failed: ${status.error ?? status.message ?? 'unknown error'}` : 'Stopped'}
          </span>
        </div>
        <Checkbox checked={!!draft.xrayAutoStart} onChange={(v) => setField('xrayAutoStart', v)} label="Start Xray with the first request that needs the proxy (otherwise only the Start button does)" />
        <div className="st-toolbar">
          <Button onClick={() => void run('logs', async () => { setLogs(await backend.getXrayLogs()); })}>{logs ? 'Refresh log' : 'Show log'}</Button>
          {logs && <Button onClick={() => void run('logs', async () => { await backend.clearXrayLogs(); setLogs([]); })}>Clear log</Button>}
          {logs && <Button onClick={() => setLogs(null)}>Hide</Button>}
        </div>
        {logs && <pre aria-label="Xray log" style={{ maxHeight: 180, overflow: 'auto', fontSize: 'var(--fs-small)', border: '1px solid var(--border)', padding: 6 }}>{logs.length ? logs.join('\n') : 'The log is empty.'}</pre>}
      </Section>

      <Section title="Routing per provider">
        <div className="st-note">Auto: direct first, then the proxy after a 403 or a failed connection (kept for 6 hours while it works). Always proxy: never direct. Never proxy: never through the proxy. A server on this computer or the local network is never proxied.</div>
        <table style={{ borderCollapse: 'collapse', fontSize: 'var(--fs-small)', width: '100%' }}>
          <tbody>
            {providers.map((p) => (
              <tr key={p.id}>
                <td style={cell}>{p.name ?? p.id}{p.enabled ? '' : <span style={dim}> (off)</span>}</td>
                <td style={cell}>
                  <Select aria-label={`Routing for ${p.name ?? p.id}`} value={draft.providerPolicies[p.id] ?? 'auto'} options={POLICIES} onChange={(v) => setDraft((d) => ({ ...d, providerPolicies: { ...d.providerPolicies, [p.id]: v as ProviderProxyPolicy } }))} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {providers.length === 0 && <div className="st-note">No providers.</div>}
        <div className="st-toolbar"><Button variant="primary" disabled={!dirty || busy === 'save' || !allowed} onClick={() => void save()}>Save</Button></div>
      </Section>

      <Section title="Connection Doctor">
        <div className="st-note">Sends one model-list request per provider, direct and through the proxy, and says what is wrong. Only providers you switched on are contacted. Prompts are never sent.</div>
        <div className="st-toolbar">
          <Button variant="primary" disabled={!cfg || busy === 'doctor'} onClick={() => void testAllRows()}>Test all</Button>
          {busy === 'doctor' && <Button onClick={() => stop.current?.abort()}>Stop</Button>}
        </div>
        <table style={{ borderCollapse: 'collapse', fontSize: 'var(--fs-small)', width: '100%' }}>
          <thead>
            <tr style={{ textAlign: 'left', ...dim }}><th style={cell}>Provider</th><th style={cell}>Direct</th><th style={cell}>Via proxy</th><th style={cell}>Result</th><th style={cell} /></tr>
          </thead>
          <tbody>
            {doctorRows.map((r) => (
              <tr key={r.providerId}>
                <td style={cell}>{r.providerName}</td>
                <td style={cell}><Leg leg={r.direct} /></td>
                <td style={cell}><Leg leg={r.proxy} /></td>
                <td style={cell}>
                  <b style={{ color: OUTCOME_COLOR[r.outcome] }}>{outcomeLabel(r.outcome, r.direct.httpStatus)}</b>
                  <div style={dim}>{r.fixHint}</div>
                  {r.signup && (r.outcome === 'needs-key' || r.outcome === 'bad-key') && <div style={dim}>{r.signup}</div>}
                </td>
                <td style={{ ...cell, textAlign: 'right' }}>
                  <Button size="sm" disabled={testing.has(r.providerId) || busy === 'doctor'} onClick={() => void testOne(r.providerId)} aria-label={`Test ${r.providerName}`}>{testing.has(r.providerId) ? 'Testing…' : 'Test'}</Button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>
    </div>
  );
}
