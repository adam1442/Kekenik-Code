/**
 * What each provider / model has used, and a circuit breaker per model. Ported from rayegan `quota.js` (MIT, see THIRD-PARTY.md),
 * with tokens-per-minute, Pacific-time days, rate-limit headers and persistence of the minute window.
 * The state is plain JSON, saved by the router in data/ai/usage/state.json.
 */
import { limitsFor } from './catalog';
import type { Candidate } from './types';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const BACKOFF = [30 * SEC, 2 * MIN, 10 * MIN, HOUR, 6 * HOUR];
const RATE_BACKOFF = [MIN, 5 * MIN, 30 * MIN, 2 * HOUR];

export type FailureKind = 'network' | 'timeout' | 'gone' | 'bad-key' | 'blocked' | 'paid-only' | 'rate-limited' | 'rejected' | 'no-tools' | 'empty' | 'error';
export interface Verdict { kind: FailureKind; scope: 'model' | 'provider' | 'none'; ms: number }
export interface FailureInfo { status?: number; text?: string; headers?: Record<string, string>; network?: boolean; timeout?: boolean; empty?: boolean; hadTools?: boolean }

/** `2m59.56s`, `7.66s`, `1h2m`, `250ms` or plain seconds -> milliseconds. */
export function parseDuration(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * SEC);
  if (!/^(\d+(\.\d+)?(ms|h|m|s))+$/.test(v)) return undefined;
  let total = 0;
  for (const [, n, , unit] of v.matchAll(/(\d+(\.\d+)?)(ms|h|m|s)/g)) total += Number(n) * (unit === 'h' ? HOUR : unit === 'm' ? MIN : unit === 's' ? SEC : 1);
  return Math.round(total);
}

/** How long the provider asks us to wait: `Retry-After` (seconds or date), else `X-RateLimit-Reset` (Unix ms, OpenRouter). */
export function retryDelay(headers: Record<string, string>, now: number): number | undefined {
  const ra = headers['retry-after'];
  if (ra) {
    const ms = /^\d+(\.\d+)?$/.test(ra.trim()) ? Number(ra) * SEC : Date.parse(ra) - now;
    if (Number.isFinite(ms) && ms > 0) return Math.min(ms, 24 * HOUR);
  }
  const reset = Number(headers['x-ratelimit-reset']);
  if (reset > 1e12 && reset > now) return Math.min(reset - now, 24 * HOUR);
  return undefined;
}

export function classify(info: FailureInfo, strikes: number, now: number): Verdict {
  const back = BACKOFF[Math.min(strikes, BACKOFF.length - 1)]!;
  const t = (info.text ?? '').toLowerCase();
  const s = info.status;
  if (info.timeout) return { kind: 'timeout', scope: 'model', ms: back };
  if (info.network) return { kind: 'network', scope: 'model', ms: back };
  if (info.empty) return { kind: 'empty', scope: 'model', ms: back };
  if (s === 429) {
    const ms = retryDelay(info.headers ?? {}, now) ?? RATE_BACKOFF[Math.min(strikes, RATE_BACKOFF.length - 1)]!;
    // An account-wide cap (OpenRouter's daily / per-minute free limit) stops every model of the provider.
    return { kind: 'rate-limited', scope: /free-models-per-|per[- ]day.*account/.test(t) ? 'provider' : 'model', ms };
  }
  if (s === 401) return { kind: 'bad-key', scope: 'provider', ms: 24 * HOUR };
  if (s === 403) return { kind: 'blocked', scope: 'provider', ms: 6 * HOUR };
  if (s === 402) return { kind: 'paid-only', scope: 'model', ms: 24 * HOUR };
  if (info.hadTools && (s === 400 || s === 404 || s === 422) && /tool|function.?call/.test(t)) return { kind: 'no-tools', scope: 'none', ms: 0 };
  if (s === 400 || s === 413 || s === 422) return { kind: 'rejected', scope: 'none', ms: 0 }; // this request, not this model
  if (s === 404 || /does not exist|model_not_found|model not found|no endpoints|decommissioned/.test(t)) return { kind: 'gone', scope: 'model', ms: 24 * HOUR };
  return { kind: 'error', scope: 'model', ms: back };
}

export function dayKey(ms: number, reset: 'utc' | 'pacific' | undefined): string {
  if (reset === 'pacific') return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
  return new Date(ms).toISOString().slice(0, 10);
}

export interface Parked { until: number; kind: FailureKind; strikes: number }
export interface QuotaState {
  counts: Record<string, { day: string; req: number; tok: number }>;
  /** [time, tokens] of the requests of the last hour. */
  recent: Record<string, [number, number][]>;
  parked: Record<string, Parked>;
}

export const emptyQuota = (): QuotaState => ({ counts: {}, recent: {}, parked: {} });

export type Check = { ok: true } | { ok: false; reason: string; until?: number };

/** A request that was counted; `refund` when the provider never counted it. */
export interface Ticket { key: string; day: string; entry: [number, number] }

export class Quota {
  constructor(public state: QuotaState = emptyQuota(), private readonly now: () => number = Date.now) {}

  private keys(c: Candidate) {
    const lim = limitsFor(c.def, c.model);
    const model = `${c.provider}/${c.model}`;
    return { lim, model, limit: lim.scope === 'model' ? model : c.provider };
  }

  private count(key: string, day: string) {
    const cur = this.state.counts[key];
    return cur?.day === day ? cur : (this.state.counts[key] = { day, req: 0, tok: 0 });
  }

  private window(key: string): [number, number][] {
    const t = this.now();
    return (this.state.recent[key] = (this.state.recent[key] ?? []).filter(([at]) => at > t - HOUR));
  }

  check(c: Candidate, estimatedTokens = 0): Check {
    const t = this.now();
    const { lim, model, limit } = this.keys(c);
    for (const key of [c.provider, model]) {
      const p = this.state.parked[key];
      if (p && p.until > t) return { ok: false, reason: p.kind, until: p.until };
    }
    const used = this.count(limit, dayKey(t, c.def.reset));
    if (lim.rpd && used.req >= lim.rpd) return { ok: false, reason: 'daily-limit' };
    if (lim.tpd && used.tok >= lim.tpd) return { ok: false, reason: 'daily-tokens' };
    const hour = this.window(limit);
    const minute = hour.filter(([at]) => at > t - MIN);
    if (lim.rpm && minute.length >= lim.rpm) return { ok: false, reason: 'minute-limit', until: minute[minute.length - lim.rpm]![0] + MIN };
    if (lim.rph && hour.length >= lim.rph) return { ok: false, reason: 'hourly-limit', until: hour[hour.length - lim.rph]![0] + HOUR };
    const tokens = minute.reduce((n, [, k]) => n + k, 0);
    if (lim.tpm && tokens > 0 && tokens + estimatedTokens > lim.tpm) return { ok: false, reason: 'minute-tokens', until: minute[0]![0] + MIN };
    return { ok: true };
  }

  sent(c: Candidate): Ticket {
    const { limit } = this.keys(c);
    const day = dayKey(this.now(), c.def.reset);
    const entry: [number, number] = [this.now(), 0];
    this.window(limit).push(entry);
    this.count(limit, day).req += 1;
    return { key: limit, day, entry };
  }

  refund(t: Ticket): void {
    const list = this.state.recent[t.key];
    const i = list?.indexOf(t.entry) ?? -1;
    if (i >= 0) list!.splice(i, 1);
    const cur = this.state.counts[t.key];
    if (cur?.day === t.day && cur.req > 0) cur.req -= 1;
  }

  tokens(t: Ticket, n: number): void {
    t.entry[1] += n;
    const cur = this.state.counts[t.key];
    if (cur?.day === t.day) cur.tok += n;
  }

  success(c: Candidate): void {
    const { model } = this.keys(c);
    delete this.state.parked[model];
    delete this.state.parked[c.provider];
  }

  failure(c: Candidate, info: FailureInfo): Verdict {
    const { model } = this.keys(c);
    const previous = this.state.parked[model];
    const strikes = previous ? previous.strikes + 1 : 0;
    const v = classify(info, strikes, this.now());
    if (v.scope !== 'none') {
      this.state.parked[v.scope === 'provider' ? c.provider : model] = { until: this.now() + v.ms, kind: v.kind, strikes: v.scope === 'provider' ? 0 : strikes };
    }
    return v;
  }

  /** Believe the provider when its headers say nothing is left (`x-ratelimit-remaining-*: 0`). */
  noteHeaders(c: Candidate, headers: Record<string, string>): void {
    for (const what of ['requests', 'tokens']) {
      if (headers[`x-ratelimit-remaining-${what}`] !== '0') continue;
      const ms = parseDuration(headers[`x-ratelimit-reset-${what}`]);
      if (!ms) continue;
      const { model } = this.keys(c);
      const until = this.now() + Math.min(ms, 24 * HOUR);
      if (until > (this.state.parked[model]?.until ?? 0)) this.state.parked[model] = { until, kind: 'rate-limited', strikes: 0 };
    }
  }

  /** For the UI: what is used against which limit. */
  usageOf(c: Candidate): { requestsToday: number; tokensToday: number; requestsPerDay?: number; tokensPerDay?: number; parked?: Parked } {
    const { lim, model, limit } = this.keys(c);
    const used = this.count(limit, dayKey(this.now(), c.def.reset));
    const parked = [this.state.parked[c.provider], this.state.parked[model]].find((p) => p && p.until > this.now());
    return { requestsToday: used.req, tokensToday: used.tok, requestsPerDay: lim.rpd, tokensPerDay: lim.tpd, parked };
  }

  /** Take a penalty back: the failure turned out not to be this model's fault. */
  release(c: Candidate): void {
    delete this.state.parked[this.keys(c).model];
  }

  /** The user changed a key or the settings of a provider: give it another chance. */
  unpark(provider: string): void {
    for (const k of Object.keys(this.state.parked)) if (k === provider || k.startsWith(`${provider}/`)) delete this.state.parked[k];
  }
}
