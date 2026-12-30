import { tokenize } from './csTokens';
import { KEYWORDS } from './style/structure';
import { fnv1a } from './storage';

/** Acceptance statistics (hashed keys only — no identifiers or code are stored). */
export interface AcceptStats {
  v: 1;
  items: Record<string, { n: number; t: number }>;
  ctx: Record<string, Record<string, number>>;
}
export const emptyAccept = (): AcceptStats => ({ v: 1, items: {}, ctx: {} });
export const MAX_ITEMS = 4000;
export const MAX_CTX = 600;
const MAX_PER_CTX = 40;
const HALF_LIFE_MS = 14 * 24 * 3600 * 1000;

export function sanitizeAccept(x: unknown): AcceptStats | null {
  if (!x || typeof x !== 'object') return null;
  const src = x as { items?: unknown; ctx?: unknown };
  if (!src.items || typeof src.items !== 'object' || !src.ctx || typeof src.ctx !== 'object') return null;
  const out = emptyAccept();
  for (const [k, v] of Object.entries(src.items as Record<string, unknown>)) {
    const o = v as { n?: unknown; t?: unknown } | null;
    if (/^[0-9a-f]{8}$/.test(k) && o && typeof o.n === 'number' && typeof o.t === 'number' && Number.isFinite(o.n) && Number.isFinite(o.t) && o.n > 0) out.items[k] = { n: Math.min(o.n, 1e6), t: o.t };
  }
  for (const [c, m] of Object.entries(src.ctx as Record<string, unknown>)) {
    if (!/^[0-9a-f]{8}$/.test(c) || !m || typeof m !== 'object') continue;
    const row: Record<string, number> = {};
    for (const [k, n] of Object.entries(m as Record<string, unknown>)) if (/^[0-9a-f]{8}$/.test(k) && typeof n === 'number' && Number.isFinite(n) && n > 0) row[k] = Math.min(n, 1e6);
    if (Object.keys(row).length) out.ctx[c] = row;
  }
  return out;
}

export interface RankItem { label: string | { label: string }; kind?: number; detail?: string; sortText?: string; preselect?: boolean }
export type Position = 'member' | 'new' | 'statement' | 'argument' | 'type' | 'other';
export interface RankContext { prevToken: string; position: Position; expectedType?: string }

export const labelOf = (it: RankItem): string => (typeof it.label === 'string' ? it.label : it.label.label);
/** `List<>` / `Foo(int x)` → `List` / `Foo` so overload and generic suffixes share statistics. */
export const bareLabel = (l: string): string => /^[@\p{L}_][\p{L}\p{N}_]*/u.exec(l)?.[0] ?? l;
export const itemKey = (it: RankItem): string => fnv1a(`${it.kind ?? 0}:${bareLabel(labelOf(it))}`);
export const ctxKey = (c: RankContext): string => fnv1a(`${c.position}|${c.prevToken}`);

/** Classifies the text on the line before the word being completed. Cheap: tokenizes one line only. */
export function contextFromPrefix(prefix: string, expectedType?: string): RankContext {
  const z = tokenize(prefix);
  const toks = z.tokens;
  const ctx = (position: Position, prevToken: string): RankContext => ({ position, prevToken, expectedType });
  if (!z.ok) return ctx('other', '');
  if (!toks.length) return ctx('statement', '');
  const last = toks[toks.length - 1];
  const prevTok = last.kind === 'id' ? (KEYWORDS.has(last.text) ? last.text : '<id>') : last.kind === 'punct' ? last.text : `<${last.kind}>`;
  if (last.kind === 'punct' && (last.text === '.' || last.text === '?.' || last.text === '::')) return ctx('member', last.text);
  if (last.kind === 'id' && last.text === 'new') return ctx('new', 'new');
  if (last.kind === 'punct' && [';', '{', '}'].includes(last.text)) return ctx('statement', last.text);
  if (last.kind === 'punct' && (last.text === ':' || last.text === '<')) return ctx('type', last.text);
  let depth = 0;
  for (const t of toks) if (t.kind === 'punct') { if (t.text === '(') depth++; else if (t.text === ')') depth--; }
  if (depth > 0) return ctx('argument', prevTok);
  return ctx('other', prevTok);
}

export function recordAccept(stats: AcceptStats, c: RankContext, it: RankItem, now: number): void {
  const k = itemKey(it);
  const cur = stats.items[k];
  stats.items[k] = { n: (cur ? decayed(cur.n, cur.t, now) : 0) + 1, t: now };
  const ck = ctxKey(c);
  const row = (stats.ctx[ck] ??= {});
  row[k] = (row[k] ?? 0) + 1;
  const keys = Object.keys(row);
  if (keys.length > MAX_PER_CTX) for (const d of keys.sort((a, b) => row[a] - row[b]).slice(0, keys.length - MAX_PER_CTX)) delete row[d];
  prune(stats, now);
}

const decayed = (n: number, t: number, now: number): number => n * Math.pow(0.5, Math.max(0, now - t) / HALF_LIFE_MS);

function prune(stats: AcceptStats, now: number): void {
  const ik = Object.keys(stats.items);
  if (ik.length > MAX_ITEMS) {
    const sorted = ik.sort((a, b) => decayed(stats.items[a].n, stats.items[a].t, now) - decayed(stats.items[b].n, stats.items[b].t, now));
    for (const k of sorted.slice(0, ik.length - Math.floor(MAX_ITEMS * 0.8))) delete stats.items[k];
  }
  const ck = Object.keys(stats.ctx);
  if (ck.length > MAX_CTX) {
    const size = (k: string): number => Object.values(stats.ctx[k]).reduce((a, b) => a + b, 0);
    for (const k of ck.sort((a, b) => size(a) - size(b)).slice(0, ck.length - Math.floor(MAX_CTX * 0.8))) delete stats.ctx[k];
  }
}

export interface RankOptions { now?: number; maxBoost?: number; minScore?: number; preselectScore?: number }

/**
 * Boosts items the user accepts often in this kind of position. ONLY `sortText` (and `preselect`) are changed — no item is
 * removed, added or re-labelled. Complexity O(n log k): fine for thousands of items.
 * Returns the number of boosted items.
 */
export function rankItems(items: RankItem[], c: RankContext, stats: AcceptStats, o: RankOptions = {}): number {
  const now = o.now ?? Date.now();
  const maxBoost = o.maxBoost ?? 8;
  const minScore = o.minScore ?? 0.8;
  const row = stats.ctx[ctxKey(c)];
  if (!row && Object.keys(stats.items).length === 0) return 0;
  const scored: { it: RankItem; s: number }[] = [];
  let anyPre = false;
  for (const it of items) {
    if (it.preselect) anyPre = true;
    const k = itemKey(it);
    const g = stats.items[k];
    const cx = row?.[k] ?? 0;
    if (!g && !cx) continue;
    // context counts carry no timestamp of their own: they fade with the item's last acceptance
    let s = (g ? Math.log2(1 + decayed(g.n, g.t, now)) : 0) + 2 * Math.log2(1 + (g ? decayed(cx, g.t, now) : cx));
    if (c.expectedType && it.detail && it.detail.includes(c.expectedType)) s += 1;
    if (s >= minScore) scored.push({ it, s });
  }
  if (!scored.length) return 0;
  scored.sort((a, b) => b.s - a.s);
  const top = scored.slice(0, maxBoost);
  top.forEach(({ it }, r) => { it.sortText = `!${String(r).padStart(2, '0')}_${it.sortText ?? labelOf(it)}`; });
  if (!anyPre && top[0].s >= (o.preselectScore ?? 2.5)) top[0].it.preselect = true;
  return top.length;
}
