/**
 * Style model: every learnable habit is a *dimension* with a small set of options. A profile only stores decayed
 * counters per dimension / option (never any code text).
 */
export const DIMS = {
  'brace.decl': ['nl', 'same'],
  'brace.control': ['nl', 'same'],
  'brace.lambda': ['nl', 'same'],
  'brace.init': ['nl', 'same'],
  'else.line': ['nl', 'same'],
  'single.body': ['braced', 'nextLine', 'sameLine'],
  'single.guard': ['braced', 'nextLine', 'sameLine'],
  'paren.control': ['none', 'both', 'trailing', 'leading'],
  'paren.call': ['none', 'both', 'trailing', 'leading'],
  'kw.space': ['space', 'none'],
  'indent': ['s2', 's3', 's4', 's8', 'tab'],
  'local.var': ['var', 'explicit'],
  'new.target': ['target', 'explicit'],
  'method.body': ['block', 'arrow'],
  'null.check': ['is', 'eq'],
  'this.use': ['yes', 'no'],
  'ns.style': ['file', 'block'],
  'str.build': ['interp', 'format', 'concat'],
  'blank.members': ['none', 'one'],
  'op.space': ['spaced', 'tight'],
  'comma.space': ['space', 'none'],
  'name.field': ['_camel', 'm_camel', 'camel', 'Pascal'],
  'name.static': ['_camel', 's_camel', 'camel', 'Pascal'],
  'name.const': ['Pascal', 'UPPER', 'camel', 'kPascal'],
  'name.param': ['camel', '_camel', 'Pascal'],
  'name.local': ['camel', '_camel', 'Pascal'],
  'name.async': ['yes', 'no'],
  'name.interface': ['yes', 'no'],
  'name.xaml': ['Pascal', 'camel', '_camel'],
} as const satisfies Record<string, readonly string[]>;

export type DimKey = keyof typeof DIMS;
export const DIM_KEYS = Object.keys(DIMS) as DimKey[];
export type Counts = Record<string, number>;
export type Obs = Partial<Record<DimKey, Counts>>;
export type StyleValues = Partial<Record<DimKey, string>>;

export interface StyleProfile {
  v: 1;
  counts: Obs;
  /** Number of ingested files / batches (informational). */
  ingests: number;
}

export const DIM_TITLES: Record<DimKey, string> = {
  'brace.decl': 'Opening brace of types / members', 'brace.control': 'Opening brace of if / for / while', 'brace.lambda': 'Opening brace of lambdas', 'brace.init': 'Opening brace of initializers',
  'else.line': 'else / catch / finally position', 'single.body': 'Single-statement body', 'single.guard': 'Guard clause (return / throw / continue)',
  'paren.control': 'Spaces inside control parentheses', 'paren.call': 'Spaces inside call parentheses', 'kw.space': 'Space after control keyword', 'indent': 'Indentation',
  'local.var': 'var vs explicit type', 'new.target': 'new() vs new Type()', 'method.body': 'Method body form', 'null.check': 'is null vs == null', 'this.use': 'Qualify members with this.',
  'ns.style': 'Namespace form', 'str.build': 'String building', 'blank.members': 'Blank line between members', 'op.space': 'Spaces around operators', 'comma.space': 'Space after comma',
  'name.field': 'Private field names', 'name.static': 'Private static field names', 'name.const': 'Constant names', 'name.param': 'Parameter names', 'name.local': 'Local names',
  'name.async': 'Async suffix', 'name.interface': 'I prefix for interfaces', 'name.xaml': 'XAML control names',
};

export const OPTION_TITLES: Record<string, string> = {
  nl: 'new line', same: 'same line', braced: 'with braces', nextLine: 'no braces, next line', sameLine: 'no braces, same line', none: 'none', both: '( a )', trailing: '(a )', leading: '( a)',
  space: 'space', s2: '2 spaces', s3: '3 spaces', s4: '4 spaces', s8: '8 spaces', tab: 'tabs', var: 'var', explicit: 'explicit', target: 'new()', block: 'block', arrow: '=>', is: 'is null', eq: '== null',
  yes: 'yes', no: 'no', file: 'file-scoped', interp: '$"…"', format: 'string.Format', concat: '+', one: 'one blank line', spaced: 'a + b', tight: 'a+b',
};

export const emptyProfile = (): StyleProfile => ({ v: 1, counts: {}, ingests: 0 });

export const SUGGESTED_WEIGHT = 0.2;
export interface AddOptions { weight?: number; decay?: number; cap?: number }

/** Merges one batch of observations. Each touched dimension is decayed first (recent behavior slowly outweighs old) and the batch is capped. */
export function addObservations(p: StyleProfile, obs: Obs, o: AddOptions = {}): void {
  const weight = o.weight ?? 1;
  const decay = o.decay ?? 0.96;
  const cap = o.cap ?? 10;
  let any = false;
  for (const dim of DIM_KEYS) {
    const b = obs[dim];
    if (!b) continue;
    let total = 0;
    for (const v of Object.values(b)) total += v;
    if (total <= 0) continue;
    const scale = total > cap ? cap / total : 1;
    const cur = (p.counts[dim] ??= {});
    for (const k of Object.keys(cur)) cur[k] *= decay;
    for (const [k, v] of Object.entries(b)) cur[k] = (cur[k] ?? 0) + v * scale * weight;
    any = true;
  }
  if (any) p.ingests++;
}

export interface Decision { value: string; confidence: number; total: number; share: number }
export interface Threshold { minTotal: number; minConfidence: number }
export const FILE_THRESHOLD: Threshold = { minTotal: 4, minConfidence: 0.45 };
export const PROJECT_THRESHOLD: Threshold = { minTotal: 8, minConfidence: 0.5 };
export const GLOBAL_THRESHOLD: Threshold = { minTotal: 12, minConfidence: 0.5 };

/** Winner of one dimension, or null when evidence is too thin / too contested. confidence = share × total/(total+4). */
export function decide(counts: Counts | undefined, th: Threshold): Decision | null {
  if (!counts) return null;
  let total = 0;
  let best = '';
  let bestN = 0;
  for (const [k, v] of Object.entries(counts)) {
    if (!(v > 0)) continue;
    total += v;
    if (v > bestN || (v === bestN && k < best)) { best = k; bestN = v; }
  }
  if (total < th.minTotal) return null;
  const share = bestN / total;
  const confidence = share * (total / (total + 4));
  if (confidence < th.minConfidence || share < 0.6) return null;
  return { value: best, confidence, total, share };
}

/** Defensive loader for persisted / imported data: unknown dimensions or options and non-finite numbers are dropped. */
export function sanitizeProfile(x: unknown): StyleProfile | null {
  if (!x || typeof x !== 'object') return null;
  const src = x as { counts?: unknown; ingests?: unknown };
  if (!src.counts || typeof src.counts !== 'object') return null;
  const out = emptyProfile();
  for (const dim of DIM_KEYS) {
    const raw = (src.counts as Record<string, unknown>)[dim];
    if (!raw || typeof raw !== 'object') continue;
    const allowed = DIMS[dim] as readonly string[];
    const c: Counts = {};
    for (const opt of allowed) {
      const v = (raw as Record<string, unknown>)[opt];
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) c[opt] = Math.min(v, 1e6);
    }
    if (Object.keys(c).length) out.counts[dim] = c;
  }
  out.ingests = typeof src.ingests === 'number' && Number.isFinite(src.ingests) && src.ingests >= 0 ? Math.floor(src.ingests) : 0;
  return out;
}

export function hasEvidence(p: StyleProfile | null | undefined): boolean {
  return !!p && Object.keys(p.counts).length > 0;
}

// ── naming helpers ────────────────────────────────────────────────────────────────────────────────────────────────────
export type Casing = '_camel' | 'm_camel' | 's_camel' | 'camel' | 'Pascal' | 'UPPER' | 'kPascal' | 'other';

export function casingOf(name: string): Casing {
  const n = name.replace(/^@/, '');
  if (/^m_[a-z]/.test(n)) return 'm_camel';
  if (/^s_[a-z]/.test(n)) return 's_camel';
  if (/^_[a-z]/.test(n)) return '_camel';
  if (n.length > 1 && /^[A-Z][A-Z0-9_]*$/.test(n) && /[A-Z]/.test(n) && (n.includes('_') || n.length > 1) && !/^[A-Z][a-z]/.test(n)) return 'UPPER';
  if (/^k[A-Z]/.test(n)) return 'kPascal';
  if (/^[A-Z]/.test(n)) return 'Pascal';
  if (/^[a-z]/.test(n)) return 'camel';
  return 'other';
}

function words(name: string): string[] {
  let n = name.replace(/^@/, '').replace(/^(?:m_|s_|_)+/, '');
  if (/^k[A-Z]/.test(n)) n = n.slice(1);
  if (/^[A-Z0-9_]+$/.test(n)) return n.split('_').filter(Boolean).map((w) => w.toLowerCase());
  return n.split('_').filter(Boolean).flatMap((w) => w.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z0-9]+|[A-Z]+/g) ?? [w]).map((w) => w.toLowerCase());
}
const cap1 = (w: string): string => w.charAt(0).toUpperCase() + w.slice(1);

/** Re-cases a name; the result re-classifies as `to` and converting again is a no-op. */
export function convertName(name: string, to: string): string {
  const w = words(name);
  if (!w.length) return name;
  const pascal = w.map(cap1).join('');
  const camel = w[0] + w.slice(1).map(cap1).join('');
  switch (to) {
    case '_camel': return `_${camel}`;
    case 'm_camel': return `m_${camel}`;
    case 's_camel': return `s_${camel}`;
    case 'camel': return camel;
    case 'Pascal': return pascal;
    case 'UPPER': return w.join('_').toUpperCase();
    case 'kPascal': return `k${pascal}`;
    default: return name;
  }
}
