/** The built-in Xray part of AI ▸ Network: install, import servers, choose, test, start / stop, log. */
import { useState } from 'react';
import { Button } from '@/ui/Button';
import { networkChanged } from '../remote/route';
import type { ImportResult, NetStatus, NetworkBackend } from './types';

export const errorText = (e: unknown): string => String(e instanceof Error ? e.message : e);

const mb = (n: number): string => (n / 1_048_576).toFixed(1);

export function ServersSection({ backend, status, refresh }: { backend: NetworkBackend; status: NetStatus; refresh(): Promise<void> }) {
  const [links, setLinks] = useState('');
  const [sub, setSub] = useState({ name: '', url: '' });
  const [busy, setBusy] = useState('');
  const [message, setMessage] = useState<{ text: string; bad: boolean; details: string[] } | null>(null);
  const [progress, setProgress] = useState<[number, number] | null>(null);
  const [delay, setDelay] = useState<Record<string, string>>({});
  const [log, setLog] = useState<string[] | null>(null);
  const { xray, profiles, subscriptions, active } = status;

  /** One action at a time; its error is shown here. */
  const run = async (name: string, op: () => Promise<void>): Promise<void> => {
    setBusy(name);
    setMessage(null);
    try {
      await op();
    } catch (e) {
      setMessage({ text: errorText(e), bad: true, details: [] });
    }
    setBusy('');
    setProgress(null);
    networkChanged();
    await refresh();
  };

  const imported = (r: ImportResult): void =>
    setMessage({
      text: `${r.added} server${r.added === 1 ? '' : 's'} added.${r.errors.length ? ` ${r.errors.length} entries were skipped:` : ''}`,
      bad: false,
      details: r.errors.slice(0, 10),
    });

  const install = (zip: boolean): Promise<void> =>
    run('install', async () => {
      const path = zip ? await backend.pickFile(`Import ${xray.asset} (${xray.tag})`, 'ZIP archive', ['zip']) : null;
      if (zip && !path) return;
      await backend.install(path, (a, b) => setProgress([a, b]));
    });

  const test = async (ids: string[]): Promise<void> => {
    setBusy('latency');
    for (const id of ids) {
      setDelay((d) => ({ ...d, [id]: '…' }));
      try {
        const ms = await backend.latency(id);
        setDelay((d) => ({ ...d, [id]: `${ms} ms` }));
      } catch (e) {
        setDelay((d) => ({ ...d, [id]: errorText(e) }));
      }
    }
    setBusy('');
  };

  return (
    <section className="net-xray" aria-label="Built-in Xray">
      <div className="net-line">
        <strong>Xray-core {xray.tag}</strong>
        <span className="st-note">{xray.installed ? 'Installed in data/tools/xray.' : 'Not installed (official release, about 17 MB, verified by SHA-256).'}</span>
        {!xray.installed && (
          <>
            <Button variant="primary" loading={busy === 'install'} disabled={!!busy} onClick={() => void install(false)}>Download</Button>
            <Button disabled={!!busy} onClick={() => void install(true)}>Import ZIP…</Button>
            {busy === 'install' && <Button variant="ghost" onClick={() => void backend.cancelInstall()}>Cancel</Button>}
          </>
        )}
        {progress && <span className="st-note">{mb(progress[0])} / {mb(progress[1])} MB</span>}
      </div>

      {xray.installed && (
        <div className="net-line">
          <span role="status">{xray.status.running ? `Running on 127.0.0.1:${xray.status.port}` : 'Stopped (starts by itself when a request needs it)'}</span>
          {xray.status.running
            ? <Button disabled={!!busy} onClick={() => void run('stop', () => backend.stop())}>Stop</Button>
            : <Button disabled={!!busy || !active} loading={busy === 'start'} onClick={() => void run('start', () => backend.start())}>Start</Button>}
          <Button variant="ghost" onClick={() => void backend.log().then(setLog).catch((e) => setMessage({ text: errorText(e), bad: true, details: [] }))}>Show log</Button>
          {xray.status.error && <span className="net-error">{xray.status.error}</span>}
        </div>
      )}
      {log && <pre className="net-log" dir="ltr">{log.length ? log.join('\n') : 'The log is empty.'}</pre>}

      {status.storeError && <div className="net-error" role="alert">{status.storeError}</div>}
      <textarea
        aria-label="Server links or Xray JSON"
        placeholder="Paste vless://, vmess://, trojan:// or ss:// links (one per line), a base64 list, or Xray JSON"
        value={links}
        onChange={(e) => setLinks(e.target.value)}
        rows={3}
        dir="ltr"
        spellCheck={false}
        autoComplete="off"
      />
      <div className="net-line">
        <Button
          variant="primary"
          disabled={!!busy || !links.trim()}
          onClick={() => void run('import', async () => { imported(await backend.importText(links)); setLinks(''); })}
        >
          Add Servers
        </Button>
        <Button
          disabled={!!busy}
          onClick={() => void run('import', async () => {
            const path = await backend.pickFile('Import an Xray configuration or a list of links', 'JSON or text', ['json', 'txt']);
            if (path) imported(await backend.importFile(path));
          })}
        >
          Import File…
        </Button>
      </div>
      <form
        className="net-line"
        onSubmit={(e) => {
          e.preventDefault();
          if (sub.url.trim()) void run('subscription', async () => { imported(await backend.subscription({ name: sub.name, url: sub.url.trim() })); setSub({ name: '', url: '' }); });
        }}
      >
        <input aria-label="Subscription name" placeholder="Name (optional)" value={sub.name} onChange={(e) => setSub({ ...sub, name: e.target.value })} dir="auto" />
        {/* A subscription address is a secret: it is not shown again after it was added. */}
        <input aria-label="Subscription address" className="net-grow" type="password" placeholder="https:// subscription address" value={sub.url} onChange={(e) => setSub({ ...sub, url: e.target.value })} autoComplete="off" />
        <Button type="submit" disabled={!!busy || !sub.url.trim()} loading={busy === 'subscription'}>Add Subscription</Button>
      </form>
      {message && (
        <div className={message.bad ? 'net-error' : 'st-note'} role={message.bad ? 'alert' : 'status'}>
          {message.text}
          {message.details.map((d, i) => <div key={i}>{d}</div>)}
        </div>
      )}

      {subscriptions.map((s) => (
        <div className="net-line" key={s.id}>
          <span dir="auto">{s.name}</span>
          <span className="st-note">{profiles.filter((p) => p.subscription === s.id).length} servers</span>
          <Button size="sm" disabled={!!busy} onClick={() => void run('subscription', async () => imported(await backend.subscription({ id: s.id })))}>Refresh</Button>
          <Button size="sm" variant="ghost" disabled={!!busy} aria-label={`Remove subscription ${s.name}`} onClick={() => void run('remove', () => backend.remove('subscription', s.id))}>Remove</Button>
        </div>
      ))}

      {profiles.length > 0 && (
        <>
          <div className="net-line">
            <strong>Servers</strong>
            <Button size="sm" disabled={!!busy || !xray.installed} loading={busy === 'latency'} onClick={() => void test(profiles.map((p) => p.id))}>Test All Latencies</Button>
          </div>
          <div className="net-servers">
            <table className="st-table">
              <thead><tr><th>Use</th><th>Name</th><th>Type</th><th>Address</th><th>Latency</th><th /></tr></thead>
              <tbody>
                {profiles.map((p) => (
                  <tr key={p.id}>
                    <td><input type="radio" name="ai-xray-server" aria-label={`Use ${p.name}`} checked={p.id === active} disabled={!!busy} onChange={() => void run('select', () => backend.select(p.id))} /></td>
                    <td dir="auto" title={p.warnings.join('\n')}>{p.name}{p.warnings.length > 0 && <span className="net-warn"> ⚠</span>}</td>
                    <td>{[p.protocol, p.network, p.security === 'none' ? '' : p.security].filter(Boolean).join(' · ')}</td>
                    <td dir="ltr">{p.address}:{p.port}</td>
                    <td className="st-note">{delay[p.id] ?? ''}</td>
                    <td className="net-actions">
                      <Button size="sm" aria-label={`Test latency of ${p.name}`} disabled={!!busy || !xray.installed} onClick={() => void test([p.id])}>Latency</Button>
                      <Button size="sm" variant="ghost" aria-label={`Remove ${p.name}`} disabled={!!busy} onClick={() => void run('remove', () => backend.remove('server', p.id))}>Remove</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}
