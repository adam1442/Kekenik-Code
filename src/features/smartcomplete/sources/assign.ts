import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';
import { bare, isReferenceType, ownerMembers, typeOfName } from './util';

const strip = (n: string): string => n.replace(/^(?:_+|m_|s_)/, '').toLowerCase();
const MODS = '(?:(?:public|private|protected|internal|static|readonly|new|required)\\s+)*';
/** Types whose `new X()` is a complete, ordinary expression. */
const COLLECTIONS = /^(?:List|Dictionary|HashSet|SortedDictionary|SortedSet|SortedList|Queue|Stack|LinkedList|ObservableCollection|ConcurrentDictionary|ConcurrentQueue|ConcurrentBag|StringBuilder|PriorityQueue)(?:<.*>)?$/;

/** The right-hand side of an assignment or declaration: a same-named parameter, or `new` of the declared type. */
export class AssignSource implements SuggestionSource {
  readonly id = 'assign';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    if (signal.aborted || !ctx.type) return;
    const after = ctx.lineAfter.trim();
    if (after !== '' && after !== ';') { ctx.why?.('text-after-caret'); return; }
    const head = ctx.lineBefore.slice(0, ctx.lineBefore.length - ctx.partial.length);
    if (!/=\s*(?:new\s+)?$/.test(head)) { ctx.why?.('not-after-assignment'); return; }
    const semi = after ? '' : ';';
    if (/\bnew\s+$/.test(head)) yield* this.afterNew(ctx, head, semi);
    else {
      yield* this.fromParameter(ctx, head, semi);
      yield* this.emptyCollection(ctx, head, semi);
    }
  }

  private *fromParameter(ctx: CompletionContext, head: string, semi: string): Generator<Suggestion> {
    const m = ctx.member;
    if (!m || (m.kind !== 'ctor' && m.kind !== 'method')) return;
    const lhs = /^\s*(this\.)?([A-Za-z_]\w*)\s*=\s*$/.exec(head);
    if (!lhs) return;
    const name = lhs[2];
    const ctor = m.kind === 'ctor';
    const body = ctx.text.slice(m.bodyOpen, m.bodyClose);
    const target = ownerMembers(ctx).members.find((x) => x.name === name && (x.kind === 'field' || x.kind === 'property'));
    let param = m.params.find((p) => p.mod !== 'out' && p.name.toLowerCase() === strip(name) && (p.name !== name || !!lhs[1]));
    let confidence = ctor ? 0.9 : 0.75;
    if (param && target && bare(param.type) !== bare(target.type)) param = undefined;
    else if (!param && ctor && target) {
      // No parameter of that name: the only parameter of exactly this service-like type (never `int` / `string`: too often computed).
      const known = ctx.project?.typeNamed(bare(target.type))[0];
      if (/^I[A-Z]/.test(bare(target.type)) || known?.kind === 'class' || known?.kind === 'interface') {
        const same = m.params.filter((p) => p.type === target.type && !new RegExp(`=\\s*${p.name}\\b`).test(body));
        if (same.length === 1) { param = same[0]; confidence = 0.8; }
      }
    }
    if (!param) { ctx.why?.('no-matching-parameter'); return; }
    const coalesce = ctor && /=\s*\w+\s*\?\?\s*throw\b/.test(body) && isReferenceType(param.type, ctx.project);
    const rhs = coalesce ? `${param.name} ?? throw new ArgumentNullException(nameof(${param.name}))` : param.name;
    yield { text: rhs + semi, sourceId: this.id, pattern: 'assign.param', confidence };
  }

  /** How the file writes `new` for a declaration: `new()`, `new Type()`, or no evidence. */
  private newHabit(ctx: CompletionContext): 'targetTyped' | 'explicit' | null {
    const target = (ctx.text.match(/=\s*new\s*\(/g) ?? []).length;
    const explicit = (ctx.text.match(/=\s*new\s+[A-Z][\w.]*\s*[<({]/g) ?? []).length;
    return target > explicit ? 'targetTyped' : explicit > target ? 'explicit' : null;
  }

  private *afterNew(ctx: CompletionContext, head: string, semi: string): Generator<Suggestion> {
    const decl = new RegExp(`^\\s*${MODS}([A-Za-z_][\\w.]*(?:<[^=;()]*>)?(?:\\[[\\],]*\\])?\\??)\\s+[A-Za-z_]\\w*\\s*(?:\\{[^{}]*\\}\\s*)?=\\s*new\\s+$`).exec(head);
    const assign = /^\s*(?:this\.)?([A-Za-z_]\w*)\s*=\s*new\s+$/.exec(head);
    const type = (decl ? decl[1] : assign ? typeOfName(ctx, assign[1]) : undefined)?.replace(/\?$/, '');
    if (!type || type === 'var') { ctx.why?.('no-declared-type'); return; }
    let parens = '()';
    let confidence = 0.85;
    const simple = bare(type);
    if (!COLLECTIONS.test(type.replace(/^.*\.(?=\w+(?:<|$))/, ''))) {
      // Only a concrete class of the project: an interface, base or unknown type is usually followed by another name.
      const info = ctx.project?.typeNamed(simple)[0];
      if (!info || (info.kind !== 'class' && info.kind !== 'record' && info.kind !== 'struct') || info.isAbstract || info.isStatic) { ctx.why?.('type-not-surely-constructible'); return; }
      const needsArgs = info.parts.some((p) => !!p.primaryParams?.length) || (info.members.some((x) => x.kind === 'ctor') && !info.members.some((x) => x.kind === 'ctor' && !x.params.length));
      if (needsArgs) { parens = '('; semi = ''; }
      confidence = 0.75;
    }
    let text = `${type}${parens}${semi}`;
    // A field or property initialiser: the type is on the same line, so `new()` is just as likely. Follow the file, else stay quiet.
    if (decl && !ctx.member) {
      const habit = this.newHabit(ctx);
      if (!habit) { ctx.why?.('unknown-new-style'); return; }
      if (habit === 'targetTyped' && parens === '()') text = `()${semi}`;
    }
    yield { text, sourceId: this.id, pattern: 'assign.new', confidence };
  }

  /** `List<string> _names = |` next to other collection fields written the same way. */
  private *emptyCollection(ctx: CompletionContext, head: string, semi: string): Generator<Suggestion> {
    if (ctx.member) return;
    const decl = new RegExp(`^\\s*(?:(?:public|private|protected|internal|static|readonly)\\s+)+([A-Za-z_]\\w*<.*>)\\s+[A-Za-z_]\\w*\\s*=\\s*$`).exec(head);
    if (!decl || !COLLECTIONS.test(decl[1])) return;
    const habit = this.newHabit(ctx);
    if (!habit) { ctx.why?.('unknown-new-style'); return; }
    yield { text: habit === 'targetTyped' ? `new()${semi}` : `new ${decl[1]}()${semi}`, sourceId: this.id, pattern: 'assign.emptyCollection', confidence: 0.8 };
  }
}
