import { tokenize, type Tok, type Tokenized } from '../csTokens';
import { headerStart, parseStructure, type Brace, type Struct } from '../style/structure';
import type { CompletionContext, MemberCtx, Param, TypeCtx } from './types';

const UNIT: Record<string, string> = { tab: '\t', s2: '  ', s3: '   ', s4: '    ', s8: '        ' };
const MODS = new Set(['public', 'private', 'protected', 'internal', 'static', 'async', 'virtual', 'override', 'abstract', 'sealed', 'partial', 'extern', 'new', 'readonly', 'unsafe', 'required', 'file']);
const isP = (t: Tok | undefined, s: string): boolean => !!t && t.kind === 'punct' && t.text === s;

let memo: { text: string; z: Tokenized; s: Struct } | null = null;
/** One-entry cache: the orchestrator and every source look at the same text for one request. */
export function analyzeText(text: string): { z: Tokenized; s: Struct } {
  if (memo && memo.text === text) return memo;
  const z = tokenize(text);
  memo = { text, z, s: parseStructure(z) };
  return memo;
}
export const releaseAnalysis = (): void => { memo = null; };

/** True when `offset` is inside a comment, string, char literal or preprocessor line. */
export function inNonCode(z: Tokenized, text: string, offset: number): boolean {
  const toks = z.tokens;
  let lo = 0;
  let hi = toks.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (toks[mid].end > offset) hi = mid; else lo = mid + 1; }
  const t = toks[lo];
  if (t && t.start < offset) return t.kind === 'str' || t.kind === 'chr' || t.kind === 'pp';
  const gapFrom = t ? t.gapStart : toks.length ? toks[toks.length - 1].end : 0;
  let i = gapFrom;
  while (i < offset) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') { const nl = text.indexOf('\n', i); if (nl < 0 || nl >= offset) return true; i = nl + 1; }
    else if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); if (e < 0 || e + 2 > offset) return true; i = e + 2; }
    else i++;
  }
  return false;
}

/** Fallback for text the tokenizer rejects (an unterminated string is exactly what the user is typing). */
export function lineLooksNonCode(lineBefore: string): boolean {
  let inStr = false;
  let verbatim = false;
  for (let i = 0; i < lineBefore.length; i++) {
    const c = lineBefore[i];
    if (inStr) {
      if (c === '\\' && !verbatim) i++;
      else if (c === '"') inStr = false;
    } else if (c === '"') { inStr = true; verbatim = lineBefore[i - 1] === '@' || lineBefore[i - 2] === '@'; }
    else if (c === '/' && lineBefore[i + 1] === '/') return true;
    else if (c === "'" && lineBefore[i + 2] === "'") i += 2;
  }
  return inStr;
}

/**
 * Whether the caret is in code. On text the tokenizer could not finish, the tokens before the broken construct are still exact, and a
 * construct that can span lines (`/*`, `@\"`, raw or interpolated string) owns everything after its start: not code. Only a plain
 * `\"` / `'` literal ends with its line, so only there does the per-line fallback decide.
 */
export function codeAtCaret(z: Tokenized, text: string, offset: number, lineBefore: string): boolean {
  if (z.ok) return !inNonCode(z, text, offset);
  if (z.failAt === undefined) return !lineLooksNonCode(lineBefore);
  if (offset <= z.failAt) return !inNonCode(z, text, offset);
  if (z.failMulti) return false;
  return !lineLooksNonCode(lineBefore);
}

function splitTop(tokens: Tok[]): Tok[][] {
  const out: Tok[][] = [[]];
  let depth = 0;
  let angle = 0;
  for (const t of tokens) {
    if (t.kind === 'punct') {
      if ('([{'.includes(t.text)) depth++;
      else if (')]}'.includes(t.text)) depth--;
      else if (t.text === '<' && depth === 0) angle++;
      else if (/^>+$/.test(t.text) && depth === 0) angle = Math.max(0, angle - t.text.length);
      else if (t.text === ',' && depth === 0 && angle === 0) { out.push([]); continue; }
    }
    out[out.length - 1].push(t);
  }
  return out.filter((p) => p.length);
}

export function parseParams(text: string, tokens: Tok[]): Param[] {
  const params: Param[] = [];
  for (let seg of splitTop(tokens)) {
    while (isP(seg[0], '[')) { let d = 0; let k = 0; for (; k < seg.length; k++) { if (isP(seg[k], '[')) d++; else if (isP(seg[k], ']') && --d === 0) break; } seg = seg.slice(k + 1); }
    const eq = seg.findIndex((t) => isP(t, '='));
    const decl = eq < 0 ? seg : seg.slice(0, eq);
    const defaultValue = eq < 0 ? undefined : text.slice(seg[eq + 1]?.start ?? 0, seg[seg.length - 1].end).trim();
    let mod: string | undefined;
    let first = 0;
    while (decl[first]?.kind === 'id' && ['this', 'ref', 'out', 'in', 'params', 'scoped', 'readonly'].includes(decl[first].text) && first < decl.length - 2) { mod = mod ?? decl[first].text; first++; }
    const nameTok = decl[decl.length - 1];
    if (decl.length - first < 2 || nameTok?.kind !== 'id') continue;
    params.push({ type: text.slice(decl[first].start, decl[decl.length - 2].end).trim(), name: nameTok.text, mod, defaultValue });
  }
  return params;
}

/** Index of the `<` that matches the `>` at `close` (type-argument lists nest), or -1. */
function openAngleOf(toks: Tok[], close: number): number {
  let d = 0;
  for (let k = close; k >= 0; k--) {
    if (isP(toks[k], '>')) d++;
    else if (isP(toks[k], '<') && --d === 0) return k;
    else if (toks[k].kind === 'punct' && !['>', '<', ',', '.', '[', ']', '?', '(', ')', '::'].includes(toks[k].text)) return -1;
  }
  return -1;
}
/** Index of the method-name identifier just before the `(` at `open`, skipping a generic parameter list; -1 when there is none. */
function nameIndexBefore(toks: Tok[], open: number): number {
  let k = open - 1;
  if (isP(toks[k], '>')) { k = openAngleOf(toks, k) - 1; }
  return k >= 0 && toks[k].kind === 'id' ? k : -1;
}
/** Start of the (possibly generic) `Iface<T>.Outer.` qualifier in front of the member name at `nameAt`; `nameAt` itself when there is none. */
function qualifierStart(toks: Tok[], nameAt: number): number {
  let start = nameAt;
  while (start >= 2 && isP(toks[start - 1], '.')) {
    let k = start - 2;
    if (isP(toks[k], '>')) k = openAngleOf(toks, k) - 1;
    if (k < 0 || toks[k].kind !== 'id') break;
    // `A.B.` qualifier: keep absorbing leading `X.` segments (`System.IComparable.`)
    start = k;
  }
  return start;
}

interface Header { kind: MemberCtx['kind']; name: string; returnType: string; params: Param[]; mods: string[] }
export function parseHeader(text: string, tokens: Tok[], typeName: string | undefined): Header | null {
  let i = 0;
  while (isP(tokens[i], '[')) { let d = 0; for (; i < tokens.length; i++) { if (isP(tokens[i], '[')) d++; else if (isP(tokens[i], ']') && --d === 0) { i++; break; } } }
  const toks = tokens.slice(i);
  if (!toks.length) return null;
  const mods: string[] = [];
  let k = 0;
  while (toks[k]?.kind === 'id' && MODS.has(toks[k].text)) mods.push(toks[k++].text);
  const rest = toks.slice(k);
  if (!rest.length) return null;
  if (rest.length === 1 && rest[0].kind === 'id' && ['get', 'set', 'init', 'add', 'remove'].includes(rest[0].text)) return { kind: 'accessor', name: rest[0].text, returnType: '', params: [], mods };
  const open = rest.findIndex((t) => isP(t, '('));
  // the method name: the identifier before `(`, or before the type-parameter list `<T, U>` that sits between it and `(`
  const nameAt = open > 0 ? nameIndexBefore(rest, open) : -1;
  if (nameAt >= 0) {
    const name = rest[nameAt].text;
    let d = 0;
    let close = -1;
    for (let j = open; j < rest.length; j++) { if (isP(rest[j], '(')) d++; else if (isP(rest[j], ')') && --d === 0) { close = j; break; } }
    if (close < 0) return null;
    const params = parseParams(text, rest.slice(open + 1, close));
    // `IRepo<int>.Save<T>(…)` (explicit interface implementation): the qualifier is not part of the return type
    const retToks = rest.slice(0, qualifierStart(rest, nameAt));
    if (retToks.length === 0 && name === typeName) return { kind: 'ctor', name, returnType: '', params, mods };
    if (retToks.length === 0) return null;
    return { kind: 'method', name, returnType: text.slice(retToks[0].start, retToks[retToks.length - 1].end).trim(), params, mods };
  }
  const last = rest[rest.length - 1];
  if (last.kind === 'id' && rest.length >= 2) return { kind: 'property', name: last.text, returnType: text.slice(rest[0].start, rest[rest.length - 2].end), params: [], mods };
  return null;
}

const TYPE_WORDS = new Set(['class', 'struct', 'interface', 'enum', 'record']);
export function typeHeaderInfo(text: string, z: Tokenized, s: Struct, b: Brace): { name: string; kind: TypeCtx['kind']; bases: string[] } | null {
  const toks = z.tokens;
  const hs = headerStart(toks, s.match, b.open);
  let kw = -1;
  for (let i = hs; i < b.open; i++) if (toks[i].kind === 'id' && TYPE_WORDS.has(toks[i].text) && !isP(toks[i - 1], '.')) { kw = i; break; }
  if (kw < 0) return null;
  let kind = toks[kw].text as TypeCtx['kind'];
  if (kind === 'record' && toks[kw + 1]?.text === 'struct') kind = 'struct';
  const nameTok = toks[kw + 1]?.text === 'struct' || toks[kw + 1]?.text === 'class' ? toks[kw + 2] : toks[kw + 1];
  if (!nameTok || nameTok.kind !== 'id') return null;
  let i = text.indexOf(':', nameTok.end);
  const bases: string[] = [];
  const brace = toks[b.open].start;
  // `record R(int A) : Base` — skip the primary constructor first
  let from = nameTok.end;
  const pi = toks.findIndex((t, idx) => idx > kw && t.start >= nameTok.end && isP(t, '('));
  if (pi > 0 && toks[pi].start < brace && s.match[pi] > 0 && isP(toks[kw + 2], '(') ) from = toks[s.match[pi]].end;
  i = text.indexOf(':', from);
  if (i >= 0 && i < brace) {
    const clause = text.slice(i + 1, brace).replace(/\bwhere\b[\s\S]*$/, '');
    let d = 0; let cur = '';
    for (const c of clause) { if (c === '<') d++; else if (c === '>') d--; if (c === ',' && d === 0) { bases.push(cur.trim()); cur = ''; } else cur += c; }
    if (cur.trim()) bases.push(cur.trim());
  }
  return { name: nameTok.text, kind, bases: bases.filter(Boolean) };
}

const DECL_RE = /(?:^|[;{}(\s])(?:var|[A-Za-z_][\w.]*(?:<[^<>;()]*(?:<[^<>;()]*>[^<>;()]*)*>)?(?:\[\s*\])*\??)\s+([A-Za-z_]\w*)\s*(?==|;|\bin\b|,|\))/g;
export function collectLocals(bodyBefore: string, params: Param[]): Set<string> {
  const out = new Set(params.map((p) => p.name));
  DECL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DECL_RE.exec(bodyBefore))) out.add(m[1]);
  return out;
}

/** Lines longer than this (before or after the caret) get no suggestions: every per-line pattern stays cheap by construction. */
export const MAX_LINE = 2000;
export interface BuildOptions { path: string; text: string; offset: number; trigger?: 'auto' | 'explicit'; unit?: string; styleIndent?: string }

/** Pure: everything a source needs to know about the caret position. `text` must use `\n` line ends. */
export function buildContext(o: BuildOptions): CompletionContext {
  const { text, offset } = o;
  const lineStart = text.lastIndexOf('\n', offset - 1) + 1;
  let lineEnd = text.indexOf('\n', offset);
  if (lineEnd < 0) lineEnd = text.length;
  const lineBefore = text.slice(lineStart, offset);
  const lineAfter = text.slice(offset, lineEnd);
  const indent = /^[ \t]*/.exec(lineBefore)?.[0] ?? '';
  // Only the tail of the line is looked at: the regex is unanchored at the start, so on a 100 000-character line of word characters
  // (an embedded base64 string, minified code) it would take seconds — on every keystroke. No identifier is 200 characters long.
  const partial = /[\p{L}_][\p{L}\p{N}_]*$/u.exec(lineBefore.length > 200 ? lineBefore.slice(-200) : lineBefore)?.[0] ?? '';
  const { z, s } = analyzeText(text);
  let inCode = codeAtCaret(z, text, offset, lineBefore);
  if (inCode && /^\s*#/.test(lineBefore)) inCode = false;
  // A line this long is data, not code someone is typing; no source runs its per-line patterns on it.
  if (lineBefore.length > MAX_LINE || lineAfter.length > MAX_LINE) inCode = false;
  const atStatementStart = lineBefore.slice(indent.length) === partial && lineAfter.trim() === '';
  let unit = (o.styleIndent && UNIT[o.styleIndent]) || o.unit || '';
  if (!unit) {
    const d = new Map<number, number>();
    for (const l of text.slice(0, 20000).split('\n')) { const sp = /^( +)\S/.exec(l)?.[1].length; if (sp) d.set(sp % 2 === 0 ? (sp % 4 === 0 ? 4 : 2) : 3, (d.get(sp % 2 === 0 ? (sp % 4 === 0 ? 4 : 2) : 3) ?? 0) + 1); else if (/^\t+\S/.test(l)) d.set(0, (d.get(0) ?? 0) + 1); }
    const best = [...d.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    unit = best === 0 ? '\t' : ' '.repeat(best || 4);
  }
  const ctx: CompletionContext = { path: o.path, text, offset, before: text.slice(Math.max(0, offset - 4000), offset), after: text.slice(offset, offset + 1000), lineBefore, lineAfter, line: text.slice(0, lineStart).split("\n").length - 1, indent, unit, partial, inCode, atStatementStart, locals: new Set(), trigger: o.trigger ?? 'auto' };
  if (!inCode || !z.ok || !s.ok) return ctx;

  const toks = z.tokens;
  const around = s.braces.filter((b) => toks[b.open].start < offset && toks[b.close].start >= offset).sort((a, b) => a.open - b.open);
  if (!around.length) return ctx;
  const innermost = around[around.length - 1];
  let tb: Brace | undefined;
  for (let i = around.length - 1; i >= 0; i--) if (around[i].kind === 'type') { tb = around[i]; break; }
  let tinfo: ReturnType<typeof typeHeaderInfo> = null;
  if (tb) {
    tinfo = typeHeaderInfo(text, z, s, tb);
    if (tinfo) ctx.type = { name: tinfo.name, kind: tinfo.kind, bases: tinfo.bases, bodyOpen: toks[tb.open].start, bodyClose: toks[tb.close].start, atMemberLevel: innermost === tb, body: text.slice(toks[tb.open].end, toks[tb.close].start) };
  }
  // innermost member brace (method / ctor / property / accessor); a nested type's members belong to the nested type
  for (let i = around.length - 1; i >= 0; i--) {
    const b = around[i];
    if (b.kind === 'type') break;
    if (b.kind !== 'member') continue;
    const hs = headerStart(toks, s.match, b.open);
    const h = parseHeader(text, toks.slice(hs, b.open), tinfo?.name);
    if (!h) continue;
    let member: Header = h;
    // `get { … }` inside a property: the accessor's context is the property's
    const bodyOpen = toks[b.open].start;
    const bodyBefore = text.slice(toks[b.open].end, offset);
    ctx.member = { kind: member.kind, name: member.name, returnType: member.returnType, params: member.params, mods: member.mods, bodyOpen, bodyClose: toks[b.close].start, bodyBefore, depth: around.length - 1 - i };
    ctx.locals = collectLocals(bodyBefore, member.params);
    member = h;
    break;
  }
  return ctx;
}

/** `string` → true for types that cannot be null (value types known by name, enums/structs known to the caller). */
const VALUE_TYPES = new Set(['int', 'long', 'short', 'byte', 'sbyte', 'uint', 'ulong', 'ushort', 'float', 'double', 'decimal', 'bool', 'char', 'DateTime', 'DateTimeOffset', 'TimeSpan', 'Guid', 'DateOnly', 'TimeOnly', 'CancellationToken', 'Point', 'Size', 'Rect', 'Color', 'Thickness', 'Vector2', 'Vector3', 'IntPtr', 'nint', 'nuint', 'Int32', 'Int64', 'Boolean', 'Double', 'Single', 'Byte', 'Char', 'Decimal', 'ReadOnlySpan', 'Span', 'ValueTask']);
export const isKnownValueType = (type: string): boolean => VALUE_TYPES.has(type.replace(/<.*$/, '').replace(/^.*\./, ''));
