import type { ContextSourceRegistry } from './registry';
import type { ContextBundle, ContextItem, ContextRequest } from './types';

/** Cheap token estimate (code averages ~3.5 characters per token). Used only for budgeting, never for billing. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 3.5);
export const tokensToChars = (tokens: number): number => Math.floor(tokens * 3.5);

/** Trims at a line boundary: a context item is never cut in the middle of a line (a half statement misleads the model). */
export function cutAtLine(text: string, from: 'start' | 'end'): string {
  if (from === 'end') { const nl = text.lastIndexOf('\n'); return nl > 0 ? text.slice(0, nl) : text; }
  const nl = text.indexOf('\n');
  return nl >= 0 && nl < text.length - 1 ? text.slice(nl + 1) : text;
}

export interface ContextBuilderOptions {
  /** A source that does not answer in time is ignored. */
  sourceTimeoutMs?: number;
}

/**
 * Collects items from every registered ContextSource (in parallel, each with a timeout and isolated failures) and packs them into
 * the token budget: highest priority first; an item that does not fit is trimmed if it allows it, otherwise dropped.
 */
export class ContextBuilder {
  constructor(private readonly sources: ContextSourceRegistry, private readonly opts: ContextBuilderOptions = {}) {}

  async build(req: ContextRequest, signal: AbortSignal): Promise<ContextBundle> {
    const errors: ContextBundle['errors'] = [];
    const timeout = this.opts.sourceTimeoutMs ?? 300;
    const lists = await Promise.all(
      this.sources.list().map(async (src): Promise<ContextItem[]> => {
        if (signal.aborted) return [];
        const child = new AbortController();
        const onAbort = (): void => child.abort();
        signal.addEventListener('abort', onAbort, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        const limit = new Promise<null>((resolve) => { timer = setTimeout(() => { child.abort(); resolve(null); }, timeout); });
        try {
          const r = await Promise.race([src.collect(req, child.signal), limit]);
          if (r === null) { if (!signal.aborted) errors.push({ source: src.id, message: `timed out after ${timeout} ms` }); return []; }
          return r;
        } catch (e) {
          if (!signal.aborted) errors.push({ source: src.id, message: e instanceof Error ? e.message : String(e) });
          return [];
        } finally {
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
        }
      }),
    );
    if (signal.aborted) return { items: [], usedTokens: 0, dropped: [], errors };
    const all = lists.flat().sort((a, b) => b.priority - a.priority || a.text.length - b.text.length);
    const items: ContextItem[] = [];
    const dropped: string[] = [];
    let used = 0;
    const seen = new Set<string>();
    for (const it of all) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      const cost = estimateTokens(it.text);
      const left = req.budgetTokens - used;
      if (cost <= left) { items.push(it); used += cost; continue; }
      if (it.trim && left >= 48) {
        const chars = tokensToChars(left);
        const text = cutAtLine(it.trim === 'start' ? it.text.slice(it.text.length - chars) : it.text.slice(0, chars), it.trim);
        if (!text.trim()) { dropped.push(it.id); continue; }
        items.push({ ...it, text });
        used += estimateTokens(text);
        continue;
      }
      dropped.push(it.id);
    }
    return { items, usedTokens: used, dropped, errors };
  }
}
