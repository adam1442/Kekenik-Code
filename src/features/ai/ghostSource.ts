import type { CompletionContext, Suggestion, SuggestionSource } from '@/features/smartcomplete/ghost/types';
import { tokensToChars } from './context';
import { cleanCompletion, stableWindow } from './fim';
import { PromptBudget } from './promptBudget';
import type { TaskRouter } from './router';
import { balance, completeAt, unknownMember } from './postprocess';
import { isAbort, type ContextItem } from './types';
import type { LocalSettings } from './providers/local/settings';

export interface ModelSourceDeps {
  router: TaskRouter;
  settings(): LocalSettings;
  powerSave(): boolean;
  /** Layer 1's portable gate (`useSmartStatus.engineAllowed`): false = the program folder is not writable, nothing may be downloaded or run. Default: allowed. */
  engineAllowed?(): boolean;
  /** Related code from other files (a ContextBuilder result mapped to `{filename, text}`); optional. `budgetTokens` is carved out of the model's context. */
  extra?(ctx: CompletionContext, signal: AbortSignal, budgetTokens: number, windowStart: number): Promise<ContextItem[]>;
  /** Member names Roslyn listed for the `x.` just before the caret (when the host has them); lets a made-up member be rejected. */
  roslynMembersAtCaret?(ctx: CompletionContext): ReadonlySet<string> | null;
  /** Why there is no model suggestion, for the status bar; `null` = the model answered. */
  note?(n: 'timeout' | 'loading' | 'error' | null): void;
  /** Is the model server still loading its model? Asked only when an answer is slow. */
  isLoading?(): Promise<boolean>;
  /** Test hook: how the debounce waits. */
  sleep?(ms: number, signal: AbortSignal): Promise<boolean>;
}

/** Resolves true after `ms`, false when aborted first. */
export const abortableSleep = (ms: number, signal: AbortSignal): Promise<boolean> => new Promise((resolve) => {
  if (signal.aborted) { resolve(false); return; }
  const t = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(true); }, ms);
  const onAbort = (): void => { clearTimeout(t); resolve(false); };
  signal.addEventListener('abort', onAbort, { once: true });
});

const isXaml = (path: string): boolean => /\.xaml$/i.test(path);

/**
 * Layer 2 as a ghost-text `SuggestionSource`. The orchestrator owns debounce, cancellation, style, de-duplication, scoring and
 * learning; this class only turns the code around the caret into a FIM request and the answer into a `Suggestion`.
 * `slow` makes the orchestrator ask it only when the cheap pattern sources found nothing, and `budgetMs` gives it its own time budget.
 */
export class ModelSource implements SuggestionSource {
  readonly id = 'model';
  readonly slow = true;
  readonly budget = new PromptBudget();
  private measuredFor = '';
  private related: { key: string; member: string; items: ContextItem[] } | null = null;
  constructor(private readonly deps: ModelSourceDeps) {}

  /** The selected model and every setting that changes what is generated: switching either never serves a cached answer of the old one. */
  cacheTag(): string {
    const s = this.deps.settings();
    // model, limits, languages and the FIM token set chosen for THIS model: each changes whether or what the model answers
    return `${s.model}|${s.maxTokens}|${s.maxLines}|${s.multiline ? 1 : 0}|${s.context}|${s.promptTokens}|${s.suffixTokens}|${s.relatedCode ? 1 : 0}|${s.langCs ? 1 : 0}${s.langXaml ? 1 : 0}|${s.customFim[s.model] ?? ''}`;
  }

  /** The per-language switches, evaluated before any cached answer is served. */
  appliesTo(ctx: CompletionContext): boolean { const s = this.deps.settings(); return isXaml(ctx.path) ? s.langXaml : s.langCs; }

  /** A little more than `provide`'s own limit, so that a timeout is seen (and explained) here and not cut off from outside. */
  get budgetMs(): number { const s = this.deps.settings(); return s.timeoutMs + s.debounceMs + 250; }

  isEnabled(): boolean {
    const s = this.deps.settings();
    return s.enabled && s.model !== '' && !(this.deps.powerSave() && s.powerSave !== 'allow') && (this.deps.engineAllowed?.() ?? true) && this.deps.router.tryResolve('inlineCompletion') !== null;
  }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncIterable<Suggestion> {
    const s = this.deps.settings();
    const tag = this.cacheTag();
    const xaml = isXaml(ctx.path);
    if (!this.appliesTo(ctx)) return;
    // Only where a continuation makes sense: nothing (or only closing brackets) after the caret on this line.
    if (!/^[\s)\]};,]*$/.test(ctx.lineAfter)) return;
    const maxLines = s.multiline ? s.maxLines : 1;
    // Fast typing never reaches the model: wait, and give up silently when the user typed on.
    if (s.debounceMs > 0 && !(await (this.deps.sleep ?? abortableSleep)(s.debounceMs, signal))) return;
    // Another model or thread count reads at another speed.
    const speedKey = `${s.model}|${s.threads}|${s.timeoutMs}`;
    if (speedKey !== this.measuredFor) { this.budget.reset(); this.measuredFor = speedKey; }
    const total = Math.max(128, Math.min(this.budget.tokens(s.promptTokens), s.context - s.maxTokens - 96));
    const extraTokens = this.deps.extra && s.relatedCode ? Math.min(384, Math.floor(total / 4)) : 0;
    const sufTokens = Math.min(s.suffixTokens, Math.floor(total / 8));
    const { prefix, suffix } = stableWindow(ctx.text, ctx.offset, tokensToChars(total - extraTokens - sufTokens), tokensToChars(sufTokens));
    if (prefix.trim().length < 8) return;
    const child = new AbortController();
    const link = (): void => child.abort();
    signal.addEventListener('abort', link, { once: true });
    let raw = '';
    // A healthy server stops at `maxTokens` (a token is ~2-4 characters); a broken one may not. Past this size the answer is a runaway: stop
    // reading, show nothing (also keeps the per-chunk scans below from becoming quadratic).
    const hardCap = Math.max(2000, s.maxTokens * 16);
    let runaway = false;
    let answered = false;
    let timedOut = false;
    let slowTimer: ReturnType<typeof setTimeout> | undefined;
    let limit: ReturnType<typeof setTimeout> | undefined;
    const reportIfLoading = async (): Promise<boolean> => {
      const loading = (await this.deps.isLoading?.().catch(() => false)) ?? false;
      if (loading && !answered) this.deps.note?.('loading');
      return loading;
    };
    try {
      limit = setTimeout(() => { timedOut = true; child.abort(); }, s.timeoutMs);
      slowTimer = setTimeout(() => void reportIfLoading(), Math.min(1500, s.timeoutMs / 2));
      // Related code sits in front of the prefix: it is chosen once per window and member, or typing would move it and
      // throw the whole prompt cache away.
      const windowStart = ctx.offset - prefix.length;
      const key = `${ctx.path}|${windowStart}|${extraTokens}`;
      // A half-typed line can hide the member from the parser for a moment: only a *different* member counts.
      const member = ctx.member?.name ?? '';
      if (extraTokens > 0 && (this.related?.key !== key || (member !== '' && this.related.member !== member))) {
        const items = await this.deps.extra!(ctx, child.signal, extraTokens, windowStart);
        if (child.signal.aborted) return;
        this.related = { key, member, items: [...items].sort((a, b) => a.label.localeCompare(b.label)) };
      }
      const related = extraTokens > 0 ? this.related!.items : [];
      if (signal.aborted) return;
      const extra = related.length > 0 ? related.map((i) => ({ filename: i.label, text: i.text })) : undefined;
      for await (const c of this.deps.router.fim('inlineCompletion', { prefix, suffix, maxTokens: s.maxTokens, temperature: 0, language: xaml ? 'xaml' : 'csharp', path: ctx.path, extra }, child.signal)) {
        if (c.type !== 'text') continue;
        if (!answered) {
          answered = true;
          this.deps.note?.(null);
          if (c.timing) this.budget.measured(c.timing.promptTokens, c.timing.promptMs, s.timeoutMs);
        }
        raw += c.text;
        if (raw.length > hardCap) { runaway = true; child.abort(); break; }
        // Stop generating as soon as the answer is a complete statement / block, or enough lines exist (the model is not asked for more).
        if (raw.split('\n').length > maxLines + 1 || (!s.multiline && raw.includes('\n')) || completeAt(raw) >= 0) { child.abort(); break; }
      }
    } catch (e) {
      // The model (or a setting that changes the output) was switched while this request ran: the old process is stopped on purpose,
      // so its failure says nothing about the new model and must not count towards benching the source.
      if (signal.aborted || isAbort(e) || this.cacheTag() !== tag) return;
      this.deps.note?.('error');
      throw e; // counted by the orchestrator (benched after repeated failures); never reaches the editor
    } finally {
      clearTimeout(limit);
      clearTimeout(slowTimer);
      // No token within the limit (not simply because the user typed on): say why, and send less next time unless it was loading.
      if (timedOut && !answered && this.cacheTag() === tag) {
        void reportIfLoading().then((loading) => { if (!loading) { this.deps.note?.('timeout'); this.budget.timedOut(s.promptTokens); } });
      }
      signal.removeEventListener('abort', link);
      child.abort();
    }
    if (signal.aborted || runaway) return;
    const text = this.finish(raw, ctx, suffix, maxLines, s.multiline);
    if (!text) return;
    yield { text: ctx.partial + text, sourceId: this.id, pattern: 'model.fim', confidence: Math.min(0.8, 0.62 + Math.min(text.length, 40) / 200) };
  }

  /** Raw model output → the text to show, or '' (see `postprocess.ts`). */
  finish(raw: string, ctx: CompletionContext, suffix: string, maxLines: number, multiline: boolean): string {
    const cut = completeAt(raw.replace(/\r\n?/g, '\n'));
    let text = cleanCompletion(cut >= 0 ? raw.replace(/\r\n?/g, '\n').slice(0, cut) : raw, { suffix, maxLines });
    if (!text) return '';
    if (multiline) text = balance(text, ctx.indent);
    else { text = text.split('\n')[0].trimEnd(); if (balance(text, ctx.indent) !== text) return ''; }
    if (!text.trim()) return '';
    const bad = unknownMember({ text: ctx.partial + text, enclosingType: ctx.type?.name, index: ctx.project, roslynMembersAtCaret: this.deps.roslynMembersAtCaret?.(ctx) ?? null, afterDot: /[\p{L}\p{N}_)\]]\.$/u.test(ctx.lineBefore.slice(0, ctx.lineBefore.length - ctx.partial.length)) });
    return bad ? '' : text;
  }
}
