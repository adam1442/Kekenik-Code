import { gapOf, hasComment, interpolationHoles, isInterpolated, normalizeEol, plainGap, tokenize, type Tok, type Tokenized } from '../csTokens';
import { convertName, casingOf, type DimKey, type StyleValues } from './model';
import { paramName, skipType, splitParams, statementStarts } from './analyze';
import { BODY_KW, CONTROL_KW, KEYWORDS, isCallParen, isJumpStart, parseStructure, rangeHasTrivia, singleSimpleStatement, type Struct } from './structure';

/** Where the snippet will be inserted. Lines after the first use the same coordinate system as `baseIndent`. */
export interface StyleContext {
  /** Indentation of the line the snippet is inserted into (indent of the snippet's first line). Default ''. */
  baseIndent?: string;
  /**
   * Semantic proof for `null.check`: the caller knows (e.g. from Roslyn) that none of the compared expressions has a user-defined
   * `==` / `!=`. Without it the `is null` <-> `== null` rewrite is NOT applied: `x is null` never calls an overloaded `==`, `x == null` may.
   */
  nullEqualityProven?: boolean;
  /**
   * Semantic proof for `this.use = no`: returns true when a simple name `name` in the snippet's position is certain to bind to the
   * member (not to a parameter, local, lambda parameter or local function). Without it `this.` is kept.
   */
  memberNameUnshadowed?: (name: string) => boolean;
}
type Style = StyleValues | { values: StyleValues };

interface Edit { s: number; e: number; r: string }
interface View { z: Tokenized; s: Struct; lines: string[]; unit: string; ctx: StyleContext }
type Rule = (v: StyleValues, view: View) => Edit[];

const isP = (t: Tok | undefined, s: string): boolean => !!t && t.kind === 'punct' && t.text === s;
const UNITS: Record<string, string> = { tab: '\t', s2: '  ', s3: '   ', s4: '    ', s8: '        ' };

function applyEdits(text: string, edits: Edit[]): string {
  const sorted = [...edits].sort((a, b) => b.s - a.s || b.e - a.e);
  let out = text;
  let limit = Infinity;
  for (const ed of sorted) {
    if (ed.e > limit) continue; // overlapping edit: keep the later one only
    out = out.slice(0, ed.s) + ed.r + out.slice(ed.e);
    limit = ed.s;
  }
  return out;
}

const lineIndent = (view: View, line: number): string => (line === 0 ? view.ctx.baseIndent ?? '' : /^[ \t]*/.exec(view.lines[line] ?? '')?.[0] ?? '');

/** Lines (index) that begin inside a multi-line literal: their leading whitespace is data. */
function protectedLines(z: Tokenized): Set<number> {
  const out = new Set<number>();
  for (const t of z.tokens) if (t.kind === 'str' && t.endLine > t.line) for (let l = t.line + 1; l <= t.endLine; l++) out.add(l);
  return out;
}

export function detectUnit(z: Tokenized): string | null {
  const lines = z.text.split('\n');
  const prot = protectedLines(z);
  let tabs = 0;
  const hist: Record<number, number> = {};
  let prevW = -1;
  let prevOpen = false;
  for (let l = 1; l < lines.length; l++) {
    if (prot.has(l) || !lines[l].trim()) continue;
    const ws = /^[ \t]*/.exec(lines[l])![0];
    if (ws.startsWith('\t')) { tabs++; prevW = -1; continue; }
    const w = ws.length;
    if (prevW >= 0 && w > prevW && prevOpen) { const d = w - prevW; if ([2, 3, 4, 8].includes(d)) hist[d] = (hist[d] ?? 0) + 1; }
    prevW = w;
    prevOpen = lines[l].trimEnd().endsWith('{');
  }
  const best = Object.entries(hist).sort((a, b) => b[1] - a[1] || Number(a[0]) - Number(b[0]))[0];
  if (tabs > 0 && tabs >= (best ? best[1] : 0)) return '\t';
  return best ? ' '.repeat(Number(best[0])) : null;
}

// ── rules ───────────────────────────────────────────────────────────────────────────────────────────────────────────
const reindent: Rule = (v, view) => {
  if (!v.indent || !UNITS[v.indent]) return [];
  const target = UNITS[v.indent];
  const src = detectUnit(view.z);
  if (!src || src === target) return [];
  const prot = protectedLines(view.z);
  const edits: Edit[] = [];
  let off = 0;
  view.lines.forEach((ln, l) => {
    const start = off;
    off += ln.length + 1;
    if (l === 0 || prot.has(l) || !ln.trim()) return;
    const ws = /^[ \t]*/.exec(ln)![0];
    if (!ws) return;
    let levels: number;
    let rem = 0;
    if (src === '\t') { levels = (/^\t*/.exec(ws)![0]).length; rem = ws.length - levels; } else {
      const tabs = (/^\t*/.exec(ws)![0]).length;
      const spaces = ws.length - tabs;
      levels = tabs + Math.floor(spaces / src.length);
      rem = spaces % src.length;
    }
    const next = target.repeat(levels) + ' '.repeat(rem);
    if (next !== ws) edits.push({ s: start, e: start + ws.length, r: next });
  });
  return edits;
};

const wantBody = (v: StyleValues, first: Tok): string | undefined => (isJumpStart(first) ? v['single.guard'] ?? v['single.body'] : v['single.body']);

const bodyRule: Rule = (v, view) => {
  if (!v['single.body'] && !v['single.guard']) return [];
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  for (const c of s.controls) {
    if (!BODY_KW.has(c.name) || c.compound) continue;
    const owner = lineIndent(view, tokens[c.kw].line);
    let first: number;
    let cur: 'braced' | 'nextLine' | 'sameLine';
    let end: number;
    if (c.block) {
      const one = singleSimpleStatement(z, s, c.block);
      if (!one) continue;
      [first, end] = one;
      cur = 'braced';
    } else if (c.stmtEnd >= 0) {
      first = c.bodyStart;
      end = c.stmtEnd;
      cur = tokens[first].line > tokens[c.head].endLine ? 'nextLine' : 'sameLine';
    } else continue;
    const want = wantBody(v, tokens[first]);
    if (!want || want === cur) continue;
    const stmt = z.text.slice(tokens[first].start, tokens[end].end);
    const headEnd = tokens[c.head].end;
    if (cur === 'braced' && c.block) {
      if (rangeHasTrivia(z, c.block.open, c.block.close)) continue;
      const sep = want === 'sameLine' && !stmt.includes('\n') ? ' ' : `\n${owner}${view.unit}`;
      edits.push({ s: headEnd, e: tokens[c.block.close].end, r: sep + stmt });
      continue;
    }
    if (hasComment(gapOf(z, first)) || !plainGap(gapOf(z, first))) continue;
    if (want === 'braced') {
      edits.push({ s: headEnd, e: tokens[end].end, r: ` {\n${owner}${view.unit}${stmt}\n${owner}}` });
      continue;
    }
    if (want === 'sameLine' && cur === 'nextLine' && !stmt.includes('\n')) edits.push({ s: headEnd, e: tokens[first].start, r: ' ' });
    else if (want === 'nextLine' && cur === 'sameLine') {
      edits.push({ s: headEnd, e: tokens[first].start, r: `\n${owner}${view.unit}` });
      const el = tokens[end + 1];
      if (el && el.kind === 'id' && el.text === 'else' && el.line === tokens[end].endLine && plainGap(gapOf(z, end + 1))) edits.push({ s: tokens[end].end, e: el.start, r: `\n${owner}` });
    }
  }
  return edits;
};

const BRACE_DIM: Partial<Record<string, DimKey>> = { member: 'brace.decl', type: 'brace.decl', namespace: 'brace.decl', control: 'brace.control', lambda: 'brace.lambda', init: 'brace.init' };
const braceRule: Rule = (v, view) => {
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  for (const b of s.braces) {
    const dim = BRACE_DIM[b.kind];
    const want = dim ? v[dim] : undefined;
    if (!want || !b.multiline || b.open === 0) continue;
    const prev = tokens[b.open - 1];
    if (prev.kind === 'pp') continue;
    const g = gapOf(z, b.open);
    if (!plainGap(g)) continue;
    const cur = tokens[b.open].line > prev.endLine ? 'nl' : 'same';
    if (cur === want) continue;
    edits.push({ s: prev.end, e: tokens[b.open].start, r: want === 'nl' ? `\n${lineIndent(view, b.ownerLine)}` : ' ' });
  }
  return edits;
};

const elseRule: Rule = (v, view) => {
  const want = v['else.line'];
  if (!want) return [];
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind !== 'id' || !(t.text === 'else' || t.text === 'catch' || t.text === 'finally') || !isP(tokens[i - 1], '}') || s.closeAt.get(i - 1)?.kind !== 'control') continue;
    if (!plainGap(gapOf(z, i))) continue;
    const cur = t.line > tokens[i - 1].endLine ? 'nl' : 'same';
    if (cur === want) continue;
    edits.push({ s: tokens[i - 1].end, e: t.start, r: want === 'nl' ? `\n${lineIndent(view, tokens[i - 1].line)}` : ' ' });
  }
  return edits;
};

const oneLineGap = (z: Tokenized, i: number): boolean => { const g = gapOf(z, i); return plainGap(g) && !g.includes('\n'); };
const setGap = (z: Tokenized, i: number, r: string): Edit | null => (gapOf(z, i) === r ? null : { s: z.tokens[i].gapStart, e: z.tokens[i].start, r });

const parenRule: Rule = (v, view) => {
  if (!v['paren.control'] && !v['paren.call']) return [];
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  const push = (e: Edit | null): void => { if (e) edits.push(e); };
  for (let i = 0; i < tokens.length; i++) {
    if (!isP(tokens[i], '(') || s.match[i] <= i + 1) continue;
    const p = tokens[i - 1];
    const ctrl = !!p && p.kind === 'id' && CONTROL_KW.has(p.text);
    const want = ctrl ? v['paren.control'] : isCallParen(tokens, i) ? v['paren.call'] : undefined;
    if (!want) continue;
    const close = s.match[i];
    if (!oneLineGap(z, i + 1) || !oneLineGap(z, close)) continue;
    push(setGap(z, i + 1, want === 'both' || want === 'leading' ? ' ' : ''));
    push(setGap(z, close, want === 'both' || want === 'trailing' ? ' ' : ''));
  }
  return edits;
};

const kwRule: Rule = (v, view) => {
  const want = v['kw.space'];
  if (!want) return [];
  const { z } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  for (let i = 1; i < tokens.length; i++) {
    if (!isP(tokens[i], '(')) continue;
    const p = tokens[i - 1];
    if (p.kind !== 'id' || !CONTROL_KW.has(p.text) || (i > 1 && isP(tokens[i - 2], '.')) || !oneLineGap(z, i)) continue;
    const e = setGap(z, i, want === 'space' ? ' ' : '');
    if (e) edits.push(e);
  }
  return edits;
};

const OPS = new Set(['=', '==', '!=', '&&', '||', '<=', '>=', '+=', '-=', '=>']);
const spacingRule: Rule = (v, view) => {
  if (!v['op.space'] && !v['comma.space']) return [];
  const { z } = view;
  const { tokens } = z;
  const n = tokens.length;
  const edits: Edit[] = [];
  for (let i = 1; i < n - 1; i++) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (OPS.has(t.text) && v['op.space']) {
      if (tokens[i - 1].kind === 'pp' || !oneLineGap(z, i) || !oneLineGap(z, i + 1)) continue;
      const g = v['op.space'] === 'spaced' ? ' ' : '';
      for (const k of [i, i + 1]) { const e = setGap(z, k, g); if (e) edits.push(e); }
    } else if (t.text === ',' && v['comma.space']) {
      const nx = tokens[i + 1];
      if (nx.kind === 'punct' && [',', '>', ')', ']', '}'].includes(nx.text)) continue;
      if (!oneLineGap(z, i + 1)) continue;
      const e = setGap(z, i + 1, v['comma.space'] === 'space' ? ' ' : '');
      if (e) edits.push(e);
    }
  }
  return edits;
};

/** Start of the primary expression (`a.b?.c(x)[0]`) that ends at tokens[end]; -1 when it does not look like one. */
function chainStart(tokens: Tok[], match: number[], end: number): number {
  let j = end;
  for (;;) {
    const t = tokens[j];
    if (!t) return -1;
    if ((isP(t, ')') || isP(t, ']')) && match[j] > 0) { j = match[j] - 1; if (j < 0) return -1; continue; }
    if (t.kind !== 'id' || (KEYWORDS.has(t.text) && t.text !== 'this' && t.text !== 'base')) return -1;
    const p = tokens[j - 1];
    if (p && (isP(p, '.') || isP(p, '?.')) && j >= 2) { j -= 2; continue; }
    return j;
  }
}
const SAFE_LEFT = new Set(['(', ',', '=', '&&', '||', '?', ':', '{', ';', '=>', '}', '[']);
const safeLeft = (tokens: Tok[], start: number): boolean => {
  const p = tokens[start - 1];
  if (!p) return true;
  return (p.kind === 'punct' && SAFE_LEFT.has(p.text)) || (p.kind === 'id' && (p.text === 'return' || p.text === 'yield'));
};

const nullRule: Rule = (v, view) => {
  const want = v['null.check'];
  // A token-shape rewrite cannot know the operand's type: `==` may be overloaded, `is null` never calls it. Needs proof from the caller.
  if (!want || !view.ctx.nullEqualityProven) return [];
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  for (let i = 1; i < tokens.length - 1; i++) {
    const t = tokens[i];
    let nullIdx = -1;
    let repl = '';
    if (want === 'is' && (isP(t, '==') || isP(t, '!=')) && tokens[i + 1].kind === 'id' && tokens[i + 1].text === 'null') { nullIdx = i + 1; repl = t.text === '==' ? 'is null' : 'is not null'; }
    else if (want === 'eq' && t.kind === 'id' && t.text === 'is') {
      if (tokens[i + 1].text === 'null') { nullIdx = i + 1; repl = '== null'; }
      else if (tokens[i + 1].text === 'not' && tokens[i + 2]?.text === 'null') { nullIdx = i + 2; repl = '!= null'; }
    }
    if (nullIdx < 0) continue;
    const after = tokens[nullIdx + 1];
    if (after && ((after.kind === 'id' && ['and', 'or'].includes(after.text)) || isP(after, '.') || isP(after, '?.') || isP(after, '['))) continue;
    const cs = chainStart(tokens, s.match, i - 1);
    if (cs < 0 || !safeLeft(tokens, cs)) continue;
    if (rangeHasTrivia(z, i, nullIdx)) continue;
    edits.push({ s: t.start, e: tokens[nullIdx].end, r: repl });
  }
  return edits;
};

const TEXT = (z: Tokenized, a: number, b: number): string => z.text.slice(z.tokens[a].start, z.tokens[b].end).replace(/\s+/g, '');
const MODS = new Set(['public', 'private', 'protected', 'internal', 'static', 'readonly', 'volatile', 'required', 'new']);

const newVarRule: Rule = (v, view) => {
  if (!v['local.var'] && !v['new.target']) return [];
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  for (const { i: st, scope } of statementStarts(tokens, s).starts) {
    const isField = scope === 'type';
    if (!isField && !['member', 'control', 'block', 'lambda'].includes(scope)) continue;
    let k = st;
    if (isField) { while (isP(tokens[k], '[') && s.match[k] > 0) k = s.match[k] + 1; while (tokens[k]?.kind === 'id' && MODS.has(tokens[k].text)) k++; }
    const f = tokens[k];
    if (!f || f.kind !== 'id') continue;
    let lhsEnd: number; // exclusive end index of the LHS type tokens
    let isVar = false;
    if (f.text === 'var' && !isField) { isVar = true; lhsEnd = k + 1; } else { lhsEnd = skipType(tokens, s.match, k); if (lhsEnd < 0 || KEYWORDS.has(f.text) && !['int', 'string', 'bool', 'object', 'long', 'double', 'float', 'decimal', 'char', 'byte'].includes(f.text)) continue; }
    const name = tokens[lhsEnd];
    if (!name || name.kind !== 'id' || !isP(tokens[lhsEnd + 1], '=')) continue;
    const newIdx = lhsEnd + 2;
    if (tokens[newIdx]?.kind !== 'id' || tokens[newIdx].text !== 'new') continue;
    let rhsTypeEnd: number; // exclusive; == newIdx + 1 when `new(`
    if (isP(tokens[newIdx + 1], '(')) rhsTypeEnd = newIdx + 1;
    else { rhsTypeEnd = skipType(tokens, s.match, newIdx + 1); if (rhsTypeEnd < 0 || !isP(tokens[rhsTypeEnd], '(')) continue; }
    const rhsTarget = rhsTypeEnd === newIdx + 1;
    if (!isVar && !rhsTarget && TEXT(z, k, lhsEnd - 1) !== TEXT(z, newIdx + 1, rhsTypeEnd - 1)) continue;
    const lhsText = isVar ? '' : z.text.slice(tokens[k].start, tokens[lhsEnd - 1].end);
    const rhsText = rhsTarget ? '' : z.text.slice(tokens[newIdx + 1].start, tokens[rhsTypeEnd - 1].end);
    if (rangeHasTrivia(z, k, rhsTypeEnd)) continue;
    const typeText = isVar ? rhsText : lhsText;
    const wantVar = !isField && v['local.var'] === 'var';
    const wantTarget = v['new.target'] === 'target';
    const wantExplicitNew = v['new.target'] === 'explicit';
    if (isVar && !wantVar && v['local.var'] === 'explicit') {
      edits.push({ s: tokens[k].start, e: tokens[k].end, r: typeText });
      if (wantTarget) edits.push({ s: tokens[newIdx].end, e: tokens[rhsTypeEnd - 1].end, r: '' });
    } else if (!isVar && wantVar) {
      edits.push({ s: tokens[k].start, e: tokens[lhsEnd - 1].end, r: 'var' });
      if (rhsTarget) edits.push({ s: tokens[newIdx].end, e: tokens[newIdx].end, r: ` ${typeText}` });
    } else if (!isVar) {
      if (wantTarget && !rhsTarget) edits.push({ s: tokens[newIdx].end, e: tokens[rhsTypeEnd - 1].end, r: '' });
      else if (wantExplicitNew && rhsTarget) edits.push({ s: tokens[newIdx].end, e: tokens[newIdx].end, r: ` ${typeText}` });
    }
  }
  return edits;
};

const thisRule: Rule = (v, view) => {
  if (v['this.use'] !== 'no') return [];
  // Dropping `this.` can change which variable is written (`this._value = _value` with a parameter `_value`): only with proof of no shadowing.
  const unshadowed = view.ctx.memberNameUnshadowed;
  if (!unshadowed) return [];
  const { z } = view;
  const { tokens } = z;
  const hole = holeIds(z);
  if (!hole.ok) return [];
  // any other simple-name use of the same identifier in the snippet (parameter, local, lambda / local-function parameter, hole reference) may be the shadowing one
  const simple = new Set<string>(hole.ids.map((h) => h.text));
  for (let i = 0; i < tokens.length; i++) if (tokens[i].kind === 'id' && !isP(tokens[i - 1], '.')) simple.add(tokens[i].text);
  const edits: Edit[] = [];
  for (let i = 0; i < tokens.length - 2; i++) {
    if (tokens[i].kind === 'id' && tokens[i].text === 'this' && isP(tokens[i + 1], '.') && tokens[i + 2].kind === 'id' && !isP(tokens[i - 1], '.') && ['_camel', 'm_camel', 's_camel'].includes(casingOf(tokens[i + 2].text)) && !rangeHasTrivia(z, i + 1, i + 2) && oneLineGap(z, i + 1) && gapOf(z, i + 1) === '') {
      const name = tokens[i + 2].text;
      if (simple.has(name) || !unshadowed(name)) continue;
      edits.push({ s: tokens[i].start, e: tokens[i + 2].start, r: '' });
    }
  }
  return edits;
};

const exprBodyRule: Rule = (v, view) => {
  const want = v['method.body'];
  if (!want) return [];
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  if (want === 'arrow') {
    for (const b of s.braces) {
      if (b.kind !== 'member' || b.parent !== 'type' || !isP(tokens[b.open - 1], ')')) continue;
      const one = singleSimpleStatement(z, s, b);
      if (!one || rangeHasTrivia(z, b.open, b.close)) continue;
      const [first, end] = one;
      const hs = s.match[b.open - 1] - 1;
      if (hs < 0 || tokens[hs].kind !== 'id') continue;
      const f = tokens[first];
      let expr: string;
      if (f.text === 'return') { if (end === first + 1) continue; expr = z.text.slice(tokens[first + 1].start, tokens[end - 1].end); }
      else expr = z.text.slice(f.start, tokens[end - 1].end);
      if (/^(?:break|continue|goto|yield)\b/.test(expr) || /\n/.test(expr)) continue;
      edits.push({ s: tokens[b.open - 1].end, e: tokens[b.close].end, r: ` => ${expr};` });
    }
    return edits;
  }
  // arrow -> block
  const { starts } = statementStarts(tokens, s);
  for (const { i: st, scope } of starts) {
    if (scope !== 'type') continue;
    let k = st;
    while (isP(tokens[k], '[') && s.match[k] > 0) k = s.match[k] + 1;
    const hdr0 = k;
    let arrow = -1;
    let open = -1;
    for (let j = k; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.kind !== 'punct') continue;
      if (t.text === '(' && open < 0) { open = j; j = s.match[j]; continue; }
      if (t.text === '=>') { arrow = j; break; }
      if (['=', ';', '{', '}'].includes(t.text)) break;
      if (t.text === '(' || t.text === '[') j = s.match[j];
    }
    if (arrow < 0 || open < 0 || s.match[open] !== arrow - 1 || tokens[open - 1]?.kind !== 'id') continue;
    const semi = (() => { let j = arrow + 1; while (j < tokens.length) { const t = tokens[j]; if (isP(t, '(') || isP(t, '[') || isP(t, '{')) { if (s.match[j] < 0) return -1; j = s.match[j] + 1; continue; } if (isP(t, ';')) return j; if (isP(t, '}')) return -1; j++; } return -1; })();
    if (semi < 0 || semi === arrow + 1 || rangeHasTrivia(z, arrow, semi)) continue;
    const head = tokens.slice(hdr0, open - 1);
    const mods = head.filter((t) => t.kind === 'id' && (MODS.has(t.text) || t.text === 'async' || t.text === 'override' || t.text === 'virtual' || t.text === 'abstract' || t.text === 'sealed' || t.text === 'partial' || t.text === 'unsafe' || t.text === 'extern'));
    const typeToks = head.filter((t) => !mods.includes(t));
    const isAsync = mods.some((t) => t.text === 'async');
    const typeText = typeToks.map((t) => t.text).join('');
    const noValue = typeToks.length === 0 || typeText === 'void' || (isAsync && /^(?:System\.Threading\.Tasks\.)?(?:Task|ValueTask)$/.test(typeText));
    const expr = z.text.slice(tokens[arrow + 1].start, tokens[semi - 1].end);
    const owner = lineIndent(view, tokens[st].line);
    const stmt = tokens[arrow + 1].text === 'throw' || noValue ? `${expr};` : `return ${expr};`;
    if (/\n/.test(expr)) continue;
    edits.push({ s: tokens[arrow].start, e: tokens[semi].end, r: `{\n${owner}${view.unit}${stmt}\n${owner}}` });
  }
  return edits;
};

const blankRule: Rule = (v, view) => {
  const want = v['blank.members'];
  if (!want) return [];
  const { z, s } = view;
  const { tokens } = z;
  const edits: Edit[] = [];
  for (const b of s.braces) {
    if (b.parent !== 'type' || !b.multiline || (b.kind !== 'member' && b.kind !== 'type')) continue;
    const next = tokens[b.close + 1];
    if (!next || next.kind === 'pp' || isP(next, '}') || next.line === tokens[b.close].endLine) continue;
    const g = gapOf(z, b.close + 1);
    if (hasComment(g) || !plainGap(g)) continue;
    const nl = (g.match(/\n/g) ?? []).length;
    const tail = g.slice(g.lastIndexOf('\n') + 1);
    if (want === 'one' && nl < 2) edits.push({ s: tokens[b.close].end, e: next.start, r: `\n\n${tail}` });
    else if (want === 'none' && nl >= 2) edits.push({ s: tokens[b.close].end, e: next.start, r: `\n${tail}` });
  }
  return edits;
};

/** An identifier inside an interpolation hole (`$"{count}"`), with offsets in the snippet text. */
interface HoleId { text: string; start: number; end: number; memberAccess: boolean; uncertain: boolean }
const UNCERTAIN_IN_HOLE = new Set(['out', 'var', 'is', 'from', 'let', 'into', 'switch', 'new', 'delegate']);
/**
 * Identifiers inside the holes of every interpolated string of `z` (nested interpolation included): they are C# code, not text.
 * `ok` is false when a hole cannot be parsed with certainty. `uncertain` marks ids of holes that may declare names (lambda, `out var`, patterns).
 */
function holeIds(z: Tokenized): { ids: HoleId[]; ok: boolean } {
  const ids: HoleId[] = [];
  let ok = true;
  const walk = (tokens: Tok[], base: number, depth: number): void => {
    for (const t of tokens) {
      if (t.kind !== 'str' || !isInterpolated(t.text)) continue;
      const holes = depth > 32 ? null : interpolationHoles(t.text);
      if (!holes) { ok = false; continue; }
      for (const h of holes) {
        const sub = t.text.slice(h.s, h.e);
        const st = tokenize(sub);
        if (!st.ok) { ok = false; continue; }
        const uncertain = st.tokens.some((x) => (x.kind === 'punct' && x.text === '=>') || (x.kind === 'id' && UNCERTAIN_IN_HOLE.has(x.text)));
        const origin = base + t.start + h.s;
        st.tokens.forEach((x, k) => {
          if (x.kind !== 'id') return;
          const p = st.tokens[k - 1];
          const memberAccess = !!p && isP(p, '.') && st.tokens[k - 2]?.text !== 'this';
          ids.push({ text: x.text, start: origin + x.start, end: origin + x.end, memberAccess, uncertain });
        });
        walk(st.tokens, origin, depth + 1);
      }
    }
  };
  walk(z.tokens, 0, 0);
  return { ids, ok };
}

/** Renames symbols *declared inside the snippet* (fields, constants, async methods, interfaces) to the user's convention. */
const namingRule: Rule = (v, view) => {
  if (!v['name.field'] && !v['name.static'] && !v['name.const'] && !v['name.async'] && !v['name.interface']) return [];
  const { z, s } = view;
  const { tokens } = z;
  const map = new Map<string, string>();
  const params = new Set<string>();
  const all = new Set<string>();
  for (const t of tokens) if (t.kind === 'id') all.add(t.text);
  // Interpolation holes are code: references inside them are renamed with the declaration. A hole that cannot be parsed with certainty,
  // or one that may declare names (lambda, `out var`, pattern), makes the rename of the names it mentions unsafe -> they are left alone.
  const hole = holeIds(z);
  for (const h of hole.ids) all.add(h.text);
  const { starts } = statementStarts(tokens, s);
  for (const { i: st, scope } of starts) {
    if (scope === 'top' || scope === 'namespace') {
      let q = st;
      while (isP(tokens[q], '[') && s.match[q] > 0) q = s.match[q] + 1;
      while (tokens[q]?.kind === 'id' && MODS.has(tokens[q].text)) q++;
      if (tokens[q]?.text === 'interface' && tokens[q + 1]?.kind === 'id' && v['name.interface']) {
        const nm = tokens[q + 1].text;
        const isI = /^I[A-Z]/.test(nm);
        if (v['name.interface'] === 'yes' && !isI) map.set(nm, `I${nm.charAt(0).toUpperCase()}${nm.slice(1)}`);
        else if (v['name.interface'] === 'no' && isI) map.set(nm, nm.slice(1));
      }
      continue;
    }
    if (scope !== 'type') continue;
    let k = st;
    while (isP(tokens[k], '[') && s.match[k] > 0) k = s.match[k] + 1;
    const mods = new Set<string>();
    while (tokens[k]?.kind === 'id' && (MODS.has(tokens[k].text) || ['const', 'async', 'override', 'virtual', 'abstract', 'sealed', 'partial'].includes(tokens[k].text))) { mods.add(tokens[k].text); k++; }
    const f = tokens[k];
    if (!f || f.kind !== 'id') continue;
    if (['class', 'struct', 'interface', 'enum', 'record', 'delegate', 'event', 'operator', 'implicit', 'explicit'].includes(f.text)) continue;
    const after = skipType(tokens, s.match, k);
    if (after < 0) continue;
    if (isP(tokens[after], '(') && s.match[after] > 0) {
      for (const p of splitParams(tokens, s.match, after)) { const nm = paramName(p); if (nm) params.add(nm.text); }
      continue;
    }
    const name = tokens[after];
    if (!name || name.kind !== 'id') continue;
    const nx = tokens[after + 1];
    if (isP(nx, '(')) {
      const typeText = tokens.slice(k, after).map((t) => t.text).join('');
      const isTask = /^(?:System\.Threading\.Tasks\.)?(?:Task|ValueTask)(?:<.*>)?$/.test(typeText);
      if (v['name.async'] && (mods.has('async') || isTask) && name.text !== 'Main' && !mods.has('override')) {
        if (v['name.async'] === 'yes' && !name.text.endsWith('Async')) map.set(name.text, `${name.text}Async`);
        else if (v['name.async'] === 'no' && name.text.endsWith('Async') && name.text.length > 5) map.set(name.text, name.text.slice(0, -5));
      }
      for (const p of splitParams(tokens, s.match, after + 1)) { const nm = paramName(p); if (nm) params.add(nm.text); }
      continue;
    }
    if (!(isP(nx, '=') || isP(nx, ';') || isP(nx, ','))) continue;
    const vis = mods.has('public') || mods.has('protected') || (mods.has('internal') && !mods.has('private'));
    const dim: DimKey | null = mods.has('const') ? 'name.const' : vis ? null : mods.has('static') ? 'name.static' : 'name.field';
    const target = dim ? v[dim] : undefined;
    if (!target) continue;
    const cur = casingOf(name.text);
    if (cur === 'other' || cur === target) continue;
    const next = convertName(name.text, target);
    if (next !== name.text && casingOf(next) === target) map.set(name.text, next);
  }
  const locals = new Set<string>(params);
  for (const { i: st, scope } of starts) {
    if (!['member', 'control', 'block', 'lambda'].includes(scope)) continue;
    const e = tokens[st];
    if (e?.kind !== 'id') continue;
    const after = e.text === 'var' ? st + 1 : skipType(tokens, s.match, st);
    if (after > 0 && tokens[after]?.kind === 'id' && isP(tokens[after + 1], '=')) locals.add(tokens[after].text);
  }
  for (const h of hole.ids) if (h.uncertain) locals.add(h.text);
  const edits: Edit[] = [];
  for (const [from, to] of map) {
    if (all.has(to) || locals.has(from)) continue;
    if (!hole.ok && tokens.some((t) => t.kind === 'str' && isInterpolated(t.text))) continue; // an interpolated string we cannot read: it may use the name
    for (const h of hole.ids) if (h.text === from && !h.memberAccess) edits.push({ s: h.start, e: h.end, r: to });
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.kind !== 'id' || t.text !== from) continue;
      const p = tokens[i - 1];
      if (p && isP(p, '.') && !(tokens[i - 2]?.text === 'this')) continue;
      edits.push({ s: t.start, e: t.end, r: to });
    }
  }
  return edits;
};

const RULES: { name: string; rule: Rule; tokensChange: boolean }[] = [
  { name: 'reindent', rule: reindent, tokensChange: false },
  { name: 'body', rule: bodyRule, tokensChange: true },
  { name: 'exprBody', rule: exprBodyRule, tokensChange: true },
  { name: 'brace', rule: braceRule, tokensChange: false },
  { name: 'else', rule: elseRule, tokensChange: false },
  { name: 'paren', rule: parenRule, tokensChange: false },
  { name: 'kw', rule: kwRule, tokensChange: false },
  { name: 'spacing', rule: spacingRule, tokensChange: false },
  { name: 'null', rule: nullRule, tokensChange: true },
  { name: 'newVar', rule: newVarRule, tokensChange: true },
  { name: 'this', rule: thisRule, tokensChange: true },
  { name: 'blank', rule: blankRule, tokensChange: false },
  { name: 'naming', rule: namingRule, tokensChange: true },
];

const sig = (z: Tokenized): string => z.tokens.map((t) => t.text).join('\u0001');

/**
 * Restyles `snippet` to the user's habits. Pure and idempotent; never changes what the code means:
 *  - only whitespace is touched, except for brace add/remove around a single simple statement, `var` / `new()` forms,
 *    expression-bodied <-> block members and renames of symbols *declared in the snippet* (references inside interpolation holes included);
 *  - rewrites whose meaning depends on information a text snippet does not have are off unless the caller proves them safe:
 *    `is null` <-> `== null` (`StyleContext.nullEqualityProven`) and dropping `this.` (`StyleContext.memberNameUnshadowed`);
 *  - anything that cannot be tokenized or has unbalanced brackets is returned unchanged;
 *  - dimensions missing from `style` (not enough evidence) are left exactly as written.
 */
export function applyStyle(snippet: string, style: Style, ctx: StyleContext = {}): string {
  const v: StyleValues = 'values' in style && typeof (style as { values: unknown }).values === 'object' ? (style as { values: StyleValues }).values : (style as StyleValues);
  if (!snippet || !Object.keys(v).length) return snippet;
  const { text, crlf } = normalizeEol(snippet);
  let cur = text;
  let z = tokenize(cur);
  let s = parseStructure(z);
  if (!z.ok || !s.ok) return snippet;
  const unit = (v.indent && UNITS[v.indent]) || detectUnit(z) || '    ';
  for (const { rule, tokensChange } of RULES) {
    let edits: Edit[];
    try { edits = rule(v, { z, s, lines: cur.split('\n'), unit, ctx }); } catch { continue; }
    if (!edits.length) continue;
    const next = applyEdits(cur, edits);
    if (next === cur) continue;
    const nz = tokenize(next);
    const ns = parseStructure(nz);
    if (!nz.ok || !ns.ok) continue;
    if (!tokensChange && sig(nz) !== sig(z)) continue;
    cur = next;
    z = nz;
    s = ns;
  }
  return crlf ? cur.replace(/\n/g, '\r\n') : cur;
}
