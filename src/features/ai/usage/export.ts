/**
 * CSV of the usage and the settings file. Neither can carry an API key: keys never reach the webview, the settings file is
 * built from a list of allowed fields (anything else is dropped) and every text goes through the secret redaction.
 */
import { LIMIT_KEYS } from '../remote/catalog';
import type { Limits, ProviderDef, UsageRecord, UserConfig } from '../remote/types';
import { redact } from '../security/secrets';
import { SOURCE_LABEL, UNKNOWN, type QuotaRow } from './summary';

function cell(value: unknown): string {
  let s = value === undefined || value === null ? '' : redact(String(value)).text;
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // a spreadsheet must not run it as a formula
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csv = (rows: unknown[][]): string => `${rows.map((r) => r.map(cell).join(',')).join('\r\n')}\r\n`;

export function requestsCsv(records: UsageRecord[]): string {
  const source = (value: unknown, estimated: boolean): string => (value === undefined || value === null ? UNKNOWN : estimated ? SOURCE_LABEL.estimate : SOURCE_LABEL.local);
  return csv([
    ['time_utc', 'provider', 'model', 'conversation', 'status', 'reason', 'http_status', 'input_tokens', 'input_source', 'output_tokens', 'output_source', 'first_token_ms', 'duration_ms'],
    ...records.map((r) => [
      new Date(r.ts).toISOString(), r.provider, r.model, r.conversation, r.status, r.reason, r.httpStatus,
      r.inputTokens, source(r.inputTokens, r.inputEstimated), r.outputTokens, source(r.outputTokens, r.outputEstimated), r.ttftMs, r.durationMs,
    ]),
  ]);
}

export function quotaCsv(rows: QuotaRow[]): string {
  return csv([
    ['provider', 'model', 'window', 'used', 'limit', 'limit_from', 'remaining', 'resets_utc', 'source'],
    ...rows.map((r) => [
      r.provider, r.model ?? '(shared)', r.window, r.used ?? UNKNOWN, r.limit ?? UNKNOWN, r.limitFrom, r.remaining ?? UNKNOWN,
      r.resetAt === undefined ? UNKNOWN : new Date(r.resetAt).toISOString(), r.source ? SOURCE_LABEL[r.source] : UNKNOWN,
    ]),
  ]);
}

// ------------------------------------------------------------------------------------------------- settings file

export interface SettingsFile { kind: 'kekenik-ai-settings'; version: 1; user: UserConfig; preferences: Record<string, string | number | boolean> }

const SECRET_WORD = /key|token|secret|passw|authorization|credential|cookie/i;
/** `undefined` for anything that looks like it holds a secret. */
const text = (v: unknown, max = 500): string | undefined => (typeof v === 'string' && v.length <= max && redact(v).count === 0 ? v : undefined);
const strings = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.map((x) => text(x, 200)).filter((x): x is string => x !== undefined) : undefined);
const object = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** No user name or password in an address, no query. */
function address(v: unknown): string | undefined {
  const s = text(v);
  if (s === undefined) return undefined;
  try {
    const u = new URL(s);
    return u.username || u.password || u.search || u.hash ? undefined : s;
  } catch {
    return undefined;
  }
}

function limits(v: unknown): Limits | undefined {
  if (v === undefined) return undefined;
  const o = object(v);
  const out: Limits = o.scope === 'model' || o.scope === 'provider' ? { scope: o.scope } : {};
  for (const k of LIMIT_KEYS) if (typeof o[k] === 'number' && Number.isInteger(o[k]) && (o[k] as number) > 0) out[k] = o[k] as number;
  return out;
}

const compact = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

function provider(raw: unknown): ProviderDef | null {
  const p = object(raw);
  if (typeof p.id !== 'string' || !/^[a-z0-9_-]{1,40}$/.test(p.id)) return null;
  const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
  const params = Object.entries(object(p.params)).filter(([k, v]) => !SECRET_WORD.test(k) && text(v, 128) !== undefined) as [string, string][];
  const modelLimits = Array.isArray(p.modelLimits)
    ? p.modelLimits.flatMap((m) => { const match = text(object(m).match, 200); return match === undefined ? [] : [{ ...limits(m), match }]; })
    : undefined;
  const discover = p.discover === undefined ? undefined : compact({ freeOnly: bool(object(p.discover).freeOnly), stripPrefix: text(object(p.discover).stripPrefix, 100) });
  return compact<ProviderDef>({
    id: p.id, name: text(p.name, 100), baseUrl: address(p.baseUrl), enabled: bool(p.enabled), models: strings(p.models),
    limits: limits(p.limits), cap: limits(p.cap), modelLimits, discover,
    params: params.length ? Object.fromEntries(params) : undefined,
    reset: p.reset === 'utc' || p.reset === 'pacific' ? p.reset : undefined,
    keyless: bool(p.keyless), streamUsage: bool(p.streamUsage), tools: bool(p.tools),
    context: typeof p.context === 'number' ? p.context : undefined, modelFile: text(p.modelFile, 200),
  });
}

export function cleanUser(raw: unknown): UserConfig {
  const u = object(raw);
  let proxy: string | undefined;
  if (typeof u.proxy === 'string') {
    try {
      const url = new URL(u.proxy);
      url.username = '';
      url.password = '';
      proxy = text(`${url.protocol}//${url.host}`);
    } catch { /* not an address */ }
  }
  return compact<UserConfig>({
    providers: Array.isArray(u.providers) ? u.providers.map(provider).filter((p): p is ProviderDef => !!p) : undefined,
    ranking: strings(u.ranking), exclude: strings(u.exclude), order: strings(u.order), proxy,
  });
}

/** Preferences that travel with the file. */
export const PREFERENCE_KEYS = ['ai.enabled', 'ai.chat.defaultMode', 'ai.chat.temperature', 'ai.chat.maxTokens', 'ai.chat.autoContext', 'ai.chat.dotnetKnowledge', 'ai.chat.history', 'ai.chat.fontSize'] as const;

function preferences(raw: unknown): SettingsFile['preferences'] {
  const o = object(raw);
  const out: SettingsFile['preferences'] = {};
  for (const k of PREFERENCE_KEYS) {
    const v = o[k];
    if (typeof v === 'boolean' || typeof v === 'number' || (typeof v === 'string' && text(v, 40) !== undefined)) out[k] = v as string | number | boolean;
  }
  return out;
}

export function settingsFile(user: UserConfig, values: Record<string, unknown>): string {
  const file: SettingsFile = { kind: 'kekenik-ai-settings', version: 1, user: cleanUser(user), preferences: preferences(values) };
  return JSON.stringify(file, null, 2);
}

/** Imported entries replace fields of the existing ones; other providers stay. */
export function mergeUser(current: UserConfig, next: UserConfig): UserConfig {
  const providers = [...(current.providers ?? [])];
  for (const p of next.providers ?? []) {
    const i = providers.findIndex((x) => x.id === p.id);
    if (i < 0) providers.push(p);
    else providers[i] = { ...providers[i], ...p };
  }
  return { ...current, ...next, providers };
}

/**
 * Reads a settings file. `accepted` = providers the user already agreed to send code to: the file cannot switch on any
 * other one (the user ticks it on the Providers page).
 */
export function readSettingsFile(json: string, accepted: string[], currentUrls: Record<string, string | undefined> = {}): SettingsFile & { revoked: string[] } {
  let raw: Record<string, unknown>;
  try {
    raw = object(JSON.parse(json));
  } catch {
    throw new Error('This file is not valid JSON.');
  }
  if (raw.kind !== 'kekenik-ai-settings' || raw.version !== 1) throw new Error('This is not a Kekenik AI settings file.');
  const user = cleanUser(raw.user);
  // Consent was given for an address: an entry that points somewhere else is switched off and must be accepted again.
  const revoked = (user.providers ?? []).filter((p) => p.baseUrl !== undefined && p.baseUrl !== currentUrls[p.id]).map((p) => p.id);
  user.providers = user.providers?.map((p) =>
    revoked.includes(p.id) || (p.enabled && p.id !== 'local' && !accepted.includes(p.id)) ? { ...p, enabled: false } : p);
  return { kind: 'kekenik-ai-settings', version: 1, user, preferences: preferences(raw.preferences), revoked };
}
