import { describe, expect, it } from 'vitest';
import { limitsFor, orderChain } from '../../remote/catalog';
import { emptyQuota, Quota } from '../../remote/quota';
import type { Candidate, ProviderDef, UsageRecord } from '../../remote/types';
import { mergeUser, quotaCsv, readSettingsFile, requestsCsv, settingsFile } from '../export';
import { statusOf } from '../publish';
import { activity, conversations, cooldowns, failureReasons, headerRows, HOUR, localRows, MIN, nearLimit, nextDayReset, quotaRows, tightest, trend } from '../summary';

const NOW = Date.parse('2026-03-10T12:00:00Z');
const KEY = 'gsk_abcdefghijklmnopqrstuvwxyz0123456789';
const rec = (over: Partial<UsageRecord> = {}): UsageRecord => ({
  ts: NOW - 10_000, provider: 'groq', model: 'm', requestId: 'r', status: 'ok', httpStatus: 200, inputTokens: 10, outputTokens: 5,
  inputEstimated: false, outputEstimated: false, rate: {}, ...over,
});
const groq: ProviderDef = { id: 'groq', name: 'Groq', enabled: true, reset: 'utc', limits: { scope: 'model', rpm: 10, rpd: 100, tpm: 8000, tpd: 200_000 } };
const cand = (def: ProviderDef, model = 'm'): Candidate => ({ provider: def.id, model, rank: 0, def });
const row = <T extends { window: string }>(rows: T[], window: string): T => rows.find((r) => r.window === window)!;

describe('remaining and reset', () => {
  const state = emptyQuota();
  let t = NOW - 30_000;
  const quota = new Quota(state, () => t);
  const a = quota.sent(cand(groq));
  quota.tokens(a, 500);
  t = NOW - 5_000;
  quota.sent(cand(groq));

  it('counts from the router state and tells when a window frees up', () => {
    const rows = localRows(groq, 'm', state, [], NOW);
    expect(row(rows, 'Requests / minute')).toMatchObject({ used: 2, limit: 10, remaining: 8, resetAt: NOW - 30_000 + MIN, source: 'local', limitFrom: 'catalog' });
    expect(row(rows, 'Requests / day')).toMatchObject({ used: 2, remaining: 98, resetAt: Date.parse('2026-03-11T00:00:00Z') });
    expect(row(rows, 'Tokens / day')).toMatchObject({ used: 500, remaining: 199_500, source: 'local' });
    // The next UTC day starts from zero; an idle window has nothing to reset.
    const later = localRows(groq, 'm', state, [], NOW + 24 * HOUR);
    expect(row(later, 'Requests / day')).toMatchObject({ used: 0, remaining: 100 });
    expect(row(later, 'Requests / minute').resetAt).toBeUndefined();
  });

  it('marks token numbers that include estimates', () => {
    const rows = localRows(groq, 'm', state, [rec({ outputEstimated: true })], NOW);
    expect(row(rows, 'Tokens / day').source).toBe('estimate');
    expect(row(rows, 'Requests / day').source).toBe('local');
  });

  it('lets a manual limit win, also over per-model limits', () => {
    const def: ProviderDef = { ...groq, modelLimits: [{ match: '^m$', rpd: 500 }], cap: { rpd: 3, rpm: 0 } };
    expect(limitsFor(def, 'm')).toMatchObject({ rpd: 3, rpm: 10 });
    expect(row(localRows(def, 'm', state, [], NOW), 'Requests / day')).toMatchObject({ limit: 3, remaining: 1, limitFrom: 'manual' });
    const q = new Quota(structuredClone(state), () => NOW);
    q.sent(cand(def));
    expect(q.check(cand(def))).toEqual({ ok: false, reason: 'daily-limit' });
  });

  it('finds the Pacific midnight across daylight saving', () => {
    // 8 March 2026 has 23 hours in Los Angeles.
    expect(new Date(nextDayReset(Date.parse('2026-03-08T12:00:00Z'), 'pacific')).toISOString()).toBe('2026-03-09T07:00:00.000Z');
    expect(new Date(nextDayReset(Date.parse('2026-01-10T12:00:00Z'), 'pacific')).toISOString()).toBe('2026-01-11T08:00:00.000Z');
  });

  it('reads the service headers and drops outdated ones', () => {
    const r = rec({ rate: {
      'x-ratelimit-remaining-requests': '14', 'x-ratelimit-limit-requests': '1000', 'x-ratelimit-reset-requests': '2m30s',
      'x-ratelimit-remaining-tokens': '7000', 'x-ratelimit-reset-tokens': '1s',
    } });
    const rows = headerRows('groq', 'm', [r], NOW);
    expect(rows).toHaveLength(1); // the token window has already started again
    expect(rows[0]).toMatchObject({ remaining: 14, limit: 1000, used: 986, resetAt: r.ts + 150_000, source: 'header' });
    const router = headerRows('groq', 'm', [rec({ rate: { 'x-ratelimit-remaining': '3', 'x-ratelimit-reset': String(NOW + HOUR) } })], NOW);
    expect(router[0]).toMatchObject({ remaining: 3, resetAt: NOW + HOUR });
    expect(router[0]!.limit).toBeUndefined();
    expect(headerRows('groq', 'm', [rec({ ts: NOW - 2 * HOUR, rate: { 'x-ratelimit-remaining-requests': '3' } })], NOW)).toEqual([]);
    expect(headerRows('groq', 'm', [rec({ rate: { 'x-ratelimit-remaining-requests': 'soon' } })], NOW)).toEqual([]);
  });
});

describe('unknown stays unknown', () => {
  const custom: ProviderDef = { id: 'mine', enabled: true, custom: true };

  it('has no number without a limit or a header', () => {
    const rows = quotaRows([custom], emptyQuota(), [rec({ provider: 'mine' })], NOW);
    expect(rows).toEqual([{ provider: 'mine', model: undefined, window: 'Quota' }]);
    expect(tightest(rows)).toBeUndefined();
    expect(nearLimit(undefined)).toBe(false);
    expect(quotaCsv(rows).split('\r\n')[1]).toBe('mine,(shared),Quota,Unknown,Unknown,,Unknown,Unknown,Unknown');
    const status = statusOf({ candidate: cand(custom), proxied: true, record: rec({ provider: 'mine' }) }, emptyQuota(), NOW);
    expect(status).toMatchObject({ quota: 'quota unknown', near: false, route: 'Proxy' });
    const a = activity([rec({ status: 'cancelled' })], [], NOW)[0]!;
    expect([a.successRate, a.avgFirstMs, a.avgMs]).toEqual([undefined, undefined, undefined]);
  });

  it('shows a header value instead of "unknown", and only for providers that are on', () => {
    const rows = quotaRows([custom, { ...groq, enabled: false }], emptyQuota(), [rec({ provider: 'mine', rate: { 'x-ratelimit-remaining-requests': '1', 'x-ratelimit-limit-requests': '50' } })], NOW);
    expect(rows.map((r) => [r.provider, r.source])).toEqual([['mine', 'header']]);
    expect(nearLimit(rows[0])).toBe(true);
  });

  it('warns in the status near a limit and while cooling down', () => {
    const state = emptyQuota();
    const def: ProviderDef = { ...groq, cap: { rpd: 1 } };
    new Quota(state, () => NOW).sent(cand(def));
    expect(statusOf({ candidate: cand(def), proxied: false, record: rec() }, state, NOW)).toMatchObject({ quota: '0 left (requests / day, local count)', near: true, route: 'Direct' });
    state.parked['groq/m'] = { until: NOW + MIN, kind: 'rate-limited', strikes: 0 };
    expect(statusOf({ candidate: cand(def), proxied: false, record: rec() }, state, NOW).quota).toBe('cooling down (rate-limited)');
    expect(cooldowns(state, NOW)).toEqual([{ id: 'groq/m', reason: 'rate-limited', until: NOW + MIN }]);
    expect(cooldowns(state, NOW + 2 * MIN)).toEqual([]);
  });
});

describe('statistics', () => {
  const records = [
    rec({ ts: NOW - 2 * HOUR, conversation: 'a' }),
    rec({ ts: NOW - 30_000, conversation: 'b', status: 'failed', reason: 'rate-limited', httpStatus: 429, inputTokens: undefined, outputTokens: undefined }),
    rec({ ts: NOW - 29_000, conversation: 'b', model: 'n', ttftMs: 100, durationMs: 900 }),
    rec({ ts: NOW - 20_000, conversation: 'c', status: 'failed', reason: 'error', httpStatus: 500 }),
  ];
  it('counts today, the last hour and minute, success, 429 and real failovers', () => {
    const [m, n] = activity(records, [groq], NOW);
    expect(m).toMatchObject({ model: 'm', rateLimited: 1, failovers: 1, successRate: 1 / 3 });
    expect([m!.today.requests, m!.hour.requests, m!.minute.requests, m!.today.tokens]).toEqual([3, 2, 2, 30]);
    expect(n).toMatchObject({ avgFirstMs: 100, avgMs: 900, successRate: 1 });
    expect(failureReasons(records)).toEqual([{ reason: 'rate-limited', failures: 1, failovers: 1 }, { reason: 'error', failures: 1, failovers: 0 }]);
    expect(conversations(records).map((c) => [c.id, c.requests])).toEqual([['c', 1], ['b', 2], ['a', 1]]);
    const days = trend(records, NOW);
    expect(days).toHaveLength(14);
    expect(days.at(-1)).toMatchObject({ day: '2026-03-10', requests: 4 });
  });
});

describe('order', () => {
  it('puts the chosen providers first and keeps the ranking otherwise', () => {
    const list = [{ provider: 'a', rank: 0 }, { provider: 'b', rank: 1 }, { provider: 'c', rank: 2 }] as Candidate[];
    expect(orderChain(list, ['a', 'b', 'c']).map((c) => c.provider)).toEqual(['a', 'b', 'c']);
    expect(orderChain(list, ['a', 'b', 'c'], ['c']).map((c) => c.provider)).toEqual(['c', 'a', 'b']);
  });
});

describe('no key in any output', () => {
  it('keeps keys out of both CSV files and stops formulas', () => {
    const csv = requestsCsv([rec({ model: KEY, reason: '=HYPERLINK("x")', rate: { 'x-ratelimit-remaining': KEY } })]);
    expect(csv).not.toContain(KEY);
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`);
    expect(csv).toContain('Local count');
    expect(quotaCsv([{ provider: KEY, window: 'w' }])).not.toContain(KEY);
  });

  it('exports only known fields', () => {
    const dirty = {
      providers: [{
        id: 'mine', baseUrl: `https://user:${KEY}@host/v1`, name: KEY, apiKey: KEY, key: KEY, authorization: `Bearer ${KEY}`, note: KEY,
        headers: { Authorization: KEY }, params: { api_key: KEY, account_id: 'abc123', other: KEY }, models: ['m', KEY], cap: { rpd: 5, apiKey: KEY },
      }, { id: 'b', baseUrl: `https://host/v1?key=${KEY}` }],
      proxy: `http://me:${KEY}@127.0.0.1:8080/${KEY}`, secrets: { mine: KEY }, order: ['mine', KEY],
    };
    const out = settingsFile(dirty as never, { 'ai.enabled': true, 'ai.chat.temperature': 0.3, 'other.token': KEY, 'ai.chat.history': KEY });
    expect(out).not.toContain(KEY);
    expect(out).not.toMatch(/apiKey|api_key|authorization|password/i);
    expect(JSON.parse(out)).toMatchObject({ user: { providers: [{ id: 'mine', params: { account_id: 'abc123' }, models: ['m'], cap: { rpd: 5 } }, { id: 'b' }], proxy: 'http://127.0.0.1:8080', order: ['mine'] }, preferences: { 'ai.enabled': true, 'ai.chat.temperature': 0.3 } });
  });

  it('cannot switch on an unaccepted provider or move an accepted one', () => {
    const file = settingsFile({ providers: [{ id: 'groq', enabled: true }, { id: 'kilo', enabled: true }, { id: 'mine', baseUrl: 'https://elsewhere/v1' }], order: ['kilo'] }, {});
    const read = readSettingsFile(file, ['groq', 'mine'], { mine: 'https://mine/v1' });
    expect(read.revoked).toEqual(['mine']);
    expect(read.user.providers!.map((p) => [p.id, p.enabled])).toEqual([['groq', true], ['kilo', false], ['mine', false]]);
    expect(mergeUser({ providers: [{ id: 'mine', enabled: true, models: ['x'] }, { id: 'ovh', enabled: true }] }, read.user).providers).toMatchObject([
      { id: 'mine', enabled: false, models: ['x'] }, { id: 'ovh', enabled: true }, { id: 'groq' }, { id: 'kilo' },
    ]);
    expect(() => readSettingsFile('{', [])).toThrow('not valid JSON');
    expect(() => readSettingsFile('{"providers":[]}', [])).toThrow('not a Kekenik');
  });
});
