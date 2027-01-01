import { encodeTokens, NGRAM_ORDER, NL } from '../index/extract';
import { ngramKey } from '../index/projectIndex';
import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';

export const MIN_SUPPORT = 3;
export const MIN_PROB = 0.72;
const MAX_LEN = 4;
const PLACEHOLDER = /^ ?(?:"s"|'c'|0|#)$/;

/** Short continuations (≤ 4 tokens) from token n-grams of the project's code; shown only when one continuation clearly dominates. */
export class NgramSource implements SuggestionSource {
  readonly id = 'ngram';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    if (!ctx.project || signal.aborted) return;
    if (!/^[)\]};,\s]*$/.test(ctx.lineAfter)) { ctx.why?.('text-after-caret'); return; }
    const head = ctx.before.slice(0, ctx.before.length - ctx.partial.length);
    const trailing = /\s*$/.exec(head)?.[0] ?? '';
    const toks = encodeTokens(head.slice(-900), 400).slice(2); // the first tokens of a cut window may be torn
    if (toks.length < NGRAM_ORDER) { ctx.why?.('too-little-code'); return; }
    if (trailing.includes('\n')) toks.push(NL);
    // table of the current file (the index only holds the other files' n-grams: no double counting while typing)
    const local = new Map<string, Map<string, number>>();
    const mine = encodeTokens(head, 6000);
    for (let i = NGRAM_ORDER; i < mine.length; i++) { const k = ngramKey(mine, i); const m = local.get(k) ?? local.set(k, new Map()).get(k)!; m.set(mine[i], (m.get(mine[i]) ?? 0) + 1); }
    const after = encodeTokens(ctx.text.slice(ctx.offset), 6000);
    for (let i = NGRAM_ORDER; i < after.length; i++) { const k = ngramKey(after, i); const m = local.get(k) ?? local.set(k, new Map()).get(k)!; m.set(after[i], (m.get(after[i]) ?? 0) + 1); }
    const next = (c: string[]): Map<string, number> | undefined => {
      const a = ctx.project!.ngramNext(c);
      const b = c.length >= NGRAM_ORDER ? local.get(c.slice(-NGRAM_ORDER).map((t) => t.trim()).join('\u0001')) : undefined;
      if (!a && !b) return undefined;
      const sum = new Map(a);
      if (b) for (const [t, n] of b) sum.set(t, (sum.get(t) ?? 0) + n);
      return sum;
    };

    const wantSpace = trailing.length > 0 && !trailing.includes('\n');
    const chain: string[] = [];
    let conf = 1;
    let support = Infinity;
    let c = toks;
    for (let step = 0; step < MAX_LEN; step++) {
      if (signal.aborted) return;
      const dist = next(c);
      if (!dist) break;
      let total = 0;
      for (const n of dist.values()) total += n;
      let best: [string, number] | null = null;
      for (const [t, n] of dist) {
        if (t === NL || PLACEHOLDER.test(t)) continue;
        if (step === 0) { if (t.startsWith(' ') !== wantSpace && !(ctx.partial && !t.startsWith(' ') && !wantSpace)) continue; if (!t.trim().startsWith(ctx.partial)) continue; }
        if (!best || n > best[1]) best = [t, n];
      }
      if (!best || total < MIN_SUPPORT) { if (!step) ctx.why?.('too-few-examples'); break; }
      const p = best[1] / total;
      if (p < MIN_PROB) { if (!step) ctx.why?.('continuations-differ'); break; }
      conf = Math.min(conf, p);
      support = Math.min(support, total);
      chain.push(best[0]);
      c = [...c, best[0]];
      if (/^ ?[;{}]$/.test(best[0])) break;
    }
    if (!chain.length) { ctx.why?.('no-continuation'); return; }
    const text = chain.map((t, i) => (i === 0 ? t.trimStart() : t)).join('');
    if (text.trim().length < 2 || text === ctx.partial) return;
    yield { text, sourceId: this.id, pattern: 'ngram.short', confidence: Math.min(0.9, conf * Math.min(1, support / 6)) };
  }
}
