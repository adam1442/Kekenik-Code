/**
 * Real C# tokenizer for the Smart Completion style engine (Agent 1).
 *
 * Unlike `postfix/csLex` (which blanks strings) this yields *tokens*, so brace / paren analysis can never be fooled by
 * literals: comments, regular / verbatim / raw / interpolated strings (nested quotes in interpolation holes included),
 * char literals and preprocessor lines are each ONE token (or part of a gap) and are never looked into.
 * Comments live in the "gap" between two tokens (`gapOf`).
 *
 * Input must use `\n` line ends (callers normalise CRLF first, see `normalizeEol`).
 */
export type TokKind = 'id' | 'num' | 'str' | 'chr' | 'punct' | 'pp';
export interface Tok {
  kind: TokKind;
  text: string;
  start: number;
  end: number;
  /** 0-based line of the first / last character. */
  line: number;
  endLine: number;
  /** Offset where the gap (whitespace + comments) before this token starts. */
  gapStart: number;
}
export interface Tokenized {
  tokens: Tok[];
  ok: boolean;
  text: string;
  /** When `ok` is false: where the construct the tokenizer could not finish starts (everything before it was tokenized). */
  failAt?: number;
  /** That construct can span lines (block comment, verbatim / raw / interpolated string), so the rest of the text may belong to it. */
  failMulti?: boolean;
}

export const gapOf = (z: Tokenized, i: number): string => z.text.slice(z.tokens[i].gapStart, z.tokens[i].start);
/** Gap holds only blanks (no comment). */
export const plainGap = (g: string): boolean => /^[ \t\r\f\v\n\u00a0\ufeff]*$/.test(g);
export const hasComment = (g: string): boolean => g.includes('//') || g.includes('/*');

export function normalizeEol(s: string): { text: string; crlf: boolean } {
  const crlf = s.includes('\r\n');
  return { text: crlf ? s.replace(/\r\n/g, '\n') : s, crlf };
}

const MULTI = ['<<=', '??=', '...', '=>', '==', '!=', '<=', '>=', '&&', '||', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '??', '?.', '::', '->', '<<', '..'];
const isIdStart = (c: string): boolean => c === '_' || (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c > '\x7f' && /\p{L}/u.test(c));
const isIdPart = (c: string): boolean => isIdStart(c) || (c >= '0' && c <= '9') || (c > '\x7f' && /\p{N}/u.test(c));

function skipChar(t: string, i: number): number {
  let j = i + 1;
  while (j < t.length) {
    const c = t[j];
    if (c === '\\') { j += 2; continue; }
    if (c === "'") return j + 1;
    if (c === '\n') return -1;
    j++;
  }
  return -1;
}

const MAX_HOLE_NEST = 32;

/** `i` is inside an interpolation hole (after its `{`). Returns the offset after the matching `}` or -1. */
function skipHole(t: string, i: number, nest: number): number {
  let depth = 1;
  let j = i;
  while (j < t.length) {
    const c = t[j];
    if (c === '"' || ((c === '$' || c === '@') && prefixThenQuote(t, j))) {
      const e = scanString(t, j, nest + 1);
      if (e < 0) return -1;
      j = e;
      continue;
    }
    if (c === "'") { const e = skipChar(t, j); if (e < 0) return -1; j = e; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return j + 1;
    j++;
  }
  return -1;
}

function prefixThenQuote(t: string, i: number): boolean {
  let j = i;
  while (t[j] === '$' || t[j] === '@') j++;
  return j > i && t[j] === '"';
}

/** `i` at the first character of a string literal (prefix included). Returns the end offset or -1 when unterminated. */
export function scanString(t: string, i: number, nest = 0): number {
  // Interpolation holes nest strings that nest holes ...: the recursion depth is bounded (thousands of nested `$"{` overflowed the stack).
  // Real code never nests more than a handful of levels; deeper means "not parseable", the same answer as an unterminated string.
  if (nest > MAX_HOLE_NEST) return -1;
  let j = i;
  let dollars = 0;
  let verbatim = false;
  while (t[j] === '$' || t[j] === '@') { if (t[j] === '$') dollars++; else verbatim = true; j++; }
  if (t[j] !== '"') return -1;
  let q = 0;
  while (t[j + q] === '"') q++;
  if (q >= 3) {
    // raw string: ends at the first run of >= q quotes
    let k = j + q;
    while (k < t.length) {
      if (t[k] === '"') {
        let r = 0;
        while (t[k + r] === '"') r++;
        if (r >= q) return k + r;
        k += r;
      } else k++;
    }
    return -1;
  }
  j++;
  while (j < t.length) {
    const c = t[j];
    if (!verbatim && c === '\\') { j += 2; continue; }
    if (c === '"') {
      if (verbatim && t[j + 1] === '"') { j += 2; continue; }
      return j + 1;
    }
    if (!verbatim && c === '\n') return -1;
    if (dollars && c === '{') {
      if (t[j + 1] === '{') { j += 2; continue; }
      const e = skipHole(t, j + 1, nest);
      if (e < 0) return -1;
      j = e;
      continue;
    }
    j++;
  }
  return -1;
}

/** Is this `str` token an interpolated string (`$"..."`, `$@"..."`, `@$"..."`, raw `$"""..."""`, `$$"""..."""`)? */
export const isInterpolated = (tokenText: string): boolean => /^[@$]*\$[@$]*"/.test(tokenText);

/**
 * Offsets (inside the token text) of the C# expressions of every interpolation hole of an interpolated string token. A hole's range covers
 * the expression and an alignment (`{x,10}` - also an expression), not the `:format` part. Returns `null` when the token cannot be parsed
 * with certainty (callers then treat the string as "may reference anything"). Not an interpolated string -> `[]`.
 */
export function interpolationHoles(t: string, nest = 0): { s: number; e: number }[] | null {
  if (!isInterpolated(t)) return [];
  if (nest > MAX_HOLE_NEST) return null;
  let j = 0;
  let dollars = 0;
  let verbatim = false;
  while (t[j] === '$' || t[j] === '@') { if (t[j] === '$') dollars++; else verbatim = true; j++; }
  let q = 0;
  while (t[j + q] === '"') q++;
  const holes: { s: number; e: number }[] = [];
  /** `i` is after the opening brace(s). Returns the offset after the closing brace(s) or -1. */
  const hole = (i: number, braces: number): number => {
    let depth = 0;
    let k = i;
    let exprEnd = -1;
    while (k < t.length) {
      const c = t[k];
      if (exprEnd < 0 && (c === '"' || ((c === '$' || c === '@') && prefixThenQuote(t, k)))) { const e = scanString(t, k, nest + 1); if (e < 0) return -1; k = e; continue; }
      if (exprEnd < 0 && c === "'") { const e = skipChar(t, k); if (e < 0) return -1; k = e; continue; }
      if (exprEnd < 0 && (c === '(' || c === '[' || c === '{')) { depth++; k++; continue; }
      if (exprEnd < 0 && (c === ')' || c === ']')) { depth--; k++; continue; }
      if (c === '}') {
        if (exprEnd < 0 && depth > 0) { depth--; k++; continue; }
        let m = 0;
        while (t[k + m] === '}') m++;
        if (m < braces) { if (exprEnd >= 0) { k += m; continue; } return -1; }
        holes.push({ s: i, e: exprEnd < 0 ? k : exprEnd });
        return k + braces;
      }
      if (exprEnd < 0 && depth === 0 && c === ':') { if (t[k + 1] === ':') { k += 2; continue; } exprEnd = k; }
      k++;
    }
    return -1;
  };
  if (q >= 3) {
    let r = 0;
    while (t[t.length - 1 - r] === '"') r++;
    if (r < q) return null;
    const end = t.length - r;
    let k = j + q;
    while (k < end) {
      if (t[k] !== '{') { k++; continue; }
      let m = 0;
      while (t[k + m] === '{') m++;
      if (m < dollars) { k += m; continue; }
      if (m >= 2 * dollars) return null;
      const after = hole(k + m, dollars);
      if (after < 0 || after > end) return null;
      k = after;
    }
    return holes;
  }
  let k = j + 1;
  const end = t.length - 1;
  while (k < end) {
    const c = t[k];
    if (!verbatim && c === '\\') { k += 2; continue; }
    if (c === '{') {
      if (t[k + 1] === '{') { k += 2; continue; }
      const after = hole(k + 1, 1);
      if (after < 0) return null;
      k = after;
      continue;
    }
    k++;
  }
  return holes;
}

export function tokenize(t: string): Tokenized {
  const n = t.length;
  const tokens: Tok[] = [];
  let i = 0;
  let line = 0;
  let gapStart = 0;
  let ok = true;
  let failAt: number | undefined;
  let failMulti = false;
  let lineHasToken = false;
  const countNl = (from: number, to: number): number => { let k = 0; for (let p = from; p < to; p++) if (t.charCodeAt(p) === 10) k++; return k; };
  while (i < n) {
    const c = t[i];
    if (c === '\n') { line++; i++; lineHasToken = false; continue; }
    if (c <= ' ' || c === '\u00a0' || c === '\ufeff') { i++; continue; }
    if (c === '/' && t[i + 1] === '/') { while (i < n && t[i] !== '\n') i++; continue; }
    if (c === '/' && t[i + 1] === '*') {
      const e = t.indexOf('*/', i + 2);
      if (e < 0) { ok = false; failAt = i; failMulti = true; break; }
      line += countNl(i, e + 2);
      i = e + 2;
      continue;
    }
    const start = i;
    const startLine = line;
    let kind: TokKind;
    let end: number;
    if (c === '#' && !lineHasToken) {
      kind = 'pp';
      end = i;
      while (end < n && t[end] !== '\n') end++;
      if (t[end - 1] === '\r') end--;
    } else if (c === '"' || ((c === '$' || c === '@') && prefixThenQuote(t, i))) {
      kind = 'str';
      end = scanString(t, i);
      if (end < 0) { ok = false; failAt = i; failMulti = /^[@$]|^"""/.test(t.slice(i, i + 3)); break; }
    } else if (c === "'") {
      kind = 'chr';
      end = skipChar(t, i);
      if (end < 0) { ok = false; failAt = i; break; }
    } else if (isIdStart(c) || (c === '@' && isIdStart(t[i + 1] ?? ''))) {
      kind = 'id';
      end = i + 1;
      while (end < n && isIdPart(t[end])) end++;
    } else if (c >= '0' && c <= '9') {
      kind = 'num';
      end = i + 1;
      while (end < n && (isIdPart(t[end]) || (t[end] === '.' && t[end + 1] >= '0' && t[end + 1] <= '9'))) end++;
    } else {
      kind = 'punct';
      end = i + 1;
      for (const m of MULTI) if (t.startsWith(m, i)) { end = i + m.length; break; }
    }
    line += countNl(start, end);
    tokens.push({ kind, text: t.slice(start, end), start, end, line: startLine, endLine: line, gapStart });
    gapStart = end;
    lineHasToken = true;
    i = end;
  }
  return ok ? { tokens, ok, text: t } : { tokens, ok, text: t, failAt, failMulti };
}
