/** Settings ▸ AI ▸ Usage. Reads the ledger and the counters when opened or refreshed; no timer. */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { openSettings } from '@/features/settings/dialogStore';
import { useWorkspace } from '@/state/workspace.store';
import { Button } from '@/ui/Button';
import { downloadText } from '@/ui/fileTransfer';
import { chatServices } from '../chat/services';
import { workspaceKey } from '../chat/storage';
import type { QuotaState } from '../remote/quota';
import { conversationKey } from '../remote/router';
import type { ProviderDef, UsageRecord } from '../remote/types';
import { quotaCsv, requestsCsv } from '../usage/export';
import {
  activity, conversations, cooldowns, DAY, failureReasons, nearLimit, quotaRows, SOURCE_LABEL, trend, UNKNOWN, type Count, type QuotaRow, type Source,
} from '../usage/summary';
import './ai-settings.css';

const RANGE_DAYS = 30;
const MAX_RECORDS = 5000;

interface Data { now: number; records: UsageRecord[]; defs: ProviderDef[]; state: QuotaState; titles: Record<string, string> }

const num = (n: number | undefined): string => (n === undefined ? UNKNOWN : n.toLocaleString('en-US'));
const when = (t: number | undefined, now: number): string => {
  if (t === undefined) return UNKNOWN;
  const minutes = Math.max(1, Math.ceil((t - now) / 60_000));
  const rest = minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `in ${rest} (${new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`;
};
const Tag = ({ source }: { source?: Source }) => <span className="st-note">{source ? SOURCE_LABEL[source] : UNKNOWN}</span>;
const tokens = (c: Count): ReactNode => <>{num(c.tokens)} <Tag source={c.estimated ? 'estimate' : 'local'} /></>;

function Table({ label, head, rows, empty }: { label: string; head: string[]; rows: { key: string; near?: boolean; cells: ReactNode[] }[]; empty: string }) {
  return (
    <>
      <h3>{label}</h3>
      {rows.length === 0 ? <div className="st-note">{empty}</div> : (
        <div className="ai-scroll">
          <table className="ai-table" aria-label={label}>
            <thead><tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr></thead>
            <tbody>{rows.map((r) => <tr key={r.key} className={r.near ? 'ai-near' : ''}>{r.cells.map((c, i) => <td key={i}>{c}</td>)}</tr>)}</tbody>
          </table>
        </div>
      )}
    </>
  );
}

export default function UsagePage() {
  const root = useWorkspace((s) => s.root);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);

  const load = useCallback(async () => {
    setError('');
    try {
      const s = chatServices();
      const now = Date.now();
      const ai = s.ai();
      const [cfg, records, state, chats] = await Promise.all([
        ai.config(), ai.usage(now - RANGE_DAYS * DAY), ai.router.quotaState(), s.storage.list(workspaceKey(root)).catch(() => []),
      ]);
      const titles = Object.fromEntries(chats.map((c) => [conversationKey({ messages: [], conversationId: c.id }), c.title]));
      setData({ now, records, defs: cfg.catalog.providers, state: structuredClone(state), titles });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [root]);
  useEffect(() => { void load(); }, [load]);

  if (!data) return <div className="st-note">{error || 'Loading…'}</div>;
  const { now, records, defs, state, titles } = data;
  const quota: QuotaRow[] = quotaRows(defs, state, records, now);
  const days = trend(records, now);
  const top = Math.max(1, ...days.map((d) => d.requests));
  const name = (id: string): string => defs.find((d) => d.id === id)?.name ?? id;
  const clear = async (): Promise<void> => {
    setConfirm(false);
    try {
      await chatServices().ai().clearUsage();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="ai-set">
      <div className="ai-row">
        <Button size="sm" onClick={() => void load()}>Refresh</Button>
        <Button size="sm" disabled={!records.length} onClick={() => downloadText('kekenik-ai-requests.csv', requestsCsv(records), 'text/csv')}>Export requests (CSV)</Button>
        <Button size="sm" disabled={!quota.length} onClick={() => downloadText('kekenik-ai-quotas.csv', quotaCsv(quota), 'text/csv')}>Export quotas (CSV)</Button>
        {confirm
          ? <><Button size="sm" onClick={() => void clear()}>Confirm: delete the request history</Button><Button size="sm" onClick={() => setConfirm(false)}>Cancel</Button></>
          : <Button size="sm" disabled={!records.length} onClick={() => setConfirm(true)}>Clear history…</Button>}
        <Button size="sm" onClick={() => openSettings('AI ▸ Providers')}>Providers</Button>
      </div>
      {error && <div className="ai-error" role="alert">{error}</div>}
      <div className="st-note">
        Last {RANGE_DAYS} days, as of {new Date(now).toLocaleString()}. {records.length >= MAX_RECORDS ? `Only the newest ${MAX_RECORDS} requests are shown. ` : ''}
        “{SOURCE_LABEL.header}” was reported by the service, “{SOURCE_LABEL.local}” is counted on this PC (use of the same key elsewhere is not seen),
        “{SOURCE_LABEL.estimate}” includes estimated token numbers. Catalog limits are starting values, not a promise of the service.
      </div>

      <Table
        label="Remaining quota" empty="No provider is switched on."
        head={['Provider', 'Model', 'Window', 'Remaining', 'Source', 'Resets', 'Used', 'Limit']}
        rows={quota.map((r) => ({
          key: `${r.provider}/${r.model ?? ''}/${r.window}`, near: nearLimit(r),
          cells: [
            name(r.provider), r.model ?? 'all / each model', r.window,
            <>{nearLimit(r) ? '⚠ ' : ''}{num(r.remaining)}</>,
            <Tag source={r.source} />,
            r.resetAt === undefined && r.used === 0 ? '—' : when(r.resetAt, now),
            num(r.used),
            <>{num(r.limit)} {r.limitFrom && <span className="st-note">({r.limitFrom})</span>}</>,
          ],
        }))}
      />
      <Table
        label="Cooling down" empty="No model or provider is paused."
        head={['Model or provider', 'Reason', 'Back', 'Source']}
        rows={cooldowns(state, now).map((c) => ({ key: c.id, near: true, cells: [c.id, c.reason, when(c.until, now), <Tag source="local" />] }))}
      />
      <Table
        label="Requests and tokens" empty="No requests yet."
        head={['Provider / model', 'Requests today', 'Requests / last hour', 'Requests / last minute', 'Tokens today', 'Tokens / last hour', 'Tokens / last minute', 'Success', 'First token', 'Duration', '429', 'Failovers']}
        rows={activity(records, defs, now).map((a) => ({
          key: `${a.provider}/${a.model}`,
          cells: [
            `${name(a.provider)} / ${a.model}`, num(a.today.requests), num(a.hour.requests), num(a.minute.requests), tokens(a.today), tokens(a.hour), tokens(a.minute),
            a.successRate === undefined ? UNKNOWN : `${Math.round(a.successRate * 100)}%`,
            a.avgFirstMs === undefined ? UNKNOWN : `${a.avgFirstMs} ms`, a.avgMs === undefined ? UNKNOWN : `${a.avgMs} ms`, a.rateLimited, a.failovers,
          ],
        }))}
      />
      <div className="st-note">Request counts, success, times, 429 and failovers: {SOURCE_LABEL.local}.</div>
      <Table
        label="Failures and failovers" empty="No failed requests."
        head={['Reason', 'Failed requests', 'Answered by another model', 'Source']}
        rows={failureReasons(records).map((f) => ({ key: f.reason, cells: [f.reason, f.failures, f.failovers, <Tag source="local" />] }))}
      />
      <Table
        label="Conversations" empty="No requests yet."
        head={['Conversation', 'Requests', 'Tokens', 'Models', 'Last used']}
        rows={conversations(records).slice(0, 50).map((c) => ({
          key: c.id || 'none',
          cells: [<bdi>{titles[c.id] ?? (c.id ? `Other chat or inline edit (${c.id})` : 'Not recorded')}</bdi>, num(c.requests), tokens(c), c.models.join(', '), new Date(c.lastAt).toLocaleString()],
        }))}
      />
      <h3>Requests per day (14 days, UTC)</h3>
      <div className="ai-chart" role="img" aria-label={`Requests per day, ${days.map((d) => `${d.day}: ${d.requests}`).join(', ')}`}>
        {days.map((d) => <div key={d.day} style={{ height: `${(d.requests / top) * 100}%` }} title={`${d.day}: ${d.requests} requests (local count), ${d.tokens} tokens (${d.estimated ? 'estimate' : 'local count'})`} />)}
      </div>
      <div className="st-note">{days[0]!.day} – {days.at(-1)!.day}, highest day: {Math.max(...days.map((d) => d.requests))} requests ({SOURCE_LABEL.local})</div>
    </div>
  );
}
