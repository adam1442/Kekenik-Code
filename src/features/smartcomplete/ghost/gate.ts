import { KEYWORDS } from '../style/structure';
import type { SymbolGate } from './orchestrator';
import type { CompletionContext } from './types';

/**
 * Names Roslyn offered recently (fed from the completion adapter's hook). A suggestion may only introduce a symbol that is
 * declared in the project, a local/parameter, a keyword, or one of these candidates.
 */
export class RoslynCandidates {
  private names = new Set<string>();
  constructor(private readonly max = 4000) {}
  add(labels: Iterable<string>): void {
    for (const l of labels) {
      const bare = /^[@\p{L}_][\p{L}\p{N}_]*/u.exec(l)?.[0];
      if (!bare) continue;
      this.names.delete(bare);
      this.names.add(bare);
    }
    if (this.names.size > this.max) { let drop = this.names.size - this.max; for (const n of this.names) { this.names.delete(n); if (--drop <= 0) break; } }
  }
  has(name: string): boolean { return this.names.has(name); }
  get size(): number { return this.names.size; }
  clear(): void { this.names.clear(); }
}

const WELL_KNOWN = new Set('System Console Math String Convert Task Enumerable List Dictionary HashSet Array Guid DateTime TimeSpan File Path Directory Environment Exception ArgumentNullException ArgumentException ArgumentOutOfRangeException InvalidOperationException NotImplementedException NotSupportedException ObjectDisposedException CancellationToken CancellationTokenSource Debug Trace nameof typeof default value var string object int long bool double float decimal char byte Dispose ToString Equals GetHashCode Count Length Min Max Sum Any All First FirstOrDefault Select Where ToList ToArray OrderBy Add Remove Contains Invoke Cancel ThrowIfNull IsNullOrEmpty IsNullOrWhiteSpace Empty'.split(' '));

export function createGate(deps: { candidates: RoslynCandidates | null }): SymbolGate {
  return {
    isKnown(name: string, ctx: CompletionContext): boolean {
      return KEYWORDS.has(name) || WELL_KNOWN.has(name) || ctx.locals.has(name) || !!ctx.project?.hasSymbol(name) || !!deps.candidates?.has(name);
    },
  };
}
