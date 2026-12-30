import { tokenize } from '../csTokens';
import { analyzeText, parseHeader, typeHeaderInfo } from '../ghost/context';
import type { Param } from '../ghost/types';
import { headerStart, type Brace } from '../style/structure';
import { forEachMarkup } from '@/features/xaml/project/core/markupWalk';
import { classRootOf } from '@/features/xaml/project/core/xclass';
import { parseXaml } from '@/features/xaml/parser/parse';
import { xAttr } from '@/features/xaml/project/xutil';

/**
 * What the XAML-project `CsIndex` does not keep: method bodies (short ones, for "similar method" suggestions), guard-clause
 * habits and a token stream for the n-gram table. Declarations (types, members, bases, usings, DataContext hints) come from
 * `CsIndex` itself — this file does not parse declarations. It reuses Agent 1's tokenizer / brace structure.
 */
export interface MethodBody { type: string; name: string; returnType: string; params: Param[]; mods: string[]; body: string }
export interface GuardStats { throwIfNull: number; ifThrow: number; coalesce: number; strWhite: number; strEmpty: number; guarded: number; candidates: number }
export const emptyGuard = (): GuardStats => ({ throwIfNull: 0, ifThrow: 0, coalesce: 0, strWhite: 0, strEmpty: 0, guarded: 0, candidates: 0 });
export interface Extras { bodies: MethodBody[]; guard: GuardStats; /** Encoded tokens (see `encodeTokens`). */ tokens: string[] }

export const MAX_BODY_CHARS = 1200;
export const MAX_BODY_LINES = 25;
const MAX_BODIES_PER_FILE = 80;
export const MAX_NGRAM_TOKENS = 6000;
export const NGRAM_ORDER = 3;
export const NL = '\n';

const GUARD_PATTERNS: [keyof GuardStats, RegExp][] = [
  ['throwIfNull', /\bArgument(?:Null)?Exception\.ThrowIf(?:Null|NullOrEmpty|NullOrWhiteSpace)\(/],
  ['ifThrow', /\bif\s*\(\s*!?\w+\s*(?:is\s+null|==\s*null)\s*\)\s*\{?\s*throw\s+new\s+ArgumentNullException/],
  ['coalesce', /\?\?\s*throw\s+new\s+ArgumentNullException/],
  ['strWhite', /\bstring\.IsNullOrWhiteSpace\(\s*\w+\s*\)\s*\)\s*\{?\s*throw\s+new\s+ArgumentException/],
  ['strEmpty', /\bstring\.IsNullOrEmpty\(\s*\w+\s*\)\s*\)\s*\{?\s*throw\s+new\s+ArgumentException/],
];
const VALUE = /^(?:int|long|short|byte|sbyte|uint|ulong|ushort|float|double|decimal|bool|char|DateTime|TimeSpan|Guid|CancellationToken)$/;
const isRefParam = (p: Param): boolean => !p.mod && !p.type.endsWith('?') && !VALUE.test(p.type) && /^[A-Za-z_][\w.<>,\s\[\]]*$/.test(p.type) && p.defaultValue === undefined;

/** Encodes tokens for the n-gram: strings/chars/numbers/preprocessor are placeholders, a leading space marks "whitespace before", `\n` is a break. */
export function encodeTokens(text: string, limit = MAX_NGRAM_TOKENS): string[] {
  const z = tokenize(text);
  if (!z.ok) return [];
  const out: string[] = [];
  let prevEnd = 0;
  for (const t of z.tokens) {
    if (out.length >= limit) break;
    const gap = text.slice(prevEnd, t.start);
    prevEnd = t.end;
    if (gap.includes('\n') || gap.includes('//') || gap.includes('/*')) out.push(NL);
    const sp = gap.length > 0 && !gap.includes('\n') && !gap.includes('//') && !gap.includes('/*') ? ' ' : '';
    const body = t.kind === 'str' ? '"s"' : t.kind === 'chr' ? "'c'" : t.kind === 'num' ? '0' : t.kind === 'pp' ? '#' : t.text;
    out.push(sp + body);
  }
  return out;
}

export function extractExtras(text: string, opts: { tokens?: boolean } = {}): Extras {
  const bodies: MethodBody[] = [];
  const guard = emptyGuard();
  const { z, s } = analyzeText(text); // shared with the context builder: the same text is tokenised once per request
  if (!z.ok || !s.ok) return { bodies, guard, tokens: [] };
  const toks = z.tokens;
  const stack: Brace[] = [];
  const typeName = new Map<Brace, string>();
  for (const b of s.braces) {
    while (stack.length && stack[stack.length - 1].close < b.open) stack.pop();
    const parent = stack[stack.length - 1];
    if (b.kind === 'type') {
      const info = typeHeaderInfo(text, z, s, b);
      if (info) typeName.set(b, info.name);
    } else if (b.kind === 'member' && parent && parent.kind === 'type') {
      const hs = headerStart(toks, s.match, b.open);
      const h = parseHeader(text, toks.slice(hs, b.open), typeName.get(parent));
      if (h && (h.kind === 'method' || h.kind === 'ctor')) {
        const body = text.slice(toks[b.open].end, toks[b.close].start);
        let g = false;
        for (const [k, re] of GUARD_PATTERNS) if (re.test(body)) { guard[k]++; g = true; }
        if (g) guard.guarded++;
        if (h.mods.includes('public') && h.params.some(isRefParam)) guard.candidates++;
        if (h.kind === 'method' && body.length <= MAX_BODY_CHARS && body.trim() && body.split('\n').length <= MAX_BODY_LINES && bodies.length < MAX_BODIES_PER_FILE) {
          bodies.push({ type: typeName.get(parent) ?? '', name: h.name, returnType: h.returnType, params: h.params, mods: h.mods, body });
        }
      }
    }
    stack.push(b);
  }
  return { bodies, guard, tokens: opts.tokens === false ? [] : encodeTokens(text) };
}

// ── XAML (view ↔ view-model) ────────────────────────────────────────────────────────────────────────────────────────
export interface BindingRef { path: string; prop: string; element: string; command: boolean }
export interface XamlInfo { path: string; cls?: string; vmType?: string; bindings: BindingRef[] }

const simple = (t: string): string => t.replace(/<.*$/, '').replace(/^.*[.:]/, '').trim();

/** Uses the XAML feature's parser, markup parser and `x:Class` helper. Bindings with `ElementName` / `RelativeSource` / `Source` are not DataContext bindings and are skipped. */
export function extractXaml(path: string, text: string): XamlInfo {
  const info: XamlInfo = { path, bindings: [] };
  if (text.length > 400_000) return info;
  let doc;
  try { doc = parseXaml(text); } catch { return info; }
  info.cls = classRootOf(doc)?.cls ?? (doc.root ? xAttr(doc.root, 'Class')?.value.trim() : undefined);
  for (const el of doc.elements) {
    if (el.isPropertyElement && el.propName === 'DataContext' && el.children[0]) info.vmType ??= simple(el.children[0].name.local);
    for (const a of el.attributes) {
      if (a.name.local === 'DataContext' && a.name.prefix === 'd') {
        const m = /(?:Type\s*=\s*)?([\w:.]+)\s*[,}]/.exec(a.raw.replace(/^\{\s*(?:d:)?DesignInstance\s+/, ''));
        if (m && a.raw.includes('DesignInstance')) info.vmType ??= simple(m[1]);
      }
    }
  }
  forEachMarkup(doc, ({ el, attr, ext }) => {
    if (simple(ext.name) !== 'Binding' || ext.name.includes(':') && !ext.name.endsWith(':Binding')) return;
    if (ext.named.some((p) => ['ElementName', 'RelativeSource', 'Source'].includes(p.name))) return;
    const pathParam = ext.named.find((p) => p.name === 'Path')?.value?.text ?? ext.positional[0]?.text ?? '';
    const first = /^[A-Za-z_]\w*/.exec(pathParam.trim())?.[0];
    if (!first || pathParam.trim() !== pathParam.trim().replace(/[^\w.]/g, '')) return;
    if (el.isPropertyElement) return;
    info.bindings.push({ path: first, prop: attr.name.local, element: el.name.local, command: /Command$/.test(attr.name.local) || first.endsWith('Command') });
  });
  return info;
}
