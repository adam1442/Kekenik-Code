import { analyzeCs, type AnalyzeOptions } from './analyze';
import { DIM_KEYS, DIMS, FILE_THRESHOLD, GLOBAL_THRESHOLD, PROJECT_THRESHOLD, addObservations, decide, emptyProfile, type DimKey, type StyleProfile, type StyleValues } from './model';

export type StyleSource = 'editorconfig' | 'file' | 'project' | 'global' | 'default';
export interface ResolvedStyle {
  values: StyleValues;
  from: Partial<Record<DimKey, StyleSource>>;
  confidence: Partial<Record<DimKey, number>>;
}
export interface StyleSources {
  /** Explicit rules from `.editorconfig` (see `fromEditorConfig`). */
  editorconfig?: StyleValues | null;
  /** Profile built from the current file only. */
  file?: StyleProfile | null;
  project?: StyleProfile | null;
  global?: StyleProfile | null;
}

/** Used only for display / optional fallback — `applyStyle` never receives defaults unless asked (thin evidence → leave the snippet alone). */
export const DEFAULT_STYLE: StyleValues = {
  'brace.decl': 'nl', 'brace.control': 'nl', 'brace.lambda': 'nl', 'brace.init': 'nl', 'else.line': 'nl', 'single.body': 'braced', 'single.guard': 'braced',
  'paren.control': 'none', 'paren.call': 'none', 'kw.space': 'space', indent: 's4', 'local.var': 'var', 'new.target': 'explicit', 'method.body': 'block', 'null.check': 'is',
  'this.use': 'no', 'ns.style': 'block', 'str.build': 'interp', 'blank.members': 'one', 'op.space': 'spaced', 'comma.space': 'space',
  'name.field': '_camel', 'name.static': '_camel', 'name.const': 'Pascal', 'name.param': 'camel', 'name.local': 'camel', 'name.async': 'yes', 'name.interface': 'yes', 'name.xaml': 'Pascal',
};

/**
 * Priority: .editorconfig (explicit rule) > current file > project > user's global profile > default.
 * A lower source is only consulted when the higher one has no *confident* answer for that dimension.
 */
export function resolveStyle(src: StyleSources, opts: { defaults?: boolean } = {}): ResolvedStyle {
  const out: ResolvedStyle = { values: {}, from: {}, confidence: {} };
  for (const dim of DIM_KEYS) {
    const ec = src.editorconfig?.[dim];
    if (ec) {
      out.values[dim] = ec;
      out.from[dim] = 'editorconfig';
      out.confidence[dim] = 1;
      continue;
    }
    const tiers: [StyleSource, StyleProfile | null | undefined, typeof FILE_THRESHOLD][] = [['file', src.file, FILE_THRESHOLD], ['project', src.project, PROJECT_THRESHOLD], ['global', src.global, GLOBAL_THRESHOLD]];
    let done = false;
    for (const [name, p, th] of tiers) {
      const d = decide(p?.counts[dim], th);
      if (d) { out.values[dim] = d.value; out.from[dim] = name; out.confidence[dim] = d.confidence; done = true; break; }
    }
    if (!done && opts.defaults && DEFAULT_STYLE[dim]) { out.values[dim] = DEFAULT_STYLE[dim]; out.from[dim] = 'default'; out.confidence[dim] = 0; }
  }
  // `csharp_prefer_braces = false` says "no braces" but not where the statement goes: take the observed placement.
  for (const dim of ['single.body', 'single.guard'] as const) {
    if (out.values[dim] === 'braceless') {
      const seen = [src.file, src.project, src.global].map((p) => decide(p?.counts[dim], { minTotal: 3, minConfidence: 0.3 })?.value).find((x) => x === 'nextLine' || x === 'sameLine');
      out.values[dim] = seen ?? 'nextLine';
    }
  }
  return out;
}

/** Profile made of one text (the file being edited). */
export function profileFromText(text: string, opt: AnalyzeOptions = {}): StyleProfile {
  const p = emptyProfile();
  addObservations(p, analyzeCs(text, opt), { cap: 1e9 });
  return p;
}

// ── .editorconfig → explicit style values ───────────────────────────────────────────────────────────────────────────
const bool = (v: string | undefined): boolean | undefined => {
  if (v === undefined) return undefined;
  const x = v.split(':')[0].trim().toLowerCase();
  return x === 'true' ? true : x === 'false' ? false : undefined;
};
const list = (v: string | undefined): string[] => (v ?? '').split(':')[0].split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);

function capStyle(prefix: string, cap: string): string | null {
  if (cap === 'camel_case') return prefix === '_' ? '_camel' : prefix === 'm_' ? 'm_camel' : prefix === 's_' ? 's_camel' : prefix ? null : 'camel';
  if (cap === 'pascal_case') return prefix === 'k' ? 'kPascal' : prefix ? null : 'Pascal';
  if (cap === 'all_upper') return 'UPPER';
  return null;
}

export function fromEditorConfig(raw: Record<string, string> | undefined, props?: { indent_style?: string; indent_size?: number | string; tab_width?: number }): StyleValues {
  const r: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw ?? {})) r[k.toLowerCase()] = String(v).trim();
  const out: StyleValues = {};
  const style = props?.indent_style ?? r.indent_style;
  if (style === 'tab') out.indent = 'tab';
  else if (style === 'space') {
    const size = Number(props?.indent_size ?? r.indent_size);
    if ([2, 3, 4, 8].includes(size)) out.indent = `s${size}`;
  }
  const nl = r.csharp_new_line_before_open_brace?.toLowerCase();
  if (nl) {
    const all = nl === 'all';
    const none = nl === 'none';
    const l = list(nl);
    const has = (...k: string[]): boolean => k.some((x) => l.includes(x));
    out['brace.decl'] = all || (!none && has('types', 'methods', 'properties', 'accessors')) ? 'nl' : 'same';
    out['brace.control'] = all || (!none && has('control_blocks')) ? 'nl' : 'same';
    out['brace.lambda'] = all || (!none && has('lambdas', 'anonymous_methods')) ? 'nl' : 'same';
    out['brace.init'] = all || (!none && has('object_collection_array_initializers', 'anonymous_types')) ? 'nl' : 'same';
  }
  const els = bool(r.csharp_new_line_before_else) ?? bool(r.csharp_new_line_before_catch);
  if (els !== undefined) out['else.line'] = els ? 'nl' : 'same';
  const kw = bool(r.csharp_space_after_keywords_in_control_flow_statements);
  if (kw !== undefined) out['kw.space'] = kw ? 'space' : 'none';
  if (r.csharp_space_between_parentheses !== undefined) {
    const l = list(r.csharp_space_between_parentheses);
    out['paren.control'] = l.includes('control_flow_statements') ? 'both' : 'none';
    out['paren.call'] = l.includes('expressions') ? 'both' : 'none';
  }
  const braces = r.csharp_prefer_braces?.split(':')[0].trim().toLowerCase();
  if (braces === 'true') { out['single.body'] = 'braced'; out['single.guard'] = 'braced'; }
  else if (braces === 'false') { out['single.body'] = 'braceless'; out['single.guard'] = 'braceless'; }
  const apparent = bool(r.csharp_style_var_when_type_is_apparent);
  if (apparent !== undefined) out['local.var'] = apparent ? 'var' : 'explicit';
  const target = bool(r.csharp_style_implicit_object_creation_when_type_is_apparent);
  if (target !== undefined) out['new.target'] = target ? 'target' : 'explicit';
  const ns = r.csharp_style_namespace_declarations?.split(':')[0].trim().toLowerCase();
  if (ns === 'file_scoped') out['ns.style'] = 'file';
  else if (ns === 'block_scoped') out['ns.style'] = 'block';
  const arrow = r.csharp_style_expression_bodied_methods?.split(':')[0].trim().toLowerCase();
  if (arrow === 'true' || arrow === 'when_on_single_line') out['method.body'] = 'arrow';
  else if (arrow === 'false') out['method.body'] = 'block';
  const q = bool(r.dotnet_style_qualification_for_field);
  if (q !== undefined) out['this.use'] = q ? 'yes' : 'no';
  // naming rules
  const rules = new Set<string>();
  for (const k of Object.keys(r)) { const m = /^dotnet_naming_rule\.([^.]+)\./.exec(k); if (m) rules.add(m[1]); }
  for (const name of rules) {
    const sym = r[`dotnet_naming_rule.${name}.symbols`];
    const sty = r[`dotnet_naming_rule.${name}.style`];
    if (!sym || !sty) continue;
    const kinds = list(r[`dotnet_naming_symbols.${sym}.applicable_kinds`]);
    const acc = list(r[`dotnet_naming_symbols.${sym}.applicable_accessibilities`]);
    const mods = list(r[`dotnet_naming_symbols.${sym}.required_modifiers`]);
    const prefix = r[`dotnet_naming_style.${sty}.required_prefix`] ?? '';
    const cap = (r[`dotnet_naming_style.${sty}.capitalization`] ?? '').toLowerCase();
    const suffix = r[`dotnet_naming_style.${sty}.required_suffix`] ?? '';
    const cs = capStyle(prefix, cap);
    const anyAcc = !acc.length || acc.includes('*');
    if (kinds.includes('field') && cs) {
      if (mods.includes('const')) { if (['Pascal', 'UPPER', 'camel', 'kPascal'].includes(cs)) out['name.const'] = cs; }
      else if (anyAcc || acc.includes('private')) {
        if (mods.includes('static')) { if (['_camel', 's_camel', 'camel', 'Pascal'].includes(cs)) out['name.static'] = cs; }
        else if (['_camel', 'm_camel', 'camel', 'Pascal'].includes(cs)) out['name.field'] = cs;
      }
    }
    if (kinds.includes('interface')) out['name.interface'] = prefix === 'I' ? 'yes' : 'no';
    if (kinds.includes('parameter') && cs && ['camel', '_camel', 'Pascal'].includes(cs)) out['name.param'] = cs;
    if ((kinds.includes('method') || kinds.includes('local_function')) && mods.includes('async')) out['name.async'] = suffix === 'Async' ? 'yes' : 'no';
  }
  // drop values that are not valid options (defensive against future edits)
  for (const dim of DIM_KEYS) {
    const v = out[dim];
    if (v !== undefined && !(DIMS[dim] as readonly string[]).includes(v) && v !== 'braceless') delete out[dim];
  }
  return out;
}

/** XAML control-name suggestion following the learned convention (`SaveButton` / `saveButton` / `_saveButton`). */
export function suggestControlName(style: ResolvedStyle | StyleValues, controlType: string, purpose = ''): string {
  const v = 'values' in style ? style.values : style;
  const base = `${purpose || ''}${controlType}`.replace(/[^A-Za-z0-9]/g, '');
  const lc = base.charAt(0).toLowerCase() + base.slice(1);
  const pc = base.charAt(0).toUpperCase() + base.slice(1);
  switch (v['name.xaml']) {
    case 'camel': return lc;
    case '_camel': return `_${lc}`;
    default: return pc;
  }
}
