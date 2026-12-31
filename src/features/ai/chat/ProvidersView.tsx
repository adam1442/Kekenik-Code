/**
 * First use and provider management. A provider is used only after the user switched it on here, having been told that
 * code leaves the computer and shown the provider's privacy policy. Keys are write-only.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { openSettings } from '@/features/settings/dialogStore';
import { Button } from '@/ui/Button';
import type { ProviderDef, ProviderStatus, RemoteConfig } from '../remote';
import { chatServices } from './services';

const STATUS: Record<ProviderStatus['state'], string> = {
  ok: 'Working', 'needs-key': 'Needs a key', 'bad-key': 'The key was rejected', blocked: 'Blocked from your location',
  unreachable: 'Cannot be reached', disabled: 'Switched off',
};

function ProviderRow({ def, secret, accepted, onChange, onLink }: { def: ProviderDef; secret: string; accepted: boolean; onChange(): Promise<void>; onLink(url: string): void }) {
  const [key, setKey] = useState('');
  const [params, setParams] = useState<Record<string, string>>(def.params ?? {});
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const ctl = useRef<AbortController | null>(null);
  useEffect(() => () => ctl.current?.abort(), []);
  const name = def.name ?? def.id;
  const remote = def.id !== 'local';
  const on = !!def.enabled && (!remote || accepted);

  const act = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setStatus('');
    try {
      await fn();
      await onChange();
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (next: boolean): Promise<void> => act(async () => {
    const s = chatServices();
    const list = await s.consent();
    await s.setConsent(next ? [...new Set([...list, def.id])] : list.filter((x) => x !== def.id));
    await s.ai().setProvider({ id: def.id, enabled: next });
  });

  const test = (): Promise<void> => act(async () => {
    ctl.current?.abort();
    ctl.current = new AbortController();
    const r = await chatServices().ai().check(def.id, ctl.current.signal);
    setStatus(`${STATUS[r.state]}${r.state === 'ok' ? `: ${r.models} models` : r.detail ? `: ${r.detail}` : ''}`);
  });

  return (
    <section className="chat-provider" aria-label={name}>
      <label className="chat-provider-head">
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
        <strong>{name}</strong>
        <span className="chat-meta">{def.keyless ? 'no key needed' : secret === 'set' ? 'key saved' : remote ? 'needs a key' : 'on this PC'}</span>
      </label>
      {def.note && <div className="chat-meta">{def.note}</div>}
      {remote && (
        <div className="chat-links">
          {def.privacy
            ? <button type="button" className="chat-link" title={def.privacy} onClick={() => onLink(def.privacy!)}>Privacy policy</button>
            : <span className="chat-meta">No privacy policy listed{def.baseUrl ? ` for ${def.baseUrl}` : ''}</span>}
          {def.signup && <button type="button" className="chat-link" title={def.signup} onClick={() => onLink(def.signup!)}>Get a key</button>}
        </div>
      )}
      {(def.needs ?? []).map((n) => (
        <div className="chat-row" key={n}>
          <input className="chat-input" dir="ltr" placeholder={n} aria-label={`${name} ${n}`} value={params[n] ?? ''} onChange={(e) => setParams({ ...params, [n]: e.target.value })} />
          <Button size="sm" disabled={busy || !params[n]} onClick={() => void act(() => chatServices().ai().setProvider({ id: def.id, params }))}>Save</Button>
        </div>
      ))}
      {remote && !def.keyless && (
        <div className="chat-row">
          <input
            className="chat-input" type="password" dir="ltr" autoComplete="off" placeholder={secret === 'set' ? 'Replace the saved key' : 'API key'}
            aria-label={`${name} API key`} value={key} onChange={(e) => setKey(e.target.value)}
          />
          <Button size="sm" disabled={busy || !key.trim()} onClick={() => void act(async () => { await chatServices().ai().setKey(def.id, key.trim()); setKey(''); })}>Save key</Button>
          {secret !== 'none' && <Button size="sm" disabled={busy} onClick={() => void act(() => chatServices().ai().deleteKey(def.id))}>Remove</Button>}
        </div>
      )}
      {(secret === 'unreadable' || secret === 'otherAddress') && <div className="chat-warn">The saved key cannot be used here. Enter it again.</div>}
      {def.enabled && !on && (
        <div className="chat-warn">
          Switched on in providers.json but not accepted yet: tick it to accept, or
          <Button size="sm" disabled={busy} onClick={() => void toggle(false)}>Switch off</Button>
        </div>
      )}
      <div className="chat-row">
        {on && <Button size="sm" disabled={busy} onClick={() => void test()}>Test</Button>}
        {status && <span className="chat-meta" role="status">{status}</span>}
      </div>
    </section>
  );
}

export function ProvidersView({ onDone, onLink }: { onDone(): void; onLink(url: string): void }) {
  const [data, setData] = useState<{ cfg: RemoteConfig; accepted: string[] } | null>(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    try {
      const [cfg, accepted] = await Promise.all([chatServices().ai().config(), chatServices().consent()]);
      setData({ cfg, accepted });
      setError('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const enabled = data?.cfg.catalog.providers.filter((p) => p.enabled) ?? [];
  // Every provider that is on must be accepted: Auto may pick any of them.
  const ready = enabled.length > 0 && enabled.every((p) => p.id === 'local' || data!.accepted.includes(p.id));
  return (
    <div className="chat-providers">
      <div className="chat-consent" role="note">
        <strong>Your code is sent to third parties.</strong> Messages, and any file or selection you attach, go to the provider that
        answers. Free services may store them or train on them. Nothing is sent until you switch a provider on below; read its
        privacy policy first. With Auto, any switched-on provider may answer.
        <p dir="rtl" lang="fa">متن گفتگو و کدهایی که پیوست می‌کنید به سرویسِ شخص ثالثی که پاسخ می‌دهد فرستاده می‌شود. پیش از روشن‌کردن هر سرویس، سیاست حریم خصوصی آن را بخوانید.</p>
      </div>
      {error && <div className="chat-warn" role="alert">{error}</div>}
      {!data && !error && <div className="chat-meta chat-pad">Loading providers…</div>}
      {data?.cfg.catalog.providers.map((p) => (
        <ProviderRow key={p.id} def={p} secret={data.cfg.secrets[p.id] ?? 'none'} accepted={data.accepted.includes(p.id)} onChange={load} onLink={onLink} />
      ))}
      <div className="chat-row chat-pad">
        <Button variant="primary" disabled={!ready} onClick={onDone}>Start chatting</Button>
        <Button onClick={() => openSettings('AI ▸ Providers')}>All provider settings</Button>
        <Button onClick={() => openSettings('AI ▸ Network')}>Network settings</Button>
      </div>
    </div>
  );
}
