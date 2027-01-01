import { fnv1a } from '../storage';
import { applyStyle } from '../style/apply';
import type { StyleValues } from '../style/model';
import type { BehaviorStats } from './behavior';
import type { GhostDiagnostics } from './diag';
import type { CompletionContext, Suggestion, SuggestionSource } from './types';

export interface SymbolGate { isKnown(name: string, ctx: CompletionContext): boolean }
export interface OrchestratorDeps {
  sources(): SuggestionSource[];
  /** Resolved user style for this request (`.editorconfig` > file > project > global). `null` = leave generated code as written. */
  style?(ctx: CompletionContext): StyleValues | null;
  behavior?(): BehaviorStats | null;
  /** Non-null only while debugging: collects why nothing was offered. */
  diag?(): GhostDiagnostics | null;
  gate?: SymbolGate;
  delayMs(): number;
  /** Anything scoring below this is never shown. */
  minScore?: number;
  maxResults?: number;
  /** Soft time budget per source; the source is aborted afterwards and whatever it produced so far is used. */
  sourceBudgetMs?: number;
  /** Changes whenever the project index changes (invalidates the cache). */
  version?(): number;
  now?(): number;
  onError?(sourceId: string, e: unknown): void;
  /** Called after statistics changed (the caller schedules a save). */
  onFeedback?(): void;
}

const WEIGHTS: Record<string, number> = { guard: 1, repeat: 1, mvvm: 1, assign: 1, args: 1, lines: 0.95, body: 0.95, ngram: 0.9 };
const CACHE_MAX = 40;
const CACHE_TTL = 20_000;
const norm = (t: string): string => t.replace(/\s+/g, '');

/**
 * The single place where ghost-text suggestions are made: debounce, cancellation, cache, scoring, de-duplication, symbol gate
 * and the user's style. Sources only *propose*; model-backed sources (layer 2) are just more entries of `sources()`.
 */
export class GhostOrchestrator {
  private cache = new Map<string, { at: number; items: Suggestion[] }>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private failures = new Map<string, { n: number; until: number }>();
  private live = new Set<AbortController>();
  private cancelers = new Set<() => void>();
  disposed = false;
  constructor(private readonly deps: OrchestratorDeps) {}

  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }
  resources(): { timers: number; inflight: number; cached: number } { return { timers: this.timers.size, inflight: this.live.size, cached: this.cache.size }; }

  private sleep(ms: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => { this.timers.delete(t); this.cancelers.delete(onAbort); signal.removeEventListener('abort', onAbort); resolve(true); }, ms);
      const onAbort = (): void => { clearTimeout(t); this.timers.delete(t); this.cancelers.delete(onAbort); resolve(false); };
      this.timers.add(t);
      this.cancelers.add(onAbort);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * The debounce on its own. The Monaco adapter waits here *before* it builds the (whole-file) context, so a burst of keystrokes costs
   * nothing but a timer; only the request that survives the pause is analysed. `false` = cancelled / disposed.
   */
  settle(trigger: 'auto' | 'explicit', signal: AbortSignal): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return this.sleep(trigger === 'explicit' ? 0 : this.deps.delayMs(), signal);
  }

  /** Never throws. Resolves to `[]` when cancelled, outside code, or nothing is confident enough. `settled`: the caller already waited in `settle()`. */
  async suggest(ctx: CompletionContext, signal: AbortSignal, opts: { settled?: boolean } = {}): Promise<Suggestion[]> {
    if (this.disposed || signal.aborted) return [];
    const diag = this.deps.diag?.() ?? null;
    diag?.begin();
    if (!ctx.inCode) { diag?.note('request', 'not-in-code'); return []; }
    const wanted = (s: SuggestionSource): boolean => { try { return s.isEnabled() && (s.appliesTo?.(ctx) ?? true); } catch { return false; } };
    const sources = this.deps.sources().filter((s) => wanted(s) && !this.isBenched(s.id) && !(ctx.listItem && s.slow));
    if (!sources.length) { diag?.note('request', 'no-source-enabled'); return []; }
    if (!opts.settled && !(await this.sleep(ctx.trigger === 'explicit' ? 0 : this.deps.delayMs(), signal))) return [];
    if (signal.aborted || this.disposed) return [];
    const style = this.deps.style?.(ctx) ?? null;
    const tagOf = (): string => sources.map((s) => s.cacheTag?.() ?? '').join('|');
    const tag = tagOf();
    const key = fnv1a(`${ctx.path}|${ctx.before.slice(-600)}|${ctx.after.slice(0, 120)}|${JSON.stringify(style)}|${this.deps.version?.() ?? 0}|${sources.map((s) => s.id + (s.cacheTag ? `:${s.cacheTag()}` : '')).join()}`);
    const hit = this.cache.get(key);
    if (hit && this.now() - hit.at < CACHE_TTL) { diag?.note('request', hit.items.length ? 'cache-hit' : 'cache-hit-empty'); this.cache.delete(key); this.cache.set(key, hit); return hit.items.map((x) => ({ ...x })); }
    ctx.style = style ?? undefined;

    const gather = new AbortController();
    this.live.add(gather);
    const onAbort = (): void => gather.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let raw: Suggestion[] = [];
    let ranSlow = false;
    try {
      const fast = sources.filter((s) => !s.slow);
      const slow = sources.filter((s) => s.slow);
      raw = (await Promise.all(fast.map((s) => this.collect(s, ctx, gather)))).flat();
      // Slow (model-backed) sources are asked only when the cheap pattern sources found nothing worth showing.
      if (slow.length && !signal.aborted && !this.finish(raw, ctx, style, null).length) {
        ranSlow = true;
        raw = raw.concat((await Promise.all(slow.map((s) => this.collect(s, ctx, gather)))).flat());
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      this.live.delete(gather);
    }
    if (signal.aborted || this.disposed) return [];
    // A setting that took a source out (a language switched off, the feature disabled) while it was answering: its late answer is dropped.
    const still = new Set(sources.filter(wanted).map((s) => s.id));
    if (still.size !== sources.length) raw = raw.filter((r) => still.has(r.sourceId));
    const items = this.finish(raw, ctx, style, diag);
    if (tagOf() !== tag) return items.map((x) => ({ ...x })); // the model was switched while this answer was being made: show it, never cache it
    if (ranSlow && !items.length) return items; // a model that timed out (cold start) must not poison the cache
    this.cache.set(key, { at: this.now(), items });
    if (this.cache.size > CACHE_MAX) this.cache.delete(this.cache.keys().next().value as string);
    return items.map((x) => ({ ...x }));
  }

  private isBenched(id: string): boolean { const f = this.failures.get(id); return !!f && f.n >= 5 && this.now() < f.until; }

  private async collect(source: SuggestionSource, ctx: CompletionContext, gather: AbortController): Promise<Suggestion[]> {
    const out: Suggestion[] = [];
    const budget = source.budgetMs ?? this.deps.sourceBudgetMs ?? 150;
    const child = new AbortController();
    const link = (): void => child.abort();
    gather.signal.addEventListener('abort', link, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const diag = this.deps.diag?.() ?? null;
    let said = false;
    const own = diag ? { ...ctx, why: (code: string): void => { said = true; diag.note(source.id, code); } } : ctx;
    const run = (async () => {
      try {
        for await (const s of source.provide(own, child.signal)) {
          if (child.signal.aborted) break;
          out.push(s);
          if (out.length >= 4) break;
        }
        this.failures.delete(source.id);
      } catch (e) {
        // A broken source must never break completion (and certainly not Roslyn's): count it, bench it after repeated failures.
        const f = this.failures.get(source.id) ?? { n: 0, until: 0 };
        this.failures.set(source.id, { n: f.n + 1, until: this.now() + 60_000 });
        try { this.deps.onError?.(source.id, e); } catch { /* ignore */ }
      }
    })();
    const limit = new Promise<void>((resolve) => { timer = setTimeout(() => { child.abort(); resolve(); }, budget); this.timers.add(timer); });
    await Promise.race([run, limit]);
    if (timer) { clearTimeout(timer); this.timers.delete(timer); }
    gather.signal.removeEventListener('abort', link);
    if (diag && !out.length && !said) diag.note(source.id, child.signal.aborted ? 'timeout-or-cancelled' : 'no-match');
    return out.map((s) => ({ ...s, sourceId: source.id }));
  }

  private finish(raw: Suggestion[], ctx: CompletionContext, style: StyleValues | null, diag: GhostDiagnostics | null): Suggestion[] {
    const behavior = this.deps.behavior?.() ?? null;
    const min = this.deps.minScore ?? 0.55;
    const scored: Suggestion[] = [];
    for (const r of raw) {
      if (!r.text.trim() || !(r.confidence > 0)) continue;
      let text = r.text;
      if (style) { try { text = applyStyle(text, style, { baseIndent: ctx.indent, nullEqualityProven: r.generatedNullGuard === true }); } catch { /* keep as generated */ } }
      if (ctx.partial && !text.startsWith(ctx.partial)) { diag?.note(r.sourceId, 'filtered:partial'); continue; }
      if (ctx.partial === text) { diag?.note(r.sourceId, 'filtered:already-typed'); continue; }
      if (ctx.after.startsWith(text.slice(ctx.partial.length)) && text.length > ctx.partial.length) { diag?.note(r.sourceId, 'filtered:already-there'); continue; }
      if (r.symbols?.length && this.deps.gate && !r.symbols.every((n) => this.deps.gate!.isKnown(n, ctx))) { diag?.note(r.sourceId, 'filtered:unknown-symbol'); continue; }
      const mult = behavior ? behavior.multiplier(r.sourceId, r.pattern) : 1;
      const score = Math.min(1, r.confidence) * (WEIGHTS[r.sourceId] ?? 0.9) * mult;
      if (score < min) { diag?.note(r.sourceId, mult < 1 ? 'filtered:low-score-after-rejections' : 'filtered:low-score'); continue; }
      scored.push({ ...r, text, score });
    }
    scored.sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
    const out: Suggestion[] = [];
    for (const s of scored) {
      const n = norm(s.text);
      if (out.some((o) => { const m = norm(o.text); return m === n || (m.startsWith(n) && (o.score ?? 0) - (s.score ?? 0) < 0.15) || (n.startsWith(m) && (o.score ?? 0) - (s.score ?? 0) < 0.15); })) continue;
      out.push(s);
      if (out.length >= (this.deps.maxResults ?? 3)) break;
    }
    return out;
  }

  // ── feedback (statistics only) ──
  shown(s: Suggestion): void { this.deps.behavior?.()?.shown(s.sourceId, s.pattern);  this.deps.onFeedback?.(); }
  accepted(s: Suggestion, partial = false): void { this.deps.behavior?.()?.accepted(s.sourceId, s.pattern, partial);  this.deps.onFeedback?.(); }
  rejected(s: Suggestion): void { this.deps.behavior?.()?.rejected(s.sourceId, s.pattern);  this.deps.onFeedback?.(); }
  editedAfterAccept(s: Suggestion): void { this.deps.behavior?.()?.edited(s.sourceId, s.pattern); this.cache.clear(); this.deps.onFeedback?.(); }

  invalidate(): void { this.cache.clear(); }
  /** Cancels everything in flight and frees the cache; the instance is unusable afterwards. */
  dispose(): void {
    this.disposed = true;
    for (const c of this.live) c.abort();
    this.live.clear();
    for (const c of [...this.cancelers]) c();
    this.cancelers.clear();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.cache.clear();
    this.failures.clear();
  }
}
