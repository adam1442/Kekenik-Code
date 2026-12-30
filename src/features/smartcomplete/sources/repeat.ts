import type { CsMember } from '@/features/xaml/project/csindex/types';
import { analyzeText } from '../ghost/context';
import type { CompletionContext, Suggestion, SuggestionSource } from '../ghost/types';
import { bare, DISPOSABLE_BCL, escapeRe, joinLines, ownerMembers } from './util';

const stripField = (n: string): string => n.replace(/^(?:_+|m_|s_)/, '').toLowerCase();

/** Continues patterns the user already started: ctor assignments, mappings, `switch` over an enum, `Dispose`. */
export class RepeatSource implements SuggestionSource {
  readonly id = 'repeat';
  constructor(private readonly enabled: () => boolean) {}
  isEnabled(): boolean { return this.enabled(); }

  async *provide(ctx: CompletionContext, signal: AbortSignal): AsyncGenerator<Suggestion> {
    if (!ctx.atStatementStart || signal.aborted) return;
    for (const f of [this.ctorAssign, this.mapping, this.switchEnum, this.dispose]) {
      if (signal.aborted) return;
      for (const s of f.call(this, ctx)) yield s;
    }
  }

  // ── constructor: `_x = x;` for the parameters that are not assigned yet ──
  private *ctorAssign(ctx: CompletionContext): Generator<Suggestion> {
    const m = ctx.member;
    if (!m || m.kind !== 'ctor' || m.depth !== 0 || !m.params.length) return;
    const { members } = ownerMembers(ctx);
    const body = ctx.text.slice(m.bodyOpen, m.bodyClose);
    const assigned = new Set<string>();
    for (const a of body.matchAll(/(?:this\.)?[\w]+\s*=\s*(\w+)\b/g)) assigned.add(a[1]);
    const stores = members.filter((x) => (x.kind === 'field' || x.kind === 'property') && !x.isStatic && x.source === 'declared');
    const lines: { text: string; param: string }[] = [];
    const coalesce = /=\s*\w+\s*\?\?\s*throw\b/.test(body);
    const usesThis = /(?:^|\s)this\.\w+\s*=/.test(body);
    for (const p of m.params) {
      if (assigned.has(p.name) || p.mod === 'out') continue;
      const target = stores.find((x) => stripField(x.name) === p.name.toLowerCase() && !!x.name);
      if (!target) continue;
      const prefix = target.name === p.name || usesThis ? 'this.' : '';
      const rhs = coalesce && /^[A-Z]/.test(p.type) && !p.type.endsWith('?') ? `${p.name} ?? throw new ArgumentNullException(nameof(${p.name}))` : p.name;
      lines.push({ text: `${prefix}${target.name} = ${rhs};`, param: p.name });
    }
    if (!lines.length) return;
    const continuing = assigned.size > 0;
    const c = continuing ? 0.9 : 0.78;
    yield { text: joinLines(lines.slice(0, 8).map((l) => l.text), ctx.indent), sourceId: this.id, pattern: 'repeat.ctorAssign', confidence: c };
    if (lines.length > 1) yield { text: lines[0].text, sourceId: this.id, pattern: 'repeat.ctorAssign', confidence: c - 0.02 };
  }

  // ── mapping: `Name = src.Name,` / `dst.Name = src.Name;` → the next property of the source type ──
  private *mapping(ctx: CompletionContext): Generator<Suggestion> {
    if (!ctx.project) return;
    const prev = ctx.before.slice(0, ctx.before.length - ctx.lineBefore.length).split('\n').slice(0, -1).reverse();
    const init = /^\s*(\w+)\s*=\s*(\w+)\.(\w+)\s*([,;]?)\s*$/;
    const stmt = /^\s*(\w+)\.(\w+)\s*=\s*(\w+)\.(\w+)\s*;\s*$/;
    let obj = '';
    let dst = '';
    let term = '';
    const mapped = new Set<string>();
    let kind: 'init' | 'stmt' | '' = '';
    for (const line of prev) {
      if (!line.trim()) { if (kind) break; continue; }
      const a = kind !== 'stmt' ? init.exec(line) : null;
      const b = kind !== 'init' ? stmt.exec(line) : null;
      if (a && a[1] === a[3] && (!obj || obj === a[2])) { kind = 'init'; obj = a[2]; term = a[4]; mapped.add(a[1]); continue; }
      if (b && b[2] === b[4] && (!obj || (obj === b[3] && dst === b[1]))) { kind = 'stmt'; obj = b[3]; dst = b[1]; term = ';'; mapped.add(b[2]); continue; }
      break;
    }
    if (!kind || !mapped.size) return;
    const typeText = this.typeOfName(ctx, obj);
    const info = typeText ? ctx.project.typeNamed(bare(typeText))[0] : undefined;
    if (!info) return;
    const props = ctx.project.membersOf(info).members.filter((x) => (x.kind === 'property' || x.kind === 'field') && !x.isStatic && x.access === 'public' && x.canRead);
    // restrict to what the destination type has, when it can be determined
    let dstProps: Set<string> | null = null;
    if (kind === 'init') {
      const nm = /new\s+([\w.]+)\s*(?:\([^)]*\))?\s*\{[^{}]*$/.exec(ctx.before);
      const dInfo = nm ? ctx.project.typeNamed(nm[1])[0] : undefined;
      if (dInfo) dstProps = new Set(ctx.project.membersOf(dInfo).members.filter((x) => x.canWrite || x.initOnly).map((x) => x.name));
    } else {
      const dt = this.typeOfName(ctx, dst);
      const dInfo = dt ? ctx.project.typeNamed(bare(dt))[0] : undefined;
      if (dInfo) dstProps = new Set(ctx.project.membersOf(dInfo).members.filter((x) => x.canWrite).map((x) => x.name));
    }
    const last = [...mapped].pop() as string;
    const order = props.map((x) => x.name);
    const from = Math.max(0, order.indexOf(last) + 1);
    const remaining = [...order.slice(from), ...order.slice(0, from)].filter((n) => !mapped.has(n) && (!dstProps || dstProps.has(n)));
    if (!remaining.length) return;
    const closes = /^\s*\}/.test(ctx.after.replace(/^[^\n]*\n?/, ''));
    const line = (n: string, i: number, total: number): string => {
      const t = kind === 'stmt' ? ';' : i === total - 1 && closes && term === '' ? '' : term === ';' ? ',' : term || ',';
      return kind === 'stmt' ? `${dst}.${n} = ${obj}.${n};` : `${n} = ${obj}.${n}${t}`;
    };
    const conf = (mapped.size >= 2 ? 0.86 : 0.7) * (dstProps ? 1 : 0.9);
    const take = remaining.slice(0, 1);
    yield { text: take.map((n, i) => line(n, i, 1)).join('\n'), sourceId: this.id, pattern: 'repeat.mapping', confidence: conf };
    if (remaining.length > 1) { const all = remaining.slice(0, 8); yield { text: joinLines(all.map((n, i) => line(n, i, all.length)), ctx.indent), sourceId: this.id, pattern: 'repeat.mapping', confidence: conf - 0.04 }; }
  }

  private typeOfName(ctx: CompletionContext, name: string): string | undefined {
    const p = ctx.member?.params.find((x) => x.name === name);
    if (p) return p.type;
    const body = ctx.member?.bodyBefore ?? ctx.before;
    const decl = new RegExp(`(?:^|[\\s;(])([A-Za-z_][\\w.<>?,\\[\\]]*)\\s+${escapeRe(name)}\\s*(?:=|;|in\\b)`).exec(body);
    if (decl && decl[1] !== 'var' && decl[1] !== 'return') return decl[1];
    const nw = new RegExp(`\\b${escapeRe(name)}\\s*=\\s*new\\s+([\\w.]+)`).exec(body);
    if (nw) return nw[1];
    return ownerMembers(ctx).members.find((x: CsMember) => x.name === name && (x.kind === 'field' || x.kind === 'property'))?.type;
  }

  // ── switch over an enum: the next missing `case` (or `default`) ──
  private *switchEnum(ctx: CompletionContext): Generator<Suggestion> {
    if (!ctx.project || !ctx.member) return;
    const { z, s } = analyzeText(ctx.text);
    if (!z.ok || !s.ok) return;
    const toks = z.tokens;
    const around = s.braces.filter((b) => toks[b.open].start < ctx.offset && toks[b.close].start >= ctx.offset);
    const inner = around[around.length - 1];
    if (!inner) return;
    let expr = '';
    let isExpr = false;
    const ctl = s.controls.find((c) => c.name === 'switch' && c.block === inner);
    if (ctl) expr = ctx.text.slice(toks[ctl.open].end, toks[ctl.close].start).trim();
    else if (inner.kind === 'init' && toks[inner.open - 1]?.text === 'switch') {
      isExpr = true;
      let j = inner.open - 2;
      while (j >= 0 && !(toks[j].kind === 'punct' && [';', '{', '}', '=', '(', ',', '=>'].includes(toks[j].text)) && !(toks[j].kind === 'id' && ['return', 'yield'].includes(toks[j].text))) j--;
      expr = ctx.text.slice(toks[j + 1].start, toks[inner.open - 1].start).trim();
    } else return;
    const name = /^(?:this\.)?(\w+)$/.exec(expr)?.[1];
    if (!name) return;
    const typeText = this.typeOfName(ctx, name);
    const en = typeText ? ctx.project.typeNamed(bare(typeText)).find((t) => t.kind === 'enum') : undefined;
    if (!en) return;
    const block = ctx.text.slice(toks[inner.open].end, toks[inner.close].start);
    const labels = isExpr ? [...block.matchAll(/(?:^|[\s,])(?:([\w.]*?)\.)?(\w+)\s*=>/g)] : [...block.matchAll(/\bcase\s+(?:([\w.]*?)\.)?(\w+)\s*:/g)];
    const used = new Set(labels.map((l) => l[2]));
    const qualified = labels.length ? labels.some((l) => !!l[1]) : true;
    const missing = en.members.filter((m) => m.kind === 'enumMember' && !used.has(m.name)).map((m) => m.name);
    const lastBody = isExpr ? '' : block.slice(block.lastIndexOf('case ')).split('\n').slice(1).join('\n');
    const bailing = /\b(?:return|throw)\b/.test(lastBody) && !/\bbreak\s*;/.test(lastBody);
    const lab = (n: string): string => (qualified ? `${en.name}.${n}` : n);
    const body = bailing ? 'throw new NotImplementedException();' : 'break;';
    const hasDefault = /\bdefault\s*:/.test(block) || /(?:^|[\s,])_\s*=>/.test(block);
    const one = (n: string): string[] => (isExpr ? [`${lab(n)} => throw new NotImplementedException(),`] : [`case ${lab(n)}:`, `${ctx.unit}${body}`]);
    if (missing.length) {
      const conf = isExpr ? 0.6 : used.size ? 0.88 : 0.7;
      yield { text: joinLines(one(missing[0]), ctx.indent), sourceId: this.id, pattern: isExpr ? 'repeat.switchExpr' : 'repeat.switchEnum', confidence: conf };
      if (missing.length > 1) yield { text: joinLines(missing.slice(0, 8).flatMap(one), ctx.indent), sourceId: this.id, pattern: isExpr ? 'repeat.switchExpr' : 'repeat.switchEnum', confidence: conf - 0.05 };
    } else if (!hasDefault && used.size) {
      const text = isExpr ? [`_ => throw new ArgumentOutOfRangeException(nameof(${name}), ${name}, null),`] : ['default:', `${ctx.unit}throw new ArgumentOutOfRangeException(nameof(${name}), ${name}, null);`];
      yield { text: joinLines(text, ctx.indent), sourceId: this.id, pattern: 'repeat.switchDefault', confidence: 0.75 };
    }
  }

  // ── Dispose: the method itself, and the next field / event subscription to release ──
  private *dispose(ctx: CompletionContext): Generator<Suggestion> {
    const t = ctx.type;
    if (!t || !ctx.project) return;
    const { info, members } = ownerMembers(ctx);
    const isDisposable = (type: string): boolean => {
      const b = bare(type);
      if (DISPOSABLE_BCL.has(b)) return true;
      const ti = ctx.project!.typeNamed(b)[0];
      return !!ti && ti.bases.some((x) => /^(?:System\.)?I(?:Async)?Disposable$/.test(x));
    };
    const fields = members.filter((m) => m.kind === 'field' && !m.isStatic && m.source === 'declared' && isDisposable(m.type) && !!info && info.parts.includes(m.owner));
    const subs = [...t.body.matchAll(/^\s*([\w.]+)\s*\+=\s*(\w+)\s*;/gm)].filter((x) => !/\bDispose\b/.test(x[0]));
    const release = (bodyText: string): string[] => {
      const out: string[] = [];
      for (const f of fields) {
        if (new RegExp(`\\b${escapeRe(f.name)}\\s*\\??\\.\\s*Dispose(?:Async)?\\(`).test(bodyText)) continue;
        if (/CancellationTokenSource$/.test(bare(f.type)) && !new RegExp(`\\b${escapeRe(f.name)}\\s*\\??\\.\\s*Cancel\\(`).test(bodyText)) out.push(`${f.name}?.Cancel();`);
        out.push(`${f.name}?.Dispose();`);
      }
      for (const s of subs) if (!new RegExp(`${escapeRe(s[1])}\\s*-=\\s*${escapeRe(s[2])}\\b`).test(bodyText)) out.push(`${s[1]} -= ${s[2]};`);
      return out;
    };
    if (ctx.member?.name === 'Dispose' && ctx.member.depth === 0 && ctx.member.kind === 'method') {
      const lines = release(ctx.text.slice(ctx.member.bodyOpen, ctx.member.bodyClose));
      if (lines.length) yield { text: joinLines(lines.slice(0, 8), ctx.indent), sourceId: this.id, pattern: 'repeat.disposeBody', confidence: 0.85 };
      return;
    }
    if (ctx.member || !t.atMemberLevel) return;
    if (!t.bases.some((b) => /^(?:System\.)?IDisposable$/.test(b)) || /\bvoid\s+Dispose\s*\(/.test(t.body)) return;
    const lines = release('');
    yield { text: joinLines(['public void Dispose()', '{', ...lines.map((l) => ctx.unit + l), '}'], ctx.indent), sourceId: this.id, pattern: 'repeat.dispose', confidence: lines.length ? 0.82 : 0.62 };
  }
}
