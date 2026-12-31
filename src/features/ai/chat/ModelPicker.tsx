/** Auto + the models of the enabled providers, grouped, searchable, with what is known about their quota. */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Candidate } from '../remote';
import { normalizeSearch } from './bidi';
import { chatServices } from './services';

interface Entry { id: string; provider: string; group: string; model: string; quota: string }

async function describe(c: Candidate): Promise<string> {
  const u = await chatServices().ai().router.usageOf(c);
  const parts: string[] = [];
  if (u.parked) parts.push(`paused until ${new Date(u.parked.until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
  if (u.requestsPerDay) parts.push(`${u.requestsToday}/${u.requestsPerDay} today`);
  else if (u.requestsToday) parts.push(`${u.requestsToday} today`);
  if (u.tokensPerDay) parts.push(`${Math.round(u.tokensToday / 1000)}k/${Math.round(u.tokensPerDay / 1000)}k tok`);
  return parts.join(' · ');
}

async function loadEntries(signal: AbortSignal): Promise<Entry[]> {
  const list = await chatServices().ai().router.chain(signal);
  return Promise.all(list.map(async (c) => ({ id: `${c.provider}/${c.model}`, provider: c.provider, group: c.def.name ?? c.provider, model: c.model, quota: await describe(c).catch(() => '') })));
}

export function ModelPicker({ value, onPick, onClose }: { value: string; onPick(model: string): void; onClose(): void }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [unusable, setUnusable] = useState<string[]>([]);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const ctl = new AbortController();
    loadEntries(ctl.signal).then(
      (e) => {
        if (ctl.signal.aborted) return;
        setEntries(e);
        const status = chatServices().ai().router.status;
        setUnusable([...(status ?? [])].filter(([, s]) => s.state !== 'ok' && s.state !== 'disabled').map(([id, s]) => `${id}: ${s.state.replace('-', ' ')}`));
      },
      (e: unknown) => { if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : String(e)); },
    );
    return () => ctl.abort();
  }, []);

  const groups = useMemo(() => {
    const q = normalizeSearch(query);
    const out = new Map<string, Entry[]>();
    for (const e of entries ?? []) {
      if (q && !normalizeSearch(`${e.group} ${e.model}`).includes(q)) continue;
      out.set(e.group, [...(out.get(e.group) ?? []), e]);
    }
    return [...out];
  }, [entries, query]);

  const pick = (id: string): void => { onPick(id); onClose(); };

  return (
    <div
      ref={root} className="chat-popup chat-models" role="dialog" aria-label="Choose model"
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}
      onBlur={(e) => { if (!root.current?.contains(e.relatedTarget as Node | null)) onClose(); }}
    >
      <input className="chat-input" autoFocus placeholder="Search models" aria-label="Search models" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="chat-popup-list">
        <button type="button" className="chat-option" aria-current={value === 'auto'} onClick={() => pick('auto')}>
          <span>Auto</span><span className="chat-meta">Best available, switches on failure</span>
        </button>
        {error && <div className="chat-meta chat-pad">{error}</div>}
        {!entries && !error && <div className="chat-meta chat-pad">Loading models…</div>}
        {entries && !groups.length && <div className="chat-meta chat-pad">No models. Switch on a provider first.</div>}
        {groups.map(([group, list]) => (
          <div key={group} role="group" aria-label={group}>
            <div className="chat-group">{group}</div>
            {list.map((e) => (
              <button key={e.id} type="button" className="chat-option" aria-current={value === e.id} onClick={() => pick(e.id)}>
                <span dir="ltr">{e.model}</span><span className="chat-meta">{e.quota}</span>
              </button>
            ))}
          </div>
        ))}
        {unusable.map((line) => <div key={line} className="chat-meta chat-pad" dir="ltr">{line}</div>)}
      </div>
    </div>
  );
}
