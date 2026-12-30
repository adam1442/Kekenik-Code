import { bareName } from '@/features/editor/intelligence/completionPlan';
import type { ListedAt } from '@/features/smartcomplete/hook';
import type { CompletionContext } from '@/features/smartcomplete/ghost/types';

/** `x.` / `)` + `.` / `]` + `.` — the same shape `ModelSource` uses to decide that the model's first word is a member. */
const AFTER_DOT = /[\p{L}\p{N}_)\]]\.$/u;
const WORD_TAIL = /[\p{L}\p{N}_]*$/u;
/** A list older than this no longer describes the receiver the user is typing on. */
const FRESH_MS = 60_000;

interface Listed { line: number; prefix: string; names: ReadonlySet<string>; at: number }

/**
 * Remembers the members Roslyn offered the last time the user typed `x.` (the completion adapter already receives them; nothing is
 * requested again). `at(ctx)` answers for the ghost-text context: the same line, the same text before the member name, a fresh list.
 * Anything else ⇒ `null` = "unknown", and the model's member is never rejected on a guess.
 */
export class RoslynMembers {
  private last: Listed | null = null;
  constructor(private readonly now: () => number = Date.now) {}

  /** Called for every Roslyn completion list (through `hook.setListSink`). Only member-access lists are kept. */
  record(l: ListedAt): void {
    const before = l.lineText.slice(0, Math.max(0, l.column - 1));
    const prefix = before.replace(WORD_TAIL, '');
    if (!AFTER_DOT.test(prefix)) { this.last = null; return; }
    const names = new Set<string>();
    for (const label of l.labels) names.add(bareName(label));
    this.last = names.size > 0 ? { line: l.line - 1, prefix, names, at: this.now() } : null;
  }

  at(ctx: Pick<CompletionContext, 'line' | 'lineBefore' | 'partial'>): ReadonlySet<string> | null {
    const l = this.last;
    if (!l || this.now() - l.at > FRESH_MS || l.line !== ctx.line) return null;
    return ctx.lineBefore.slice(0, ctx.lineBefore.length - ctx.partial.length) === l.prefix ? l.names : null;
  }

  clear(): void { this.last = null; }
}
