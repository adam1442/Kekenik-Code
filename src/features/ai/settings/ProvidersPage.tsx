/** Settings ▸ AI ▸ Providers. Loaded only when opened. Keys are write-only: nothing here can read one back. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { openSettings } from '@/features/settings/dialogStore';
import { useSettings } from '@/state/settings.store';
import { Button } from '@/ui/Button';
import { downloadText, pickTextFile } from '@/ui/fileTransfer';
import { chatServices } from '../chat/services';
import { aiEnabled } from '../general';
import { capsOf, LIMIT_KEYS, limitsFor } from '../remote/catalog';
import type { ProviderStatus } from '../remote/router';
import type { ProviderDef, RemoteConfig } from '../remote/types';
import { mergeUser, readSettingsFile, settingsFile } from '../usage/export';
import './ai-settings.css';

const STATUS: Record<ProviderStatus['state'], string> = {
  ok: 'Working', 'needs-key': 'Needs a key', 'bad-key': 'The key was rejected', blocked: 'Blocked from your location',
  unreachable: 'Cannot be reached', disabled: 'Switched off',
};
const CAP_LABEL = { rpm: 'Requests / min', rph: 'Requests / hour', rpd: 'Requests / day', tpm: 'Tokens / min', tpd: 'Tokens / day' } as const;
const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface RowProps { def: ProviderDef; secret: string; accepted: boolean; off: boolean; onChange(): Promise<void>; open(url: string): void }

function Provider({ def, secret, accepted, off, onChange, open }: RowProps) {
  const [key, setKey] = useState('');
  const [params, setParams] = useState<Record<string, string>>(def.params ?? {});
  const [caps, setCaps] = useState<Record<string, string>>(() => Object.fromEntries(Object.entries(capsOf(def)).map(([k, v]) => [k, String(v)])));
  const [status, setStatus] = useState('');
  const [models, setModels] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const ctl = useRef<AbortController | null>(null);
  useEffect(() => () => ctl.current?.abort(), []);
  const name = def.name ?? def.id;
  const remote = def.id !== 'local';
  const on = !!def.enabled && (!remote || accepted);
  const catalog = limitsFor({ ...def, cap: undefined }, '');

  const act = async (fn: () => Promise<void>): Promise<void> => {
    setBusy(true);
    setStatus('');
    try {
      await fn();
      await onChange();
    } catch (e) {
      setStatus(message(e));
    } finally {
      setBusy(false);
    }
  };
  const signal = (): AbortSignal => {
    ctl.current?.abort();
    ctl.current = new AbortController();
    return ctl.current.signal;
  };
  const toggle = (next: boolean): Promise<void> => act(async () => {
    const s = chatServices();
    const list = await s.consent();
    await s.setConsent(next ? [...new Set([...list, def.id])] : list.filter((x) => x !== def.id));
    await s.ai().setProvider({ id: def.id, enabled: next });
  });
  const test = (): Promise<void> => act(async () => {
    const r = await chatServices().ai().check(def.id, signal());
    setStatus(`${STATUS[r.state]}${r.state === 'ok' ? `: ${r.models} models` : r.detail ? `: ${r.detail}` : ''}`);
  });
  const list = (): Promise<void> => act(async () => {
    const chain = await chatServices().ai().router.chain(signal());
    setModels(chain.filter((c) => c.provider === def.id).map((c) => c.model));
  });
  const saveCaps = (): Promise<void> => act(async () => {
    const cap = Object.fromEntries(LIMIT_KEYS.flatMap((k) => {
      const n = Number(caps[k]);
      return Number.isInteger(n) && n > 0 ? [[k, n]] : [];
    }));
    await chatServices().ai().setProvider({ id: def.id, cap });
  });

  return (
    <section className="ai-card" aria-label={name}>
      <label className="ai-row">
        <input type="checkbox" checked={on} disabled={busy} onChange={(e) => void toggle(e.target.checked)} />
        <strong>{name}</strong>
        <span className="st-note">{def.keyless ? 'no key needed' : secret === 'set' ? 'key saved' : remote ? 'needs a key' : 'on this PC'}</span>
      </label>
      {def.note && <div className="st-note">{def.note}</div>}
      {remote && (
        <div className="ai-row">
          {def.signup && <Button size="sm" onClick={() => open(def.signup!)}>Get a key</Button>}
          {def.privacy && <span className="st-note">{def.privacy}</span>}
        </div>
      )}
      {(def.needs ?? []).map((p) => (
        <div className="ai-row" key={p}>
          <input type="text" aria-label={`${name} ${p}`} placeholder={p} value={params[p] ?? ''} onChange={(e) => setParams({ ...params, [p]: e.target.value })} />
          <Button size="sm" disabled={busy} onClick={() => void act(() => chatServices().ai().setProvider({ id: def.id, params }))}>Save</Button>
        </div>
      ))}
      {remote && (
        <div className="ai-row">
          <input
            type="password" autoComplete="off" spellCheck={false} aria-label={`${name} API key`}
            placeholder={secret === 'set' ? '•••••••••••• (saved)' : 'API key'} value={key} onChange={(e) => setKey(e.target.value)}
          />
          <Button size="sm" disabled={busy || !key.trim()} onClick={() => void act(async () => { await chatServices().ai().setKey(def.id, key.trim()); setKey(''); })}>Save key</Button>
          {secret !== 'none' && <Button size="sm" disabled={busy} onClick={() => void act(() => chatServices().ai().deleteKey(def.id))}>Remove key</Button>}
        </div>
      )}
      {(secret === 'unreadable' || secret === 'otherAddress') && <div className="ai-near">The saved key cannot be used here. Enter it again.</div>}
      <div className="ai-row">
        {on && <Button size="sm" disabled={busy || off} onClick={() => void test()}>Test</Button>}
        {on && <Button size="sm" disabled={busy || off} onClick={() => void list()}>Models</Button>}
        {def.custom && <Button size="sm" disabled={busy} onClick={() => void act(() => chatServices().ai().removeProvider(def.id))}>Remove provider</Button>}
        {status && <span className="st-note" role="status">{status}</span>}
      </div>
      {models && (models.length ? <ul className="ai-models" aria-label={`${name} models`}>{models.map((m) => <li key={m}>{m}</li>)}</ul> : <div className="st-note">No usable models.</div>)}
      <details>
        <summary>Manual limits</summary>
        <div className="ai-row ai-caps">
          {LIMIT_KEYS.map((k) => (
            <label key={k}>
              <div className="st-note">{CAP_LABEL[k]}</div>
              <input type="number" min={0} aria-label={`${name} ${CAP_LABEL[k]}`} placeholder={catalog[k] ? String(catalog[k]) : 'none'} value={caps[k] ?? ''} onChange={(e) => setCaps({ ...caps, [k]: e.target.value })} />
            </label>
          ))}
          <Button size="sm" disabled={busy} onClick={() => void saveCaps()}>Save limits</Button>
        </div>
        <div className="st-note">Empty = the catalog value. A rate-limit answer from the service always wins.</div>
      </details>
    </section>
  );
}

/** Drag with pointer events: HTML5 drag and drop does not work in the WebView while Tauri handles file drops. */
function Order({ ids, names, onSave, onReset }: { ids: string[]; names: Record<string, string>; onSave(order: string[]): void; onReset?: () => void }) {
  const [order, setOrder] = useState(ids);
  const [drag, setDrag] = useState<string | null>(null);
  const latest = useRef(order);
  latest.current = order;
  useEffect(() => setOrder(ids), [ids.join()]); // eslint-disable-line react-hooks/exhaustive-deps
  const move = (id: string, to: number): string[] => {
    const next = latest.current.filter((x) => x !== id);
    next.splice(Math.max(0, Math.min(to, next.length)), 0, id);
    latest.current = next;
    setOrder(next);
    return next;
  };
  useEffect(() => {
    if (!drag) return;
    const up = (): void => { setDrag(null); if (latest.current.join() !== ids.join()) onSave(latest.current); };
    window.addEventListener('pointerup', up, { once: true });
    return () => window.removeEventListener('pointerup', up);
  }, [drag]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <ol className="ai-order" aria-label="Auto priority">
        {order.map((id, i) => (
          <li key={id} className={drag === id ? 'dragging' : ''} onPointerEnter={() => { if (drag && drag !== id) move(drag, i); }}>
            <span className="ai-handle" title="Drag to reorder" onPointerDown={(e) => { e.preventDefault(); setDrag(id); }}>⠿</span>
            <span style={{ flex: 1 }}>{i + 1}. {names[id] ?? id}</span>
            <Button size="sm" aria-label={`Move ${names[id] ?? id} up`} disabled={i === 0} onClick={() => onSave(move(id, i - 1))}>↑</Button>
            <Button size="sm" aria-label={`Move ${names[id] ?? id} down`} disabled={i === order.length - 1} onClick={() => onSave(move(id, i + 1))}>↓</Button>
          </li>
        ))}
      </ol>
      {onReset && <Button size="sm" onClick={onReset}>Use the model ranking instead</Button>}
    </>
  );
}

function AddProvider({ taken, onAdd }: { taken: string[]; onAdd(p: ProviderDef): void }) {
  const [id, setId] = useState('');
  const [url, setUrl] = useState('');
  const [models, setModels] = useState('');
  const valid = /^[a-z0-9_-]{1,40}$/.test(id) && !taken.includes(id) && /^https?:\/\/\S+$/.test(url);
  return (
    <div className="ai-row">
      <input type="text" aria-label="New provider id" placeholder="id (a-z, 0-9)" value={id} onChange={(e) => setId(e.target.value)} />
      <input type="text" aria-label="New provider address" placeholder="https://host/v1" value={url} onChange={(e) => setUrl(e.target.value)} />
      <input type="text" aria-label="New provider models" placeholder="models, comma separated (optional)" value={models} onChange={(e) => setModels(e.target.value)} />
      <Button size="sm" disabled={!valid} onClick={() => {
        const list = models.split(',').map((m) => m.trim()).filter(Boolean);
        onAdd({ id, baseUrl: url.trim(), ...(list.length ? { models: list } : {}) });
        setId(''); setUrl(''); setModels('');
      }}>Add server</Button>
    </div>
  );
}

export default function ProvidersPage() {
  const off = !useSettings((s) => aiEnabled(s.values));
  const [data, setData] = useState<{ cfg: RemoteConfig; accepted: string[] } | null>(null);
  const [note, setNote] = useState('');
  const load = useCallback(async () => {
    try {
      const [cfg, accepted] = await Promise.all([chatServices().ai().config(), chatServices().consent()]);
      setData({ cfg, accepted });
    } catch (e) {
      setNote(message(e));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>): Promise<void> => {
    setNote('');
    try {
      await fn();
    } catch (e) {
      setNote(message(e));
    }
    await load();
  };
  const open = (url: string): void => void chatServices().openExternal(url).catch((e) => setNote(message(e)));

  if (!data) return <div className="st-note">{note || 'Loading…'}</div>;
  const defs = data.cfg.catalog.providers;
  const names = Object.fromEntries(defs.map((d) => [d.id, d.name ?? d.id]));
  const saved = data.cfg.user.order ?? [];
  const at = (id: string): number => { const i = saved.indexOf(id); return i < 0 ? saved.length : i; };
  const ids = defs.filter((d) => d.enabled).map((d) => d.id).sort((a, b) => at(a) - at(b));
  const saveOrder = (order: string[] | undefined): void => void run(() => chatServices().ai().saveUser((u) => ({ ...u, order })));

  const exportFile = (): void => downloadText('kekenik-ai-settings.json', settingsFile(data.cfg.user, useSettings.getState().values));
  const importFile = (): void => pickTextFile('.json,application/json', (text) => void run(async () => {
    const s = chatServices();
    const file = readSettingsFile(text, await s.consent(), Object.fromEntries(defs.map((d) => [d.id, d.baseUrl])));
    await s.ai().saveUser((u) => mergeUser(u, file.user));
    if (file.revoked.length) await s.setConsent((await s.consent()).filter((id) => !file.revoked.includes(id)));
    for (const [k, v] of Object.entries(file.preferences)) useSettings.getState().setValue(k, v);
    setNote('Settings imported. API keys are never in the file; tick a new provider to accept and use it.');
  }));

  return (
    <div className="ai-set">
      <div className="ai-card" role="note">
        <div><strong>Your code is sent to third parties.</strong> Messages and attached files go to the provider that answers, and free services may store them or train on them. Nothing is sent until you switch a provider on.</div>
        <div dir="rtl" lang="fa">متن گفتگو و کدهای پیوست‌شده به سرویسِ شخص ثالثی که پاسخ می‌دهد فرستاده می‌شود. پیش از روشن‌کردن هر سرویس، سیاست حریم خصوصی آن را بخوانید.</div>
      </div>
      {off && <div className="ai-near">AI features are turned off: nothing is sent and tests are unavailable.</div>}
      <div className="ai-row">
        <Button size="sm" onClick={exportFile}>Export settings…</Button>
        <Button size="sm" onClick={importFile}>Import settings…</Button>
        <Button size="sm" onClick={() => openSettings('AI ▸ Network')}>Network settings</Button>
        <Button size="sm" onClick={() => openSettings('AI ▸ Usage')}>Usage</Button>
      </div>
      {note && <div role="status">{note}</div>}
      <h3>Auto priority</h3>
      {ids.length ? (
        <Order ids={ids} names={names} onSave={saveOrder} onReset={saved.length ? () => saveOrder(undefined) : undefined} />
      ) : <div className="st-note">Switch on a provider first.</div>}
      {!saved.length && ids.length > 1 && <div className="st-note">Now: the best ranked model comes first, whatever its provider. Reorder to put providers first.</div>}
      <h3>Providers</h3>
      {defs.map((d) => <Provider key={`${d.id}:${JSON.stringify([d.cap, d.params])}`} def={d} off={off} secret={data.cfg.secrets[d.id] ?? 'none'} accepted={data.accepted.includes(d.id)} onChange={load} open={open} />)}
      <h3>Your own server (OpenAI compatible)</h3>
      <AddProvider taken={defs.map((d) => d.id)} onAdd={(p) => void run(() => chatServices().ai().setProvider(p))} />
    </div>
  );
}
