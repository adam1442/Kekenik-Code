/**
 * Behaviour learning for ghost text (statistics only, local, no code).
 * Per source and per pattern key (`guard.null`, `mvvm.inpc`, …) we count how often a suggestion was shown, accepted, accepted
 * in part, rejected, and edited right after it was accepted. The counters only scale the confidence of future suggestions
 * (multiplier 0.35 … 1.5) — they can hide a pattern the user keeps rejecting, never invent one.
 */
export interface Counts { shown: number; accepted: number; partial: number; rejected: number; edited: number }
export interface BehaviorData { v: 1; sources: Record<string, Counts>; patterns: Record<string, Counts> }

export const emptyCounts = (): Counts => ({ shown: 0, accepted: 0, partial: 0, rejected: 0, edited: 0 });
export const emptyBehavior = (): BehaviorData => ({ v: 1, sources: {}, patterns: {} });
const KEY_RE = /^[a-zA-Z0-9_.-]{1,48}$/;
const MAX_PATTERNS = 200;
const FIELDS = ['shown', 'accepted', 'partial', 'rejected', 'edited'] as const;

function cleanCounts(x: unknown): Counts | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as Record<string, unknown>;
  const c = emptyCounts();
  for (const f of FIELDS) { const v = o[f]; if (typeof v === 'number' && Number.isFinite(v) && v >= 0) c[f] = Math.min(v, 1e6); }
  return c;
}
function cleanMap(x: unknown): Record<string, Counts> {
  const out: Record<string, Counts> = {};
  if (x && typeof x === 'object') for (const [k, v] of Object.entries(x as Record<string, unknown>)) { const c = KEY_RE.test(k) ? cleanCounts(v) : null; if (c) out[k] = c; }
  return out;
}
export function sanitizeBehavior(x: unknown): BehaviorData | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as { sources?: unknown; patterns?: unknown };
  return { v: 1, sources: cleanMap(o.sources), patterns: cleanMap(o.patterns) };
}

/**
 * Smoothed acceptance quality in [0,1] (prior 0.5 with weight 4). Accepted = 1, partial = 0.5, edited-after-accept subtracts 0.5
 * (the user took it but had to fix it); a *rejected* suggestion counts fully against, an ignored one only a little.
 */
export function quality(c: Counts): number {
  const good = Math.max(0, c.accepted + 0.5 * c.partial - 0.5 * c.edited);
  const ignored = Math.max(0, c.shown - c.accepted - c.partial - c.rejected);
  const bad = c.rejected + 0.25 * ignored;
  return (good + 2) / (good + bad + 4);
}
/** < 5 impressions ⇒ neutral. */
export function multiplierOf(c: Counts | undefined): number {
  if (!c || c.shown < 5) return 1;
  return 0.35 + 1.15 * quality(c);
}

export class BehaviorStats {
  dirty = false;
  constructor(private data: BehaviorData = emptyBehavior()) {}

  private bump(src: string, pattern: string, f: keyof Counts, by = 1): void {
    if (!KEY_RE.test(src) || !KEY_RE.test(pattern)) return;
    for (const [map, key] of [[this.data.sources, src], [this.data.patterns, pattern]] as const) {
      const c = (map[key] ??= emptyCounts());
      c[f] += by;
    }
    this.dirty = true;
    const keys = Object.keys(this.data.patterns);
    if (keys.length > MAX_PATTERNS) for (const k of keys.sort((a, b) => this.data.patterns[a].shown - this.data.patterns[b].shown).slice(0, keys.length - MAX_PATTERNS)) delete this.data.patterns[k];
    // keep the numbers responsive to changing habits
    const c = this.data.sources[src];
    if (c.shown > 400) for (const m of [this.data.sources, this.data.patterns]) for (const v of Object.values(m)) for (const k of FIELDS) v[k] = Math.round(v[k] / 2);
  }
  shown(src: string, pattern: string): void { this.bump(src, pattern, 'shown'); }
  accepted(src: string, pattern: string, partial = false): void { this.bump(src, pattern, partial ? 'partial' : 'accepted'); }
  rejected(src: string, pattern: string): void { this.bump(src, pattern, 'rejected'); }
  /** The user changed the accepted text right away. */
  edited(src: string, pattern: string): void { this.bump(src, pattern, 'edited'); }

  /** Source × pattern. Geometric mean, so a bad pattern inside a good source is still dampened. */
  multiplier(src: string, pattern: string): number {
    return Math.sqrt(multiplierOf(this.data.sources[src])) * Math.sqrt(multiplierOf(this.data.patterns[pattern]));
  }
  snapshot(): BehaviorData { return this.data; }
  reset(): void { this.data = emptyBehavior(); this.dirty = true; }
}
