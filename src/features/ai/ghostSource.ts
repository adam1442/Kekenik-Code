import type { CompletionContext, Suggestion, SuggestionSource } from '@/features/smartcomplete/ghost/types';
import { tokensToChars } from './context';
import { cleanCompletion, windowAround } from './fim';
import type { TaskRouter } from './router';
import { isAbort, type ContextItem } from './types';
import type { LocalSettings } from './providers/local/settings';

export interface ModelSourceDeps {
  router: TaskRouter;
  settings(): LocalSettings;
  powerSave(): boolean;
  /** Layer 1's portable gate (`useSmartStatus.engineAllowed`): false = the program folder is not writable, nothing may be downloaded or run. Default: allowed. */
  engineAllowed?(): boolean;
  /** Related code from other files (a ContextBuilder result mapped to `{filename, text}`); optional. `budgetTokens` is carved out of the model's context. */
  extra?(ctx: CompletionContext, signal: AbortSignal, budgetTokens: number): Promise<ContextItem[]>;
}

/**
 * Layer 2 as a ghost-text `SuggestionSource`. The orchestrator owns debounce, cancellation, style, de-duplication, scoring and
 * learning; this class only turns the code around the caret into a FIM request and the answer into a `Suggestion`.
 * `slow` makes the orchestrator ask it only when the cheap pattern sources found nothing, and `budgetMs` gives it its own time budget.
 */
export class ModelSource implements SuggestionSource {
  readonly id = 'model';
  readonly slow = true;
  constructor(private readonly deps: ModelSourceDeps) {}

  get budgetMs(): number { return this.deps.settings().timeoutMs; }

  isEnabled(): boolean {
    const s = this.deps.settings();
    return s.enabled && s.model !== '' && !this.deps.powerSave() && (this.deps.engineAllowed?.() ?? true) && this.deps.router.tryResolve('inlineCompletion') !== null;
  }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncIterable<Suggestion> {
    const s = this.deps.settings();
    // Only where a continuation makes sense: nothing (or only closing brackets) after the caret on this line.
    if (!/^[\s)\]};,]*$/.test(ctx.lineAfter)) return;
    const extraTokens = this.deps.extra && s.relatedCode ? Math.min(384, Math.floor(s.context / 8)) : 0;
    const chars = tokensToChars(Math.max(256, s.context - s.maxTokens - 96 - extraTokens));
    const { prefix, suffix } = windowAround(ctx.text, ctx.offset, chars);
    if (prefix.trim().length < 8) return;
    const child = new AbortController();
    const link = (): void => child.abort();
    signal.addEventListener('abort', link, { once: true });
    let raw = '';
    try {
      const related = extraTokens > 0 ? await this.deps.extra!(ctx, child.signal, extraTokens) : [];
      const extra = related.length > 0 ? related.map((i) => ({ filename: i.label, text: i.text })) : undefined;
      for await (const c of this.deps.router.fim('inlineCompletion', { prefix, suffix, maxTokens: s.maxTokens, temperature: 0, language: 'csharp', path: ctx.path, extra }, child.signal)) {
        if (c.type !== 'text') continue;
        raw += c.text;
        if (raw.split('\n').length > s.maxLines + 1) { child.abort(); break; } // enough lines: stop generating
      }
    } catch (e) {
      if (signal.aborted || isAbort(e)) return;
      throw e; // counted by the orchestrator (benched after repeated failures); never reaches the editor
    } finally {
      signal.removeEventListener('abort', link);
      child.abort();
    }
    if (signal.aborted) return;
    const text = cleanCompletion(raw, { suffix, maxLines: s.maxLines });
    if (!text) return;
    yield { text: ctx.partial + text, sourceId: this.id, pattern: 'model.fim', confidence: Math.min(0.8, 0.62 + Math.min(text.length, 40) / 200) };
  }
}
