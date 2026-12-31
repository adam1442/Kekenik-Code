import { gapOf, hasComment, normalizeEol, plainGap, tokenize, type Tok } from '../csTokens';
import { casingOf, SUGGESTED_WEIGHT, type DimKey, type Obs } from './model';
import { CONTROL_KW, BODY_KW, KEYWORDS, isCallParen, isJumpStart, parseStructure, singleSimpleStatement, startsDeclaration, stmtEndFrom, type BraceKind, type Struct } from './structure';

export interface AnalyzeOptions {
  /** Receives the trimmed text of the line an observation comes from; true = the line was suggested by the app (reduced weight). */
  discount?: (lineText: string) => boolean;
  /** Files longer than this are skipped (weak machines). */
  maxChars?: number;
}

const isP = (t: Tok | undefined, s: string): boolean => !!t && t.kind === 'punct' && t.text === s;
const MODS = new Set(['public', 'private', 'protected', 'internal', 'static', 'readonly', 'const', 'async', 'override', 'virtual', 'abstract', 'new', 'partial', 'unsafe', 'extern', 'sealed', 'volatile', 'required', 'file']);
const TYPE_KW = new Set(['class', 'struct', 'interface', 'enum', 'record']);
const OPS = new Set(['=', '==', '!=', '&&', '||', '<=', '>=', '+=', '-=', '=>']);
const EXEC_SCOPES = new Set<string>(['member', 'control', 'block', 'lambda']);

export function skipAngles(tokens: Tok[], k: number): number {
  let depth = 0;
  for (let j = k; j < tokens.length; j++) {
    const t = tokens[j];
    if (t.kind === 'punct') {
      if (t.text === '<') depth++;
      else if (t.text === '>') { if (--depth === 0) return j + 1; }
      else if (![',', '.', '?', '[', ']', '::', '(', ')', '*'].includes(t.text)) return -1;
    } else if (t.kind !== 'id') return -1;
  }
  return -1;
}

/** Index just after a type reference starting at `j` (`List<int>?[]`, `A.B`, `(int a, int b)`), or -1. */
export function skipType(tokens: Tok[], match: number[], j: number): number {
  let k = j;
  if (isP(tokens[k], '(')) { if (match[k] < 0) return -1; k = match[k] + 1; }
  else {
    if (tokens[k]?.kind !== 'id') return -1;
    k++;
    for (;;) {
      if ((isP(tokens[k], '.') || isP(tokens[k], '::')) && tokens[k + 1]?.kind === 'id') { k += 2; continue; }
      if (isP(tokens[k], '<')) { const e = skipAngles(tokens, k); if (e < 0) return -1; k = e; continue; }
      break;
    }
  }
  if (isP(tokens[k], '?')) k++;
  while (isP(tokens[k], '[') && match[k] > 0) {
    let onlyCommas = true;
    for (let m = k + 1; m < match[k]; m++) if (!isP(tokens[m], ',')) onlyCommas = false;
    if (!onlyCommas) break;
    k = match[k] + 1;
  }
  return k;
}

export function splitParams(tokens: Tok[], match: number[], open: number): Tok[][] {
  const close = match[open];
  const out: Tok[][] = [];
  let cur: Tok[] = [];
  let angle = 0;
  for (let j = open + 1; j < close; j++) {
    const t = tokens[j];
    if (t.kind === 'punct') {
      if (t.text === '(' || t.text === '[' || t.text === '{') { for (let m = j; m <= match[j]; m++) cur.push(tokens[m]); j = match[j]; continue; }
      if (t.text === '<') angle++;
      else if (t.text === '>') angle--;
      else if (t.text === ',' && angle <= 0) { out.push(cur); cur = []; continue; }
    }
    cur.push(t);
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Parameter name = last identifier before the default value. */
export function paramName(p: Tok[]): Tok | null {
  let end = p.length;
  const eq = p.findIndex((t) => isP(t, '='));
  if (eq >= 0) end = eq;
  for (let j = end - 1; j >= 0; j--) if (p[j].kind === 'id') return p[j];
  return null;
}

export interface StmtStart { i: number; scope: BraceKind | 'top' }
/** Token indexes where a statement / member starts (bracket-depth aware, lambda bodies included) and the scope kind of every token. */
export function statementStarts(tokens: Tok[], s: Struct): { starts: StmtStart[]; scopeOf: (BraceKind | 'top')[] } {
  const n = tokens.length;
  const scopeOf: (BraceKind | 'top')[] = new Array(n);
  const stack: { kind: BraceKind; depth: number }[] = [];
  let depth = 0;
  let atStart = true;
  const bodyStarts = new Set<number>();
  for (const c of s.controls) if (!c.block && !c.compound) bodyStarts.add(c.bodyStart);
  const starts: StmtStart[] = [];
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    const scope = stack.length ? stack[stack.length - 1].kind : 'top';
    scopeOf[i] = scope;
    if (bodyStarts.has(i)) atStart = true;
    if (atStart && depth === 0) { starts.push({ i, scope }); atStart = false; }
    if (t.kind !== 'punct') continue;
    if (t.text === '(' || t.text === '[') depth++;
    else if (t.text === ')' || t.text === ']') depth--;
    else if (t.text === '{') {
      stack.push({ kind: s.braceAt.get(i)?.kind ?? 'block', depth });
      depth = 0;
      atStart = true;
    } else if (t.text === '}') {
      const top = stack.pop();
      depth = top?.depth ?? 0;
      atStart = depth === 0;
    } else if (t.text === ';' && depth === 0) atStart = true;
  }
  return { starts, scopeOf };
}

export function analyzeCs(source: string, opt: AnalyzeOptions = {}): Obs {
  try {
    return analyzeInner(source, opt);
  } catch {
    return {};
  }
}

function analyzeInner(source: string, opt: AnalyzeOptions): Obs {
  const { text } = normalizeEol(source);
  if (text.length > (opt.maxChars ?? 400_000)) return {};
  const z = tokenize(text);
  if (!z.ok || z.tokens.length === 0) return {};
  const s = parseStructure(z);
  if (!s.ok) return {};
  const { tokens } = z;
  const n = tokens.length;
  const lines = text.split('\n');
  const obs: Obs = {};
  const add = (dim: DimKey, option: string, at: number): void => {
    let w = 1;
    if (opt.discount && opt.discount((lines[tokens[at].line] ?? '').trim())) w = SUGGESTED_WEIGHT;
    const b = (obs[dim] ??= {});
    b[option] = (b[option] ?? 0) + w;
  };
  /** Single-line blank gap before token i: 'none' | 'space' | null (newline / comment). */
  const sp = (i: number): 'none' | 'space' | null => {
    const g = gapOf(z, i);
    if (!plainGap(g) || g.includes('\n')) return null;
    return g.length ? 'space' : 'none';
  };

  // ── braces ──
  for (const b of s.braces) {
    if (!b.multiline || b.open === 0 || tokens[b.open - 1].kind === 'pp') continue;
    const dim: DimKey | null = b.kind === 'member' || b.kind === 'type' || b.kind === 'namespace' ? 'brace.decl' : b.kind === 'control' ? 'brace.control' : b.kind === 'lambda' ? 'brace.lambda' : b.kind === 'init' ? 'brace.init' : null;
    if (dim) add(dim, tokens[b.open].line > tokens[b.open - 1].endLine ? 'nl' : 'same', b.open);
  }
  for (let i = 1; i < n; i++) {
    const t = tokens[i];
    if (t.kind === 'id' && (t.text === 'else' || t.text === 'catch' || t.text === 'finally') && isP(tokens[i - 1], '}') && s.closeAt.get(i - 1)?.kind === 'control') {
      add('else.line', t.line > tokens[i - 1].endLine ? 'nl' : 'same', i);
    }
  }

  // ── single-statement bodies ──
  for (const c of s.controls) {
    if (!BODY_KW.has(c.name) || c.compound) continue;
    let first = -1;
    let kind: string;
    if (c.block) {
      const one = singleSimpleStatement(z, s, c.block);
      if (!one) continue;
      first = one[0];
      kind = 'braced';
    } else if (c.stmtEnd >= 0) {
      first = c.bodyStart;
      kind = tokens[c.bodyStart].line > tokens[c.head].endLine ? 'nextLine' : 'sameLine';
    } else continue;
    add(isJumpStart(tokens[first]) ? 'single.guard' : 'single.body', kind, first);
  }

  // ── parentheses, keyword spacing, operators, commas ──
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (t.text === '(' && s.match[i] > i + 1) {
      const p = tokens[i - 1];
      const ctrl = !!p && p.kind === 'id' && CONTROL_KW.has(p.text);
      if (ctrl) { const k = sp(i); if (k) add('kw.space', k, i); }
      const dim: DimKey | null = ctrl ? 'paren.control' : isCallParen(tokens, i) ? 'paren.call' : null;
      if (dim) {
        const lead = sp(i + 1);
        const trail = sp(s.match[i]);
        if (lead && trail) add(dim, lead === 'space' ? (trail === 'space' ? 'both' : 'leading') : trail === 'space' ? 'trailing' : 'none', i);
      }
    } else if (OPS.has(t.text) && i > 0 && i < n - 1) {
      const a = sp(i);
      const b = sp(i + 1);
      if (a && b && a === b && tokens[i - 1].kind !== 'pp') add('op.space', a === 'space' ? 'spaced' : 'tight', i);
    } else if (t.text === ',' && i < n - 1) {
      const nx = tokens[i + 1];
      if (nx.kind !== 'punct' || (nx.text !== ',' && nx.text !== '>' && nx.text !== ')' && nx.text !== ']' && nx.text !== '}')) {
        const k = sp(i + 1);
        if (k) add('comma.space', k, i);
      }
    }
  }

  // ── indentation ──
  const lineFirst = new Array<number>(lines.length).fill(-1);
  for (let i = 0; i < n; i++) if (lineFirst[tokens[i].line] < 0) lineFirst[tokens[i].line] = i;
  const lineOff: number[] = [];
  for (let k = 0, off = 0; k < lines.length; k++) { lineOff.push(off); off += lines[k].length + 1; }
  const lead = (L: number): string | null => {
    const m = /^[ \t]*/.exec(lines[L] ?? '');
    const w = m ? m[0] : '';
    const f = lineFirst[L];
    if (f < 0) return null;
    return tokens[f].start - lineOff[L] === w.length ? w : null;
  };
  for (const b of s.braces) {
    if (!b.multiline || b.close === b.open + 1) continue;
    const open = tokens[b.open];
    const first = tokens[b.open + 1];
    if (first.line <= open.endLine || lineFirst[first.line] !== b.open + 1) continue;
    const a = lead(open.line);
    const c = lead(first.line);
    if (a === null || c === null) continue;
    if (a.includes('\t') || c.includes('\t')) {
      if (/^\t*$/.test(a) && /^\t+$/.test(c) && c.length > a.length) add('indent', 'tab', b.open);
    } else if (c.length > a.length) {
      const d = c.length - a.length;
      if (d === 2 || d === 3 || d === 4 || d === 8) add('indent', `s${d}`, b.open);
    }
  }

  // ── statements, members, locals ──
  const { starts, scopeOf } = statementStarts(tokens, s);

  const fieldNames = new Set<string>();
  const declared = new Set<string>(); // params + locals (shadowing guard for `this.` analysis)
  const nameDim = (dim: DimKey, name: string, at: number): void => {
    const c = casingOf(name);
    if (c === 'other') return;
    const allowed = dim === 'name.field' ? ['_camel', 'm_camel', 'camel', 'Pascal'] : dim === 'name.static' ? ['_camel', 's_camel', 'camel', 'Pascal'] : dim === 'name.const' ? ['Pascal', 'UPPER', 'camel', 'kPascal'] : ['camel', '_camel', 'Pascal'];
    if (allowed.includes(c)) add(dim, c, at);
  };
  const params = (open: number): void => {
    if (s.match[open] <= open + 1) return;
    for (const p of splitParams(tokens, s.match, open)) {
      const nm = paramName(p);
      if (!nm || KEYWORDS.has(nm.text) || p.length < 2) continue;
      declared.add(nm.text);
      const at = tokens.indexOf(nm);
      nameDim('name.param', nm.text, at);
    }
  };

  for (const { i: st, scope } of starts) {
    if (scope === 'type') {
      let k = st;
      while (isP(tokens[k], '[') && s.match[k] > 0) k = s.match[k] + 1;
      const mods = new Set<string>();
      while (tokens[k]?.kind === 'id' && MODS.has(tokens[k].text) && !(tokens[k].text === 'new' && isP(tokens[k + 1], '('))) { mods.add(tokens[k].text); k++; }
      const f = tokens[k];
      if (!f) continue;
      if (f.kind === 'id' && TYPE_KW.has(f.text)) {
        if (f.text === 'interface' && tokens[k + 1]?.kind === 'id') add('name.interface', /^I[A-Z]/.test(tokens[k + 1].text) ? 'yes' : 'no', k);
        continue;
      }
      if (f.kind === 'id' && ['delegate', 'event', 'implicit', 'explicit', 'operator', 'namespace'].includes(f.text)) continue;
      if (isP(f, '~')) continue;
      const afterType = skipType(tokens, s.match, k);
      if (afterType < 0) continue;
      let nameIdx = afterType;
      let isCtor = false;
      if (isP(tokens[afterType], '(')) { isCtor = true; nameIdx = k; }
      const name = tokens[nameIdx];
      if (!name || name.kind !== 'id') continue;
      let after = nameIdx + 1;
      if (isP(tokens[after], '<')) { const e = skipAngles(tokens, after); if (e > 0) after = e; }
      const nx = tokens[after];
      if (isP(nx, '(') && s.match[after] > 0) {
        const close = s.match[after];
        const tail = tokens[close + 1];
        const typeText = isCtor ? '' : tokens.slice(k, afterType).map((t) => t.text).join('');
        if (!isCtor) {
          const isTask = /^(?:System\.Threading\.Tasks\.)?(?:Task|ValueTask)(?:<.*>)?$/.test(typeText);
          const paramsText = tokens.slice(after, close).map((t) => t.text).join(' ');
          if ((mods.has('async') || isTask) && name.text !== 'Main' && !/EventArgs/.test(paramsText) && !mods.has('override')) add('name.async', name.text.endsWith('Async') ? 'yes' : 'no', nameIdx);
        }
        if (isP(tail, '{')) add('method.body', 'block', nameIdx);
        else if (isP(tail, '=>')) add('method.body', 'arrow', nameIdx);
        params(after);
        continue;
      }
      if (isP(nx, '=') || isP(nx, ';') || isP(nx, ',')) {
        // field
        const vis = mods.has('public') || mods.has('protected') || (mods.has('internal') && !mods.has('private'));
        fieldNames.add(name.text);
        if (mods.has('const')) nameDim('name.const', name.text, nameIdx);
        else if (!vis) nameDim(mods.has('static') ? 'name.static' : 'name.field', name.text, nameIdx);
        if (isP(nx, '=') && tokens[after + 1]?.text === 'new' && !isCtor) add('new.target', isP(tokens[after + 2], '(') ? 'target' : 'explicit', after + 1);
        continue;
      }
      if (isP(nx, '{') || isP(nx, '=>')) fieldNames.add(name.text); // property: only used for `this.` detection
      continue;
    }
    if (scope === 'namespace' || scope === 'top') {
      let q = st;
      while (isP(tokens[q], '[') && s.match[q] > 0) q = s.match[q] + 1;
      while (tokens[q]?.kind === 'id' && MODS.has(tokens[q].text)) q++;
      if (tokens[q]?.text === 'interface' && tokens[q + 1]?.kind === 'id') add('name.interface', /^I[A-Z]/.test(tokens[q + 1].text) ? 'yes' : 'no', q);
      if (tokens[st]?.text === 'namespace' && tokens[st].kind === 'id') {
        let j = st + 1;
        while (j < n && !isP(tokens[j], ';') && !isP(tokens[j], '{')) j++;
        if (j < n) add('ns.style', isP(tokens[j], ';') ? 'file' : 'block', st);
      }
      continue;
    }
    if (!EXEC_SCOPES.has(scope)) continue;
    // local declaration
    let k = st;
    let isConst = false;
    while (tokens[k]?.kind === 'id' && ['const', 'using', 'ref', 'await', 'static', 'readonly'].includes(tokens[k].text)) { if (tokens[k].text === 'const') isConst = true; k++; }
    const end = stmtEndFrom(tokens, s.match, k);
    if (end < 0 || !tokens[k]) continue;
    if (tokens[k].text === 'var' && tokens[k + 1]?.kind === 'id' && isP(tokens[k + 2], '=')) {
      add('local.var', 'var', k);
      declared.add(tokens[k + 1].text);
      nameDim(isConst ? 'name.const' : 'name.local', tokens[k + 1].text, k + 1);
    } else if (tokens[k].text !== 'var' && startsDeclaration(tokens, k, end)) {
      const after = skipType(tokens, s.match, k);
      if (after < 0 || tokens[after]?.kind !== 'id') continue;
      const nx = tokens[after + 1];
      if (isP(nx, '(')) continue; // local function
      declared.add(tokens[after].text);
      nameDim(isConst ? 'name.const' : 'name.local', tokens[after].text, after);
      if (isP(nx, '=')) {
        const rhsNew = tokens[after + 2]?.text === 'new' && tokens[after + 2].kind === 'id';
        const builtin = tokens[k].kind === 'id' && ['int', 'long', 'short', 'byte', 'bool', 'char', 'double', 'float', 'decimal', 'string', 'object', 'uint', 'ulong', 'sbyte', 'ushort', 'const'].includes(tokens[k].text);
        if (rhsNew) {
          add('local.var', 'explicit', k);
          add('new.target', isP(tokens[after + 3], '(') ? 'target' : 'explicit', after + 2);
        } else if (!builtin) add('local.var', 'explicit', k);
      }
    }
  }

  // ── this. usage ──
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    if (t.kind !== 'id') continue;
    if (!EXEC_SCOPES.has(scopeOf[i])) continue;
    if (t.text === 'this' && isP(tokens[i + 1], '.') && tokens[i + 2]?.kind === 'id') { add('this.use', 'yes', i); continue; }
    if (fieldNames.has(t.text) && !declared.has(t.text) && !isP(tokens[i - 1], '.') && !isP(tokens[i - 1], '::') && tokens[i - 1]?.kind !== 'id' && !isP(tokens[i + 1], '(')) add('this.use', 'no', i);
  }

  // ── strings, null checks ──
  for (let i = 0; i < n; i++) {
    const t = tokens[i];
    if (t.kind === 'str') {
      if (t.text.startsWith('$') || t.text.startsWith('@$')) add('str.build', 'interp', i);
    } else if (t.kind === 'id' && (t.text === 'string' || t.text === 'String') && isP(tokens[i + 1], '.') && tokens[i + 2]?.text === 'Format' && isP(tokens[i + 3], '(')) add('str.build', 'format', i);
    else if (t.kind === 'punct' && t.text === '+') {
      const a = tokens[i - 1];
      const b = tokens[i + 1];
      const plainStr = (x: Tok | undefined): boolean => !!x && x.kind === 'str' && !x.text.startsWith('$') && !x.text.startsWith('@$');
      if (plainStr(a) || plainStr(b)) add('str.build', 'concat', i);
    } else if (t.kind === 'id' && t.text === 'null') {
      const a = tokens[i - 1];
      const b = tokens[i + 1];
      if (isP(a, '==') || isP(a, '!=') || isP(b, '==') || isP(b, '!=')) add('null.check', 'eq', i);
      else if (a?.kind === 'id' && a.text === 'is') add('null.check', 'is', i);
      else if (a?.kind === 'id' && a.text === 'not' && tokens[i - 2]?.text === 'is') add('null.check', 'is', i);
    }
  }

  // ── blank lines between members ──
  for (const b of s.braces) {
    if (b.parent !== 'type' || !b.multiline || (b.kind !== 'member' && b.kind !== 'type')) continue;
    const next = tokens[b.close + 1];
    if (!next || next.kind === 'pp' || isP(next, '}') || next.line === tokens[b.close].endLine) continue;
    const g = gapOf(z, b.close + 1);
    if (hasComment(g) || !plainGap(g)) continue;
    const nl = (g.match(/\n/g) ?? []).length;
    add('blank.members', nl >= 2 ? 'one' : 'none', b.close);
  }
  return obs;
}

// ── XAML (x:Name / Name), XML-aware: comments, CDATA, processing instructions and attribute values are skipped properly ──
export function xamlNames(text: string): string[] {
  const out: string[] = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (text.startsWith('<!--', lt)) { const e = text.indexOf('-->', lt + 4); if (e < 0) break; i = e + 3; continue; }
    if (text.startsWith('<![CDATA[', lt)) { const e = text.indexOf(']]>', lt); if (e < 0) break; i = e + 3; continue; }
    if (text.startsWith('<?', lt)) { const e = text.indexOf('?>', lt); if (e < 0) break; i = e + 2; continue; }
    if (text[lt + 1] === '/' || text[lt + 1] === '!') { const e = text.indexOf('>', lt); if (e < 0) break; i = e + 1; continue; }
    let j = lt + 1;
    while (j < n && !/[\s/>]/.test(text[j])) j++;
    for (;;) {
      while (j < n && /\s/.test(text[j])) j++;
      if (j >= n) break;
      if (text[j] === '>') { j++; break; }
      if (text[j] === '/' && text[j + 1] === '>') { j += 2; break; }
      const ns = j;
      while (j < n && !/[\s=/>]/.test(text[j])) j++;
      const attr = text.slice(ns, j);
      while (j < n && /\s/.test(text[j])) j++;
      if (text[j] !== '=') { if (j === ns) j++; continue; }
      j++;
      while (j < n && /\s/.test(text[j])) j++;
      const q = text[j];
      if (q !== '"' && q !== "'") continue;
      const e = text.indexOf(q, j + 1);
      if (e < 0) { j = n; break; }
      const val = text.slice(j + 1, e);
      j = e + 1;
      if ((attr === 'x:Name' || attr === 'Name') && /^[A-Za-z_]\w*$/.test(val)) out.push(val);
    }
    i = j;
  }
  return out;
}

export function analyzeXaml(text: string, opt: AnalyzeOptions = {}): Obs {
  if (text.length > (opt.maxChars ?? 400_000)) return {};
  const obs: Obs = {};
  const seen = new Set<string>();
  for (const name of xamlNames(text)) {
    if (seen.has(name)) continue;
    seen.add(name);
    const c = casingOf(name);
    if (c === 'Pascal' || c === 'camel' || c === '_camel') {
      const b = (obs['name.xaml'] ??= {});
      b[c] = (b[c] ?? 0) + 1;
    }
  }
  return obs;
}

export const isGeneratedPath = (path: string, head?: string): boolean => {
  const p = path.replace(/\\/g, '/').toLowerCase();
  if (/(^|\/)(bin|obj|node_modules|\.git|\.vs)\//.test(p)) return true;
  if (/\.(g|g\.i|designer|generated)\.cs$/.test(p)) return true;
  if (/(^|\/)(assemblyinfo|assemblyattributes|globalusings\.g)\.cs$/.test(p)) return true;
  if (head && /<auto-generated|<autogenerated|@generated|\[GeneratedCode\(/i.test(head.slice(0, 1200))) return true;
  return false;
};
