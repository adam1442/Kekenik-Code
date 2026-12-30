/** What a connection test measured on THIS system, kept per model file (setting `ai.local.measured`, JSON). */
export interface Measured {
  at: number;
  startupMs: number;
  firstTokenMs: number | null;
  totalMs: number;
  rssBytes: number | null;
  tokens: number | null;
  context: number;
  threads: number;
}

export type MeasuredMap = Record<string, Measured>;

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function parseMeasured(v: unknown): MeasuredMap {
  if (typeof v !== 'string') return {};
  try {
    const o: unknown = JSON.parse(v);
    if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
    const out: MeasuredMap = {};
    for (const [file, raw] of Object.entries(o as Record<string, unknown>)) {
      const r = raw as Record<string, unknown> | null;
      if (!r || typeof r !== 'object') continue;
      const startupMs = num(r.startupMs); const totalMs = num(r.totalMs); const at = num(r.at);
      if (startupMs === null || totalMs === null || at === null) continue;
      out[file] = { at, startupMs, totalMs, firstTokenMs: num(r.firstTokenMs), rssBytes: num(r.rssBytes), tokens: num(r.tokens), context: num(r.context) ?? 0, threads: num(r.threads) ?? 0 };
    }
    return out;
  } catch { return {}; }
}

/** At most 12 files are remembered (the most recent). */
export function withMeasured(map: MeasuredMap, file: string, m: Measured): MeasuredMap {
  const next: MeasuredMap = { ...map, [file]: m };
  const keys = Object.keys(next).sort((a, b) => next[b].at - next[a].at);
  for (const k of keys.slice(12)) delete next[k];
  return next;
}

export const withoutMeasured = (map: MeasuredMap, file: string): MeasuredMap => { const n = { ...map }; delete n[file]; return n; };

/** Generated tokens per second after the first token (null when it cannot be told). */
export function tokensPerSecond(m: Measured): number | null {
  if (!m.tokens || m.tokens < 2 || m.firstTokenMs === null) return null;
  const dt = m.totalMs - m.firstTokenMs;
  return dt > 0 ? Math.round(((m.tokens - 1) / (dt / 1000)) * 10) / 10 : null;
}
