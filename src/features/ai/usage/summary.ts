/**
 * The numbers of the usage dashboard and the status bar, from the ledger records and the router state. Pure.
 * Nothing is invented: a value that is not known stays `undefined` and is shown as "Unknown". Every value has a source:
 * `header` = the service said so, `local` = counted on this PC, `estimate` = counted here from estimated token numbers.
 */
import { capsOf, limitsFor } from '../remote/catalog';
import { dayKey, parseDuration, type QuotaState } from '../remote/quota';
import type { ProviderDef, UsageRecord } from '../remote/types';

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

export type Source = 'header' | 'local' | 'estimate';
export const SOURCE_LABEL: Record<Source, string> = { header: 'Service header', local: 'Local count', estimate: 'Estimate' };
export const UNKNOWN = 'Unknown';

export interface QuotaRow {
  provider: string;
  /** Absent = one counter shared by the whole provider. */
  model?: string;
  window: string;
  used?: number;
  limit?: number;
  remaining?: number;
  /** When this window frees up. Absent with `used: 0` = nothing to reset. */
  resetAt?: number;
  /** Where `used` / `remaining` come from. */
  source?: Source;
  limitFrom?: 'catalog' | 'manual' | 'header';
}

export const emptyRow = (provider: string, model?: string): QuotaRow => ({ provider, model, window: 'Quota' });

/** Start of the next quota day. Found by search, so daylight saving (Pacific time) is right. */
export function nextDayReset(now: number, reset: ProviderDef['reset']): number {
  const today = dayKey(now, reset);
  let lo = now;
  let hi = now + 27 * HOUR;
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (dayKey(mid, reset) === today) lo = mid;
    else hi = mid;
  }
  return hi;
}

const belongs = (r: UsageRecord, provider: string, model: string | undefined): boolean => r.provider === provider && (model === undefined || r.model === model);

/** The configured limits against this PC's counters (the same ones the router obeys). */
export function localRows(def: ProviderDef, model: string | undefined, state: QuotaState, records: UsageRecord[], now: number): QuotaRow[] {
  const lim = limitsFor(def, model ?? '');
  const shared = lim.scope !== 'model';
  const rowModel = shared ? undefined : model;
  const key = shared ? def.id : `${def.id}/${model}`;
  const manual = capsOf(def);
  const rows: QuotaRow[] = [];
  const estimated = (since: (r: UsageRecord) => boolean): boolean =>
    records.some((r) => belongs(r, def.id, rowModel) && since(r) && (r.inputEstimated || r.outputEstimated));
  const counter = state.counts[key];
  const day = counter && counter.day === dayKey(now, def.reset) ? counter : { req: 0, tok: 0 };
  const recent = state.recent[key] ?? [];

  const add = (k: 'rpm' | 'rph' | 'rpd' | 'tpm' | 'tpd', window: string, used: number, resetAt: number | undefined, source: Source): void => {
    const limit = lim[k];
    if (!limit) return;
    rows.push({ provider: def.id, model: rowModel, window, used, limit, remaining: Math.max(0, limit - used), resetAt, source, limitFrom: manual[k] ? 'manual' : 'catalog' });
  };
  const rolling = (k: 'rpm' | 'rph' | 'tpm', window: string, span: number): void => {
    const hits = recent.filter(([at]) => at > now - span);
    const tokens = k === 'tpm';
    const used = tokens ? hits.reduce((n, [, t]) => n + t, 0) : hits.length;
    const resetAt = hits.length ? Math.min(...hits.map(([at]) => at)) + span : undefined;
    add(k, window, used, resetAt, tokens && estimated((r) => r.ts > now - span) ? 'estimate' : 'local');
  };
  rolling('rpm', 'Requests / minute', MIN);
  rolling('rph', 'Requests / hour', HOUR);
  add('rpd', 'Requests / day', day.req, nextDayReset(now, def.reset), 'local');
  rolling('tpm', 'Tokens / minute', MIN);
  add('tpd', 'Tokens / day', day.tok, nextDayReset(now, def.reset), estimated((r) => dayKey(r.ts, def.reset) === dayKey(now, def.reset)) ? 'estimate' : 'local');
  return rows.length ? rows : [emptyRow(def.id, rowModel)];
}

const finite = (v: string | undefined): number | undefined => (v !== undefined && v.trim() !== '' && Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : undefined);

/** A reset header: Unix time in ms or seconds, or a duration counted from the request. */
function resetTime(raw: string | undefined, from: number): number | undefined {
  if (!raw) return undefined;
  const n = Number(raw);
  if (n > 1e12) return n;
  if (n > 1e9) return n * 1000;
  const ms = parseDuration(raw);
  return ms === undefined ? undefined : from + ms;
}

/** What the service itself reported with the latest answer of this model. Outdated values are dropped, not shown. */
export function headerRows(provider: string, model: string, records: UsageRecord[], now: number): QuotaRow[] {
  let last: UsageRecord | undefined;
  for (const r of records) {
    if (belongs(r, provider, model) && Object.keys(r.rate ?? {}).some((k) => k.startsWith('x-ratelimit-remaining')) && (!last || r.ts > last.ts)) last = r;
  }
  if (!last) return [];
  const rows: QuotaRow[] = [];
  for (const [name, value] of Object.entries(last.rate)) {
    const m = /^x-ratelimit-remaining(?:-(.+))?$/.exec(name);
    const remaining = m ? finite(value) : undefined;
    if (!m || remaining === undefined) continue;
    const tail = m[1] ? `-${m[1]}` : '';
    const resetAt = resetTime(last.rate[`x-ratelimit-reset${tail}`], last.ts);
    if (resetAt !== undefined ? resetAt <= now : now - last.ts > HOUR) continue;
    const limit = finite(last.rate[`x-ratelimit-limit${tail}`]);
    rows.push({
      provider, model, window: `${m[1] ?? 'requests'} (service window)`, remaining, limit,
      used: limit !== undefined ? Math.max(0, limit - remaining) : undefined, resetAt, source: 'header', limitFrom: limit !== undefined ? 'header' : undefined,
    });
  }
  return rows;
}

/** All quota rows: every switched-on provider, and every model of it that has been used. */
export function quotaRows(defs: ProviderDef[], state: QuotaState, records: UsageRecord[], now: number): QuotaRow[] {
  const out: QuotaRow[] = [];
  for (const def of defs.filter((d) => d.enabled)) {
    const models = [...new Set(records.filter((r) => r.provider === def.id).map((r) => r.model))].sort();
    const shared: QuotaRow[] = [];
    const own: QuotaRow[] = [];
    for (const model of models.length ? models : [undefined]) {
      const rows = localRows(def, model, state, records, now);
      for (const row of rows) {
        const list = row.model === undefined ? shared : own;
        if (!list.some((x) => x.model === row.model && x.window === row.window)) list.push(row);
      }
      if (model !== undefined) own.push(...headerRows(def.id, model, records, now));
    }
    // "Unknown" is only said when nothing at all is known.
    const all = [...shared, ...own];
    out.push(...all.filter((r) => r.window !== 'Quota' || !all.some((x) => x.window !== 'Quota' && (r.model === undefined || x.model === r.model))));
  }
  return out;
}

/** Share left of the tightest window, or `undefined` when nothing is known. */
export function tightest(rows: QuotaRow[]): QuotaRow | undefined {
  const ratio = (r: QuotaRow): number => (r.remaining === 0 ? 0 : r.limit ? r.remaining! / r.limit : 2);
  return rows.filter((r) => r.remaining !== undefined).sort((a, b) => ratio(a) - ratio(b))[0];
}

export const nearLimit = (r: QuotaRow | undefined): boolean => !!r && r.remaining !== undefined && (r.remaining === 0 || (!!r.limit && r.remaining / r.limit <= 0.1));

// -------------------------------------------------------------------------------------------------------- activity

export interface Count { requests: number; tokens: number; estimated: boolean }
export interface Activity {
  provider: string;
  model: string;
  today: Count;
  hour: Count;
  minute: Count;
  total: Count;
  /** ok / (ok + failed + interrupted); cancelled requests do not count. */
  successRate?: number;
  avgFirstMs?: number;
  avgMs?: number;
  rateLimited: number;
  failovers: number;
}

const none = (): Count => ({ requests: 0, tokens: 0, estimated: false });
const tokensOf = (r: UsageRecord): number => (r.inputTokens ?? 0) + (r.outputTokens ?? 0);
function count(c: Count, r: UsageRecord): void {
  c.requests++;
  c.tokens += tokensOf(r);
  c.estimated ||= r.inputEstimated || r.outputEstimated;
}
const average = (values: (number | undefined)[]): number | undefined => {
  const v = values.filter((x): x is number => typeof x === 'number');
  return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length) : undefined;
};

/** A failed request after which the same conversation was answered by another model within 5 minutes. */
export function failoversOf(records: UsageRecord[]): UsageRecord[] {
  const next = new Map<string, UsageRecord>();
  const out: UsageRecord[] = [];
  for (const r of [...records].sort((a, b) => b.ts - a.ts)) {
    if (!r.conversation) continue;
    const after = next.get(r.conversation);
    if (r.status === 'failed' && after && after.ts - r.ts <= 5 * MIN && (after.provider !== r.provider || after.model !== r.model)) out.push(r);
    next.set(r.conversation, r);
  }
  return out;
}

export function activity(records: UsageRecord[], defs: ProviderDef[], now: number): Activity[] {
  const groups = new Map<string, UsageRecord[]>();
  for (const r of records) {
    const key = `${r.provider}/${r.model}`;
    const list = groups.get(key);
    if (list) list.push(r);
    else groups.set(key, [r]);
  }
  const over = new Set(failoversOf(records));
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, list]) => {
    const { provider, model } = list[0]!;
    const reset = defs.find((d) => d.id === provider)?.reset;
    const a: Activity = { provider, model, today: none(), hour: none(), minute: none(), total: none(), rateLimited: 0, failovers: 0 };
    for (const r of list) {
      count(a.total, r);
      if (dayKey(r.ts, reset) === dayKey(now, reset)) count(a.today, r);
      if (r.ts > now - HOUR) count(a.hour, r);
      if (r.ts > now - MIN) count(a.minute, r);
      if (r.httpStatus === 429) a.rateLimited++;
      if (over.has(r)) a.failovers++;
    }
    const ok = list.filter((r) => r.status === 'ok');
    const finished = list.filter((r) => r.status !== 'cancelled').length;
    a.successRate = finished ? ok.length / finished : undefined;
    a.avgFirstMs = average(ok.map((r) => r.ttftMs));
    a.avgMs = average(ok.map((r) => r.durationMs));
    return a;
  });
}

/** Why requests failed. */
export function failureReasons(records: UsageRecord[]): { reason: string; failures: number; failovers: number }[] {
  const over = new Set(failoversOf(records));
  const out = new Map<string, { reason: string; failures: number; failovers: number }>();
  for (const r of records) {
    if (r.status !== 'failed' && r.status !== 'interrupted') continue;
    const reason = r.reason ?? 'unknown';
    const row = out.get(reason) ?? { reason, failures: 0, failovers: 0 };
    row.failures++;
    if (over.has(r)) row.failovers++;
    out.set(reason, row);
  }
  return [...out.values()].sort((a, b) => b.failures - a.failures);
}

export interface Cooldown { id: string; reason: string; until: number }
export const cooldowns = (state: QuotaState, now: number): Cooldown[] =>
  Object.entries(state.parked).filter(([, p]) => p.until > now).map(([id, p]) => ({ id, reason: p.kind, until: p.until })).sort((a, b) => a.until - b.until);

export interface ConversationUsage extends Count { id: string; lastAt: number; models: string[] }
export function conversations(records: UsageRecord[]): ConversationUsage[] {
  const out = new Map<string, ConversationUsage>();
  for (const r of records) {
    const id = r.conversation ?? '';
    const c = out.get(id) ?? { id, lastAt: 0, models: [], ...none() };
    count(c, r);
    c.lastAt = Math.max(c.lastAt, r.ts);
    const model = `${r.provider}/${r.model}`;
    if (!c.models.includes(model)) c.models.push(model);
    out.set(id, c);
  }
  return [...out.values()].sort((a, b) => b.lastAt - a.lastAt);
}

/** One bucket per UTC day, oldest first, empty days included. */
export function trend(records: UsageRecord[], now: number, days = 14): (Count & { day: string })[] {
  const buckets = Array.from({ length: days }, (_, i) => ({ day: dayKey(now - (days - 1 - i) * DAY, 'utc'), ...none() }));
  const byDay = new Map(buckets.map((b) => [b.day, b]));
  for (const r of records) {
    const b = byDay.get(dayKey(r.ts, 'utc'));
    if (b) count(b, r);
  }
  return buckets;
}
