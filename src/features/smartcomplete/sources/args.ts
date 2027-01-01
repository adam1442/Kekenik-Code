import type { CsParam } from '@/features/xaml/project/csindex/types';
import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';
import { bare, ownerMembers, typeOfName } from './util';

const NOT_A_CALL = new Set(['if', 'while', 'for', 'foreach', 'switch', 'using', 'nameof', 'typeof', 'catch', 'lock', 'return', 'await', 'sizeof', 'default', 'fixed', 'when']);
const strip = (n: string): string => n.replace(/^(?:_+|m_|s_)/, '').toLowerCase();

/** `Save(|` → the arguments, when every remaining parameter has a variable or member of the same name (and type) in scope. */
export class ArgsSource implements SuggestionSource {
  readonly id = 'args';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    if (signal.aborted || !ctx.project || !ctx.member || !ctx.type) return;
    const after = ctx.lineAfter.trim();
    if (after !== '' && !/^\)+;?$/.test(after)) { ctx.why?.('text-after-caret'); return; }
    const head = ctx.lineBefore.slice(0, ctx.lineBefore.length - ctx.partial.length);
    let open = -1;
    let depth = 0;
    for (let i = head.length - 1, d = 0; i >= 0; i--) {
      if (head[i] === ')') d++;
      else if (head[i] === '(') { if (d) d--; else { if (open < 0) open = i; depth++; } }
    }
    if (open < 0) { ctx.why?.('not-in-a-call'); return; }
    const rest = head.slice(open + 1);
    if (!/^(?:\s*[A-Za-z_]\w*\s*,)*\s*$/.test(rest)) { ctx.why?.('arguments-not-plain-names'); return; }
    const typed = rest.split(',').map((x) => x.trim()).filter(Boolean);
    const before = head.slice(0, open);
    const ctor = /\bnew\s+([A-Za-z_][\w.]*)\s*$/.exec(before);
    const call = ctor ? null : /(?:([A-Za-z_]\w*)\s*\.\s*)?([A-Za-z_]\w*)\s*$/.exec(before);
    let signatures: CsParam[][] = [];
    if (ctor) {
      const info = ctx.project.typeNamed(bare(ctor[1]))[0];
      if (info) signatures = [...info.members.filter((x) => x.kind === 'ctor').map((x) => x.params), ...info.parts.flatMap((p) => (p.primaryParams ? [p.primaryParams] : []))];
    } else if (call && !NOT_A_CALL.has(call[2])) {
      const [, receiver, name] = call;
      // `void Log(` is a declaration, not a call
      const lead = before.slice(0, call.index).trimEnd();
      if (/[\w>\]?]$/.test(lead) && !/(?:^|\W)(?:await|return)$/.test(lead)) { ctx.why?.('not-a-call'); return; }
      let members = ownerMembers(ctx).members;
      if (receiver && receiver !== 'this') {
        const type = typeOfName(ctx, receiver) ?? receiver;
        const info = ctx.project.typeNamed(bare(type))[0];
        members = info ? ctx.project.membersOf(info).members : [];
      }
      signatures = members.filter((x) => x.kind === 'method' && x.name === name).map((x) => x.params);
    } else { ctx.why?.('not-a-call'); return; }
    if (!signatures.length) { ctx.why?.('unknown-signature'); return; }

    const scope = new Map<string, { expr: string; type?: string }>();
    for (const x of ownerMembers(ctx).members) if (x.kind === 'field' || x.kind === 'property') scope.set(strip(x.name), { expr: x.name, type: x.type });
    for (const name of ctx.locals) scope.set(strip(name), { expr: name, type: typeOfName(ctx, name) }); // locals win over members
    const resolve = (p: CsParam): string | null => {
      const v = scope.get(p.name.toLowerCase());
      if (!v || /^(?:ref|out|params)\b/.test(p.type)) return null;
      if (v.type && bare(p.type) !== 'object' && bare(v.type) !== bare(p.type)) return null;
      return v.expr;
    };
    const found = new Set<string>();
    for (const params of signatures) {
      if (params.length <= typed.length || !typed.every((t, i) => resolve(params[i]) === t)) continue;
      const names = params.slice(typed.length).map(resolve);
      if (names.every((n) => n !== null)) found.add(names.join(', '));
    }
    if (found.size !== 1) { ctx.why?.(found.size ? 'overloads-differ' : 'no-same-named-values'); return; }
    let text = [...found][0];
    if (!after) text += depth === 1 && /^\s*(?:(?:var\s+|[\w.<>]+\s+)?[\w.]+\s*=\s*)?(?:await\s+)?(?:new\s+)?[\w.<>]+\($/.test(head.slice(0, open + 1)) ? ');' : ')';
    if (/,$/.test(head)) text = ` ${text}`;
    yield { text, sourceId: this.id, pattern: 'args.sameName', confidence: 0.82 };
  }
}
