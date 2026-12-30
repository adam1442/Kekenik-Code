import { tokenize, type Tok } from '@/features/smartcomplete/csTokens';

/**
 * Post-processing of a model answer that goes beyond `fim.ts` (which removes special tokens and the repeated suffix):
 * where to stop while streaming, brace/paren balance, and a check for members that do not exist. Pure functions; braces inside
 * strings, chars and comments never count (the tokenizer treats them as one token).
 */

const CONTINUES_BLOCK = new Set(['else', 'catch', 'finally', 'while']); // `}` followed by these belongs to the same statement

interface LineEnd { end: number; depth: number; paren: number; last: Tok; next: Tok | undefined }

function walk(text: string): { toks: Tok[]; ends: LineEnd[]; firstNegative: Tok | null } {
  const toks = tokenize(text).tokens;
  const ends: LineEnd[] = [];
  let depth = 0;
  let paren = 0;
  let firstNegative: Tok | null = null;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.kind === 'punct') {
      if (t.text === '{') depth++;
      else if (t.text === '}') { depth--; if (depth < 0 && !firstNegative) firstNegative = t; }
      else if (t.text === '(' || t.text === '[') paren++;
      else if (t.text === ')' || t.text === ']') paren = Math.max(0, paren - 1);
    }
    const next = toks[i + 1];
    if (!next || next.line > t.endLine) ends.push({ end: t.end, depth, paren, last: t, next });
  }
  return { toks, ends, firstNegative };
}

/**
 * Streaming stop rule: offset in `raw` after which nothing more is wanted, or -1 to keep reading. The answer is complete at the first
 * line end where every `{`/`(` opened by it is closed and the line ends in `;` or `}` — a statement or a block — provided more text
 * follows (so `}` + `else` is not cut in the middle). A `}` that closes the caller's block (depth < 0) also ends it.
 */
export function completeAt(raw: string): number {
  const { ends, firstNegative } = walk(raw);
  if (firstNegative) { const ls = lineStart(raw, firstNegative.start); return ls > 0 ? ls - 1 : firstNegative.start; }
  for (const e of ends) {
    if (e.depth !== 0 || e.paren !== 0 || !e.next) continue;
    if (e.last.text !== ';' && e.last.text !== '}') continue;
    if (e.last.text === '}' && CONTINUES_BLOCK.has(e.next.text)) continue;
    return e.end;
  }
  return -1;
}

const lineStart = (text: string, at: number): number => { const nl = text.lastIndexOf('\n', at - 1); return nl < 0 ? at : nl + 1; };
const indentOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? '';

/**
 * Makes the text insertable: cuts it before a `}` that closes the caller's block, cuts back to the last line that leaves no open
 * parenthesis (a half-written call), and closes blocks the model opened but did not finish (cut by the token or line limit).
 * `firstIndent` is the indentation of the caret line (the first line of a suggestion carries none). Returns '' when nothing usable is left.
 */
export function balance(text: string, firstIndent = ''): string {
  let t = text.replace(/\s+$/, '');
  if (!t) return '';
  let w = walk(t);
  if (w.firstNegative) {
    const cut = lineStart(t, w.firstNegative.start);
    t = (cut > 0 ? t.slice(0, cut) : t.slice(0, w.firstNegative.start)).replace(/\s+$/, '');
    if (!t.trim()) return '';
    w = walk(t);
  }
  const last = w.ends[w.ends.length - 1];
  if (last && last.paren > 0) {
    const ok = [...w.ends].reverse().find((e) => e.paren === 0 && e.depth >= 0 && (e.last.text === ';' || e.last.text === '}' || e.last.text === '{' || e.last.text === ')'));
    if (!ok) return '';
    t = t.slice(0, ok.end);
    w = walk(t);
  }
  // Close what is still open, innermost first, at the indentation of the line that opened it.
  const stack: string[] = [];
  const lines = t.split('\n');
  for (const k of w.toks) {
    if (k.kind !== 'punct') continue;
    if (k.text === '{') stack.push(k.line === 0 ? firstIndent : indentOf(lines[k.line] ?? ''));
    else if (k.text === '}') stack.pop();
  }
  if (stack.length > 4) return '';
  for (const ind of stack.reverse()) t += `\n${ind}}`;
  return t;
}

/** A member of a type that every C# object has, plus names that are legal after a dot for reasons the index cannot see. */
const OBJECT_MEMBERS = new Set(['ToString', 'Equals', 'GetHashCode', 'GetType', 'ReferenceEquals', 'MemberwiseClone', 'Finalize']);

/** The part of the project index the member check needs (structural, so this file imports no index code). */
export interface MemberIndex {
  typeNamed(simple: string): unknown[];
  membersOf(info: unknown): { members: { name?: string }[]; open: boolean };
}

export interface MemberCheckInput {
  text: string;
  /** Name of the type around the caret (for `this.X`). */
  enclosingType?: string;
  index: MemberIndex | null | undefined;
  /** Names Roslyn offered for the member list at the caret (`value.` just typed). null = unknown. */
  roslynMembersAtCaret?: ReadonlySet<string> | null;
  /** Text before the caret ends with `<identifier>.` (the suggestion starts with a member name). */
  afterDot?: boolean;
}

/**
 * Returns the first member name that provably does not exist, or null. Only checked where it can be verified:
 *  • `Type.Member` / `this.Member` when `Type` is a single project type whose whole base chain is known (`open === false`);
 *  • the first identifier of the suggestion when it directly follows `x.` at the caret and Roslyn's member list for that dot is at hand.
 * Everything else (locals of unknown type, framework types, chains) is not judged: a plausible suggestion is never rejected on a guess.
 */
export function unknownMember(inp: MemberCheckInput): string | null {
  const toks = tokenize(inp.text).tokens;
  if (inp.afterDot && inp.roslynMembersAtCaret && inp.roslynMembersAtCaret.size > 0) {
    const first = toks[0];
    if (first?.kind === 'id' && !inp.roslynMembersAtCaret.has(first.text) && !OBJECT_MEMBERS.has(first.text)) return first.text;
  }
  const idx = inp.index;
  if (!idx) return null;
  for (let i = 0; i + 2 < toks.length; i++) {
    const a = toks[i];
    const dot = toks[i + 1];
    const m = toks[i + 2];
    if (a.kind !== 'id' || dot.text !== '.' || m.kind !== 'id') continue;
    if (i > 0 && toks[i - 1].text === '.') continue; // part of a longer chain: the receiver type is not `a`
    const typeName = a.text === 'this' ? inp.enclosingType : /^[A-Z]/.test(a.text) ? a.text : undefined;
    if (!typeName) continue;
    const infos = idx.typeNamed(typeName);
    if (infos.length !== 1) continue; // unknown / ambiguous
    const r = idx.membersOf(infos[0]);
    if (r.open) continue; // some base class lives outside the project
    const names = new Set(r.members.map((x) => x.name).filter(Boolean) as string[]);
    if (names.has(m.text) || OBJECT_MEMBERS.has(m.text)) continue;
    if (idx.typeNamed(m.text).length > 0) continue; // a nested type
    return m.text;
  }
  return null;
}
