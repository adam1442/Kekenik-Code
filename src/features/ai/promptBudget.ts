/**
 * How much code this PC can read inside the time limit. Only ever shrinks what the user configured. The value moves in steps
 * and with hysteresis, because every change moves the start of the prompt window and costs one uncached request.
 */
export const MIN_PROMPT_TOKENS = 192;
const STEP = 64;
/** Share of the time limit available for reading: the rest is for waiting, generating and a slower moment. */
const READ_SHARE = 0.6;
/** A handful of tokens says nothing about the speed (the fixed cost dominates). */
const MIN_SAMPLE = 64;

export class PromptBudget {
  private cap = Infinity;

  tokens(configured: number): number { return Math.max(MIN_PROMPT_TOKENS, Math.min(configured, this.cap)); }

  /** llama-server's own timing of one request: uncached prompt tokens and the milliseconds they took. */
  measured(tokens: number, ms: number, timeoutMs: number): void {
    if (tokens < MIN_SAMPLE || !(ms > 0)) return;
    const fit = Math.max(MIN_PROMPT_TOKENS, Math.floor(((tokens / ms) * timeoutMs * READ_SHARE) / STEP) * STEP);
    if (fit < this.cap || fit >= this.cap * 1.5) this.cap = fit;
  }

  /** The time limit passed without a single token. */
  timedOut(configured: number): void {
    this.cap = Math.max(MIN_PROMPT_TOKENS, Math.floor((this.tokens(configured) * 0.75) / STEP) * STEP);
  }

  reset(): void { this.cap = Infinity; }
}
