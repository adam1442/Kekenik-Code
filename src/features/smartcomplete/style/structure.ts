import { gapOf, hasComment, type Tok, type Tokenized } from '../csTokens';

/**
 * Lightweight structural view over a token list: matching brackets, classified braces and control statements.
 * Not a parser — it answers exactly what the style analyzer and `applyStyle` need.
 */
export const KEYWORDS = new Set(('abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while').split(' '));
/** Keywords / contextual words that may directly precede `(` of a call-like construct. */
const CALL_LIKE = new Set(['typeof', 'sizeof', 'default', 'checked', 'unchecked', 'new', 'this', 'base', 'nameof']);
const NOT_CALL = new Set(['await', 'when', 'and', 'or', 'not', 'yield', 'var', 'from', 'where', 'select', 'let', 'into', 'orderby', 'join', 'on', 'equals', 'by', 'group']);
export const CONTROL_KW = new Set(['if', 'while', 'for', 'foreach', 'switch', 'lock', 'using', 'fixed', 'catch']);
export const BODY_KW = new Set(['if', 'else', 'for', 'foreach', 'while']);
const COMPOUND_START = new Set(['if', 'else', 'for', 'foreach', 'while', 'do', 'switch', 'try', 'lock', 'using', 'fixed', 'unsafe', 'checked', 'unchecked', 'case', 'default']);
const TYPE_KW = new Set(['class', 'struct', 'interface', 'enum', 'record']);
const EXPR_BEFORE_NEW = new Set(['return', 'throw', 'await', 'yield', 'in', 'is', 'when', 'case', 'else']);
const BUILTIN = new Set(['bool', 'byte', 'char', 'decimal', 'double', 'float', 'int', 'long', 'object', 'sbyte', 'short', 'string', 'uint', 'ulong', 'ushort', 'var', 'dynamic', 'const', 'using', 'ref', 'readonly', 'static', 'async', 'unsafe', 'fixed', 'void']);

export type BraceKind = 'type' | 'namespace' | 'member' | 'control' | 'lambda' | 'init' | 'block';
export interface Brace {
  open: number;
  close: number;
  kind: BraceKind;
  parent: BraceKind | 'top';
  /** Line whose indentation the brace aligns with (statement header line). */
  ownerLine: number;
  /** `{` and `}` are on different lines. */
  multiline: boolean;
}
export interface Control {
  kw: number;
  name: string;
  /** Header parens (-1 for `else`). */
  open: number;
  close: number;
  /** Last token of the header: `)` or the `else` keyword itself. */
  head: number;
  bodyStart: number;
  block: Brace | null;
  /** `;` ending a braceless simple statement, -1 otherwise. */
  stmtEnd: number;
  /** Body is another control statement (or unparsable) — never touched by brace management. */
  compound: boolean;
}
export interface Struct {
  ok: boolean;
  match: number[];
  braces: Brace[];
  braceAt: Map<number, Brace>;
  closeAt: Map<number, Brace>;
  controls: Control[];
}

const EMPTY: Struct = { ok: false, match: [], braces: [], braceAt: new Map(), closeAt: new Map(), controls: [] };

const isP = (t: Tok | undefined, s: string): boolean => !!t && t.kind === 'punct' && t.text === s;
const isId = (t: Tok | undefined, s?: string): boolean => !!t && t.kind === 'id' && (s === undefined || t.text === s);

export function matchBrackets(tokens: Tok[]): number[] | null {
  const match = new Array<number>(tokens.length).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (t.text === '(' || t.text === '[' || t.text === '{') stack.push(i);
    else if (t.text === ')' || t.text === ']' || t.text === '}') {
      const o = stack.pop();
      if (o === undefined) return null;
      const want = t.text === ')' ? '(' : t.text === ']' ? '[' : '{';
      if (tokens[o].text !== want) return null;
      match[o] = i;
      match[i] = o;
    }
  }
  return stack.length ? null : match;
}

/** Index of the first token of the statement / member header that ends at `before` (exclusive). */
export function headerStart(tokens: Tok[], match: number[], before: number): number {
  let j = before - 1;
  while (j >= 0) {
    const t = tokens[j];
    if (t.kind === 'pp') break;
    if (t.kind === 'punct') {
      if (t.text === ';' || t.text === '{' || t.text === '}') break;
      if ((t.text === ')' || t.text === ']') && match[j] >= 0) { j = match[j] - 1; continue; }
    }
    j--;
  }
  return j + 1;
}

function classify(tokens: Tok[], match: number[], open: number, parent: Brace | undefined): { kind: BraceKind; ownerLine: number } {
  const prev = tokens[open - 1];
  const fallback = { kind: 'block' as BraceKind, ownerLine: prev ? prev.line : tokens[open].line };
  if (!prev) return fallback;
  if (isP(prev, '=>')) return { kind: 'lambda', ownerLine: prev.line };
  let ctrl = false;
  if (prev.kind === 'id' && ['else', 'try', 'finally', 'do', 'unsafe', 'checked', 'unchecked'].includes(prev.text)) ctrl = true;
  else if (isP(prev, ')') && match[open - 1] >= 0) {
    const q = tokens[match[open - 1] - 1];
    if (q && q.kind === 'id' && (CONTROL_KW.has(q.text) || q.text === 'when')) ctrl = true;
  }
  const hs = headerStart(tokens, match, open);
  if (ctrl) return { kind: 'control', ownerLine: tokens[hs]?.line ?? prev.line };
  const header = tokens.slice(hs, open);
  const last = header[header.length - 1];
  if (!last) return { kind: 'block', ownerLine: tokens[open].line };
  if (last.kind === 'punct' && ['=', ',', '(', '[', '?'].includes(last.text)) return { kind: 'init', ownerLine: prev.line };
  if (last.kind === 'id' && (EXPR_BEFORE_NEW.has(last.text) || last.text === 'with')) return { kind: 'init', ownerLine: prev.line };
  if (isP(last, ':') || isP(last, '=>')) return { kind: 'block', ownerLine: prev.line };
  if (last.kind === 'id' && last.text === 'switch') return { kind: 'init', ownerLine: prev.line };
  for (let k = 0; k < header.length; k++) {
    const h = header[k];
    if (h.kind !== 'id') continue;
    if (h.text === 'new' || h.text === 'with') {
      const before = header[k - 1];
      // `where T : class, new()` — the `new()` constraint is no object creation
      const constraint = h.text === 'new' && header.slice(0, k).some((x) => x.kind === 'id' && x.text === 'where');
      if (!constraint && (!before || before.kind === 'punct' || EXPR_BEFORE_NEW.has(before.text))) {
        const rest = header.slice(k);
        if (!rest.some((x) => x.kind === 'id' && TYPE_KW.has(x.text))) return { kind: 'init', ownerLine: prev.line };
      }
    }
  }
  const ownerLine = header[0].line;
  for (let k = 0; k < header.length; k++) {
    const h = header[k];
    if (h.kind !== 'id') continue;
    const before = header[k - 1];
    if (isP(before, '.') || isP(before, '(') || isP(before, ',')) continue;
    // `where T : class` / `where T : struct` is a constraint of a method or type, not a type declaration
    if ((h.text === 'class' || h.text === 'struct') && isP(before, ':') && header.slice(0, k).some((x) => x.kind === 'id' && x.text === 'where')) continue;
    if (h.text === 'namespace') return { kind: 'namespace', ownerLine };
    if (TYPE_KW.has(h.text) && !(h.text === 'record' && header[k + 1]?.text === '(' )) return { kind: 'type', ownerLine };
    if (h.text === 'record' && header[k + 1]?.kind === 'id') return { kind: 'type', ownerLine };
  }
  void parent;
  return { kind: 'member', ownerLine };
}

export function isStmtKeywordStart(tok: Tok | undefined): boolean {
  return !!tok && tok.kind === 'id' && COMPOUND_START.has(tok.text);
}

/** First `;` at bracket depth 0 starting at `from`, or -1 (stops at an unmatched `}`). */
export function stmtEndFrom(tokens: Tok[], match: number[], from: number): number {
  let j = from;
  while (j < tokens.length) {
    const t = tokens[j];
    if (t.kind === 'punct') {
      if (t.text === '(' || t.text === '[' || t.text === '{') { if (match[j] < 0) return -1; j = match[j] + 1; continue; }
      if (t.text === ';') return j;
      if (t.text === '}' || t.text === ')' || t.text === ']') return -1;
    }
    j++;
  }
  return -1;
}

export function parseStructure(z: Tokenized): Struct {
  const { tokens } = z;
  if (!z.ok) return EMPTY;
  const match = matchBrackets(tokens);
  if (!match) return EMPTY;
  const braces: Brace[] = [];
  const braceAt = new Map<number, Brace>();
  const closeAt = new Map<number, Brace>();
  const stack: Brace[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (t.text === '{') {
      const parent = stack[stack.length - 1];
      const { kind, ownerLine } = classify(tokens, match, i, parent);
      const close = match[i];
      const b: Brace = { open: i, close, kind, parent: parent ? parent.kind : 'top', ownerLine, multiline: tokens[close].line !== t.line };
      braces.push(b);
      braceAt.set(i, b);
      closeAt.set(close, b);
      stack.push(b);
    } else if (t.text === '}') stack.pop();
  }
  const controls: Control[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'id' || isP(tokens[i - 1], '.') || tokens[i - 1]?.text === '@') continue;
    let c: Control | null = null;
    if (t.text === 'else') {
      c = { kw: i, name: 'else', open: -1, close: -1, head: i, bodyStart: i + 1, block: null, stmtEnd: -1, compound: false };
    } else if (CONTROL_KW.has(t.text) && isP(tokens[i + 1], '(') && match[i + 1] > 0) {
      const close = match[i + 1];
      // `do { } while (x);` tail
      if (t.text === 'while' && isP(tokens[close + 1], ';')) continue;
      c = { kw: i, name: t.text, open: i + 1, close, head: close, bodyStart: close + 1, block: null, stmtEnd: -1, compound: false };
    }
    if (!c) continue;
    const b = tokens[c.bodyStart];
    if (!b) { c.compound = true; }
    else if (isP(b, '{')) c.block = braceAt.get(c.bodyStart) ?? null;
    else if (isStmtKeywordStart(b) || b.kind === 'pp') c.compound = true;
    else {
      c.stmtEnd = stmtEndFrom(tokens, match, c.bodyStart);
      if (c.stmtEnd < 0) c.compound = true;
    }
    controls.push(c);
  }
  return { ok: true, match, braces, braceAt, closeAt, controls };
}

/** True when tokens[from..to] (inclusive) starts like a local declaration (`var x`, `int x`, `List<int> x`, `Foo.Bar x`). */
export function startsDeclaration(tokens: Tok[], from: number, to: number): boolean {
  const f = tokens[from];
  if (!f || f.kind !== 'id') return false;
  if (BUILTIN.has(f.text)) return true;
  if (KEYWORDS.has(f.text) && f.text !== 'this') return false;
  let j = from + 1;
  for (;;) {
    if ((isP(tokens[j], '.') || isP(tokens[j], '::')) && tokens[j + 1]?.kind === 'id') { j += 2; continue; }
    break;
  }
  if (isP(tokens[j], '<')) {
    let depth = 0;
    for (; j <= to; j++) {
      const t = tokens[j];
      if (t.kind === 'punct') {
        if (t.text === '<') depth++;
        else if (t.text === '>') { depth--; if (depth === 0) { j++; break; } }
        else if (![',', '.', '?', '[', ']', '::'].includes(t.text)) return false;
      }
    }
    if (depth !== 0) return false;
    while ((isP(tokens[j], '.') ) && tokens[j + 1]?.kind === 'id') j += 2;
  }
  if (isP(tokens[j], '?')) j++;
  while (isP(tokens[j], '[') && (isP(tokens[j + 1], ']') || isP(tokens[j + 1], ','))) { j = tokens[j + 1].text === ']' ? j + 2 : j + 3; }
  const name = tokens[j];
  if (!name || name.kind !== 'id' || j > to) return false;
  if (KEYWORDS.has(name.text) || ['and', 'or', 'not', 'when', 'with', 'switch'].includes(name.text)) return false;
  const nx = tokens[j + 1];
  return !!nx && nx.kind === 'punct' && ['=', ';', ',', '('].includes(nx.text);
}

/** Single simple (non-compound, non-declaration) statement inside `{ }`; returns [first, endSemicolon] token indexes or null. */
export function singleSimpleStatement(z: Tokenized, s: Struct, b: Brace): [number, number] | null {
  const { tokens } = z;
  const first = b.open + 1;
  if (b.close <= first) return null;
  const f = tokens[first];
  if (isStmtKeywordStart(f) || f.kind === 'pp' || isP(f, '{') || isP(f, ';')) return null;
  if (f.kind === 'id' && ['yield', 'goto', 'const'].includes(f.text)) return null;
  if (isId(tokens[first + 1]) && f.kind === 'id' && !KEYWORDS.has(f.text) && isP(tokens[first + 2], ':')) return null;
  const end = stmtEndFrom(tokens, s.match, first);
  if (end !== b.close - 1) return null;
  if (startsDeclaration(tokens, first, end)) return null;
  return [first, end];
}

/** True when any gap or pp token in [from..to] contains a comment / directive. */
export function rangeHasTrivia(z: Tokenized, from: number, to: number): boolean {
  for (let i = from; i <= to && i < z.tokens.length; i++) {
    if (z.tokens[i].kind === 'pp') return true;
    if (hasComment(gapOf(z, i))) return true;
  }
  return false;
}

export const isJumpStart = (tok: Tok | undefined): boolean => !!tok && tok.kind === 'id' && ['return', 'throw', 'break', 'continue', 'goto'].includes(tok.text);
export const isCallParen = (tokens: Tok[], open: number): boolean => {
  const p = tokens[open - 1];
  return !!p && p.kind === 'id' && !NOT_CALL.has(p.text) && (!KEYWORDS.has(p.text) || CALL_LIKE.has(p.text)) && !CONTROL_KW.has(p.text) && p.text !== 'catch';
};
