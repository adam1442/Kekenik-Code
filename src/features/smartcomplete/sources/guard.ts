import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';
import { escapeRe, guardable, joinLines, nullCompareIsPlain } from './util';

const GUARD_LINE = /^(?:if\s*\(|throw\b|\{|\}|\/\/|ArgumentNullException\.|ArgumentException\.|ArgumentOutOfRangeException\.|.*\?\?\s*throw\b|.*nameof\()/;
/** Everything before the caret in the body is guard-clause material (so the caret is at "the end of the guards"). */
export const onlyGuards = (bodyBefore: string): boolean => bodyBefore.split('\n').map((l) => l.trim()).filter(Boolean).every((l) => GUARD_LINE.test(l));
const isGuarded = (body: string, name: string): boolean => {
  const n = escapeRe(name);
  return new RegExp(`nameof\\(\\s*${n}\\s*\\)|\\b${n}\\s*(?:is\\s+null|==\\s*null|is\\s+not\\s+null|!=\\s*null)|ThrowIf\\w+\\(\\s*${n}\\b|IsNullOrEmpty\\(\\s*${n}\\b|IsNullOrWhiteSpace\\(\\s*${n}\\b|\\b${n}\\s*\\?\\?\\s*throw`).test(body);
};

/** Guard clauses for the parameters of the method being written, in the form the project already uses. */
export class GuardSource implements SuggestionSource {
  readonly id = 'guard';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    const m = ctx.member;
    if (!m || (m.kind !== 'method' && m.kind !== 'ctor') || m.depth !== 0 || !ctx.atStatementStart || signal.aborted) { ctx.why?.('not-at-method-start'); return; }
    if (m.mods.includes('abstract') || m.mods.includes('extern')) return;
    if (!onlyGuards(m.bodyBefore)) { ctx.why?.('after-other-code'); return; }
    const whole = ctx.text.slice(m.bodyOpen, m.bodyClose);
    // a guard for this parameter must not already exist anywhere in the body, and the caret must precede the real work
    const todo = m.params.filter((p) => guardable(p, ctx) && !isGuarded(whole, p.name));
    if (!todo.length) { ctx.why?.('no-unguarded-parameter'); return; }

    const g = ctx.project?.guardStats();
    const habit = g && g.candidates >= 3 ? g.guarded / g.candidates : null;
    // No evidence either way (new project): moderate. Plenty of methods without guards: stay quiet. Guards everywhere: confident.
    let confidence = habit === null ? 0.62 : 0.4 + 0.55 * Math.min(1, habit * 1.25);
    if (m.mods.includes('public')) confidence += 0.05; else if (m.mods.includes('private')) confidence -= 0.1;
    if (g && g.candidates >= 3 && g.guarded === 0) confidence = Math.min(confidence, 0.4);
    confidence = Math.min(0.95, confidence);

    const form = g && g.throwIfNull > Math.max(g.ifThrow, g.coalesce) ? 'throwIfNull' : 'ifThrow';
    const strForm = g && g.strWhite + g.strEmpty > 0 ? (g.strWhite >= g.strEmpty ? 'white' : 'empty') : null;
    const lines = (ps: typeof todo): { lines: string[]; pattern: string } => {
      const out: string[] = [];
      let pattern = 'guard.null';
      for (const p of ps) {
        if (/^string$/.test(p.type) && strForm) {
          const fn = strForm === 'white' ? 'IsNullOrWhiteSpace' : 'IsNullOrEmpty';
          out.push(`if (string.${fn}(${p.name}))`, `${ctx.unit}throw new ArgumentException("Value cannot be null${strForm === 'white' ? ' or whitespace' : ' or empty'}.", nameof(${p.name}));`);
          pattern = 'guard.string';
        } else if (form === 'throwIfNull') { out.push(`ArgumentNullException.ThrowIfNull(${p.name});`); pattern = 'guard.throwIfNull'; }
        else out.push(`if (${p.name} is null)`, `${ctx.unit}throw new ArgumentNullException(nameof(${p.name}));`);
      }
      return { lines: out, pattern };
    };
    // The style may turn `is null` into `== null` only when that cannot change the meaning for *every* guarded parameter (SC-10).
    const plain = (ps: typeof todo): boolean => ps.every((p) => nullCompareIsPlain(p.type));
    const first = todo.slice(0, 4);
    const all = lines(first);
    yield { text: joinLines(all.lines, ctx.indent), sourceId: this.id, pattern: all.pattern, confidence, generatedNullGuard: plain(first) };
    if (todo.length > 1) { const one = lines(todo.slice(0, 1)); yield { text: joinLines(one.lines, ctx.indent), sourceId: this.id, pattern: one.pattern, confidence: confidence - 0.03, generatedNullGuard: plain(todo.slice(0, 1)) }; }
  }
}
