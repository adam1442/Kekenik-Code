import { formatWpfColor, parseWpfColor } from '@/features/xaml/x3/colors/model';
import { nameForRgba, namedColor } from '@/features/xaml/x3/colors/named';
import { formatRgbaHex, hex2, parseRgbaHex, type Hit, type Lookup, type Rgba } from './hit';

/** Blanks comments, strings and char literals (same length), so calls are only matched in real code. */
function mask(text: string): { code: string; strings: { start: number; end: number; value: string }[] } {
  const strings: { start: number; end: number; value: string }[] = [];
  const re = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|("{3,})[\s\S]*?(?:\1|$)|(?:\$@|@\$|@)"(?:""|[^"])*"?|\$?"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])+'/g;
  const code = text.replace(re, (tok: string, _raw: string, at: number) => {
    const plain = /^"(?!"")([^"\\]*)"$/.exec(tok);
    if (plain) strings.push({ start: at + 1, end: at + tok.length - 1, value: plain[1] });
    const blank = tok.replace(/[^\n]/g, ' ');
    // keep the quotes so argument lists still see "a string here"
    return tok.startsWith('"') ? `"${blank.slice(2)}"` : blank;
  });
  return { code, strings };
}

interface Arg { start: number; end: number; text: string; name: string }

/** Arguments of the call whose `(` is at `open`. */
function argsAt(code: string, src: string, open: number): { args: Arg[]; end: number } | null {
  const args: Arg[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open; i < code.length && i < open + 400; i++) {
    const ch = code[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') depth--;
    if (depth === 0 || (depth === 1 && ch === ',')) {
      const raw = src.slice(from, i);
      const m = /^(\s*(?:([a-zA-Z]+)\s*:\s*)?)([\s\S]*?)\s*$/.exec(raw)!;
      if (m[3]) args.push({ start: from + m[1].length, end: from + m[1].length + m[3].length, text: m[3], name: (m[2] ?? '').toLowerCase() });
      if (depth === 0) return { args, end: i + 1 };
      from = i + 1;
    }
  }
  return null;
}

const INT = /^(?:\(byte\)\s*)?(0x[0-9a-f_]+|\d[\d_]*)$/i;
const FLOAT = /^(?:\(float\)\s*)?(\d*\.?\d+)([fdm]?)$/i;
const intOf = (s: string): number | null => {
  const m = INT.exec(s);
  if (!m) return null;
  const n = Number(m[1].replace(/_/g, ''));
  return n >= 0 && n <= 255 ? n : null;
};
const unitOf = (s: string): number | null => {
  const m = FLOAT.exec(s);
  return m && Number(m[1]) <= 1 ? Math.round(Number(m[1]) * 255) : null;
};
const isFloat = (s: string): boolean => /\.|\d[fdm]$/i.test(s) && !/^0x/i.test(s);
const fmtInt = (n: number, old: string): string => (/0x/i.test(old) ? `0x${hex2(n)}` : String(n));
const fmtUnit = (n: number, old: string): string => `${+(n / 255).toFixed(3)}${/[fdm]$/i.exec(old)?.[0] ?? (/\./.test((n / 255).toFixed(3)) && n % 255 ? 'f' : '')}`;
const argb = (c: Rgba): string => `0x${hex2(c.a)}${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}`;
const toLinear = (v: number): number => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const fromLinear = (v: number): number => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055));

/** Rewrites only the numbers, keeping spacing, named arguments, casts' position and hex style. */
function splice(src: string, start: number, end: number, parts: { a: Arg; text: string }[]): string {
  let out = src.slice(start, end);
  for (const p of [...parts].sort((x, y) => y.a.start - x.a.start)) out = out.slice(0, p.a.start - start) + p.text + out.slice(p.a.end - start);
  return out;
}

type Channel = 'a' | 'r' | 'g' | 'b';
const KEYS: Record<string, Channel> = { a: 'a', alpha: 'a', r: 'r', red: 'r', g: 'g', green: 'g', b: 'b', blue: 'b' };

/** Numeric channels in `order` (named arguments win over position). */
function channels(args: Arg[], order: string, read: (s: string) => number | null): { rgba: Rgba; map: [Channel, Arg][] } | null {
  const rgba: Rgba = { r: 0, g: 0, b: 0, a: 255 };
  const map: [Channel, Arg][] = [];
  for (let i = 0; i < args.length; i++) {
    const key = KEYS[args[i].name] ?? (order[i] as Channel);
    const v = read(args[i].text);
    if (!key || v === null) return null;
    rgba[key] = v;
    map.push([key, args[i]]);
  }
  return { rgba, map };
}

export function findCsColors(text: string, lookup: Lookup = () => null): Hit[] {
  const { code, strings } = mask(text);
  const hits: Hit[] = [];
  const uses = (ns: string): boolean => new RegExp(`\\busing\\s+(?:static\\s+|\\w+\\s*=\\s*)?${ns.replace(/\./g, '\\.')}\\b`).test(code);
  const unity = uses('UnityEngine');
  const maui = uses('Microsoft.Maui') || uses('Microsoft.Maui.Graphics');
  const xna = uses('Microsoft.Xna.Framework');
  // A type of the user's own with this name shadows the framework one.
  const own = new Set([...code.matchAll(/\b(?:class|struct|enum|record)\s+(Colors?|Brushes)\b/g)].map((m) => m[1]));
  const taken = new Set<number>();
  const add = (h: Hit): void => {
    if (!hits.some((x) => h.start >= x.start && h.end <= x.end)) hits.push(h);
  };

  // ── calls and constructors ────────────────────────────────────────────────
  const call = /(?<![\w.])((?:global::)?(?:[A-Za-z_]\w*\.)*)(Color(?:Helper|Translator|Utility|Converter)?|SKColor|Brush)\.(FromArgb|FromRgba|FromRgb|FromUInt32|FromUint|FromScRgb|FromHex|FromHtml|Parse|TryParse|ConvertFromString|TryParseHtmlString)\s*\(|(?<![\w.])new\s+((?:global::)?(?:[A-Za-z_]\w*\.)*)(Color32|Color|SKColor)\s*\(|(?<![\w.])(Color|Color32|SKColor)\s+\w+\s*=\s*new\s*\(/g;
  for (const m of code.matchAll(call)) {
    const qualifier = m[1] ?? m[4] ?? '';
    // `theme.Color.FromArgb` is somebody's member, not a framework type
    if (/^[a-z_]/.test(qualifier.replace('global::', ''))) continue;
    const type = m[2] ?? m[5] ?? m[6];
    if (own.has(type)) continue;
    const method = m[3];
    const open = m.index + m[0].length - 1;
    const parsed = argsAt(code, text, open);
    if (!parsed) continue;
    const { args, end } = parsed;
    const start = m[6] ? text.lastIndexOf('new', open) : m.index;
    const head = text.slice(start, open); // e.g. `Color.FromRgb`
    const emit = (rgba: Rgba, write: (c: Rgba) => string): void => add({ start, end, rgba, write });
    const numbers = (order: string, float: boolean, grow?: (c: Rgba) => string): void => {
      const got = channels(args, order, float ? unitOf : intOf);
      if (!got) return;
      const fmt = float ? fmtUnit : fmtInt;
      emit(got.rgba, (c) => {
        if (c.a !== 255 && !got.map.some(([k]) => k === 'a') && grow) return grow(c);
        return splice(text, start, end, got.map.map(([k, a]) => ({ a, text: fmt(c[k], a.text) })));
      });
    };
    const floats = args.some((a) => isFloat(a.text));

    // string argument: the string hit is produced here so the channel order matches the API
    const lit = args.map((a) => strings.find((s) => s.start === a.start + 1)).find(Boolean);
    if (lit) {
      const rgbaOrder = method === 'FromRgba' || method === 'TryParseHtmlString';
      const html = method === 'FromHtml';
      const p = rgbaOrder ? null : parseWpfColor(lit.value);
      const rgba = rgbaOrder ? parseRgbaHex(lit.value) : html && lit.value.length > 7 ? null : (p?.rgba ?? null);
      taken.add(lit.start);
      if (rgba) add({ start: lit.start, end: lit.end, rgba, write: (c) => (rgbaOrder ? formatRgbaHex(c) : html ? formatRgbaHex({ ...c, a: 255 }) : formatWpfColor(c, p)) });
      continue;
    }

    if (args.length === 1 && /^(?:unchecked\s*\(\s*\(int\)\s*)?0x[0-9a-f_]{6,9}u?\)?$/i.test(args[0].text) && (method !== 'FromRgb')) {
      const a = args[0];
      const digits = /0x([0-9a-f_]+)/i.exec(a.text)![1].replace(/_/g, '');
      const n = parseInt(digits, 16);
      const rgba = { a: (n >>> 24) & 255, r: (n >>> 16) & 255, g: (n >>> 8) & 255, b: n & 255 };
      emit(rgba, (c) => splice(text, start, end, [{ a, text: a.text.replace(/0x[0-9a-f_]+/i, argb(c)) }]));
    } else if (method === 'FromArgb' && args.length === 2) {
      const alpha = intOf(args[0].text);
      const base = /(?:^|\.)Colors?\.([A-Z]\w+)$/.exec(args[1].text);
      const n = base && namedColor(base[1]);
      if (alpha !== null && n) emit({ r: n.r, g: n.g, b: n.b, a: alpha }, (c) => `${head}(${c.a}, ${c.r}, ${c.g}, ${c.b})`);
    } else if (method === 'FromArgb' && (args.length === 3 || args.length === 4)) {
      numbers(args.length === 4 ? 'argb' : 'rgb', false, (c) => `${head}(${c.a}, ${c.r}, ${c.g}, ${c.b})`);
    } else if (method === 'FromRgb' && args.length === 3) {
      numbers('rgb', floats, (c) =>
        maui ? `${head}a(${c.r}, ${c.g}, ${c.b}, ${c.a})` : `${head.replace(/FromRgb$/, 'FromArgb')}(${c.a}, ${c.r}, ${c.g}, ${c.b})`);
    } else if (method === 'FromRgba' && args.length === 4) {
      numbers('rgba', floats);
    } else if (method === 'FromScRgb' && args.length === 4) {
      const v = args.map((a) => FLOAT.exec(a.text)?.[1]);
      if (v.some((x) => x === undefined || Number(x) > 1)) continue;
      const [a, r, g, b] = v.map(Number);
      emit({ a: Math.round(a * 255), r: fromLinear(r), g: fromLinear(g), b: fromLinear(b) }, (c) =>
        `${head}(${[c.a / 255, toLinear(c.r / 255), toLinear(c.g / 255), toLinear(c.b / 255)].map((x) => `${+x.toFixed(4)}f`).join(', ')})`);
    } else if (!method && (args.length === 3 || args.length === 4)) {
      const bytes = type === 'SKColor' || type === 'Color32';
      if (!bytes && !(maui || unity || xna)) continue; // WPF and System.Drawing have no such constructor
      const float = !bytes && (unity || floats);
      // MAUI `new Color(int,int,int)` takes bytes; Unity's takes floats only
      const ctor = m[6] ? 'new(' : `${head}(`;
      numbers('rgba', float, (c) => `${ctor}${[c.r, c.g, c.b, c.a].map((x) => (float ? `${+(x / 255).toFixed(3)}f` : String(x))).join(', ')})`);
    }
  }

  // ── named colors ──────────────────────────────────────────────────────────
  const UNITY: Record<string, string> = { red: '#FF0000', green: '#00FF00', blue: '#0000FF', white: '#FFFFFF', black: '#000000', yellow: '#FFEB04', cyan: '#00FFFF', magenta: '#FF00FF', gray: '#808080', grey: '#808080', clear: '#00000000' };
  for (const m of code.matchAll(/(?<![\w.])((?:global::)?(?:[A-Z]\w*\.)*)(Colors|Brushes|SKColors|Color)\.([A-Za-z]+)\b(?!\s*[(.])/g)) {
    const [whole, q, type, member] = m;
    if (own.has(type)) continue;
    const start = m.index;
    const end = start + whole.length;
    if (type === 'Color' && /^[a-z]/.test(member)) {
      const rgba = unity && UNITY[member] ? parseRgbaHex(UNITY[member]) : null;
      if (rgba) add({ start, end, rgba, write: (c) => `new ${q}Color(${[c.r, c.g, c.b, c.a].map((x) => `${+(x / 255).toFixed(3)}f`).join(', ')})` });
      continue;
    }
    const n = namedColor(member);
    if (!n) continue;
    add({
      start, end, rgba: { r: n.r, g: n.g, b: n.b, a: n.a },
      write: (c) => {
        const name = nameForRgba(c);
        if (name) return `${q}${type}.${name}`;
        const channelsText = `${c.a}, ${c.r}, ${c.g}, ${c.b}`;
        if (type === 'SKColors') return `new ${q}SKColor(${c.r}, ${c.g}, ${c.b}${c.a === 255 ? '' : `, ${c.a}`})`;
        const color = maui && type !== 'Color' ? `${q}Color.FromRgba(${c.r}, ${c.g}, ${c.b}, ${c.a})` : `${q}Color.FromArgb(${channelsText})`;
        return type === 'Brushes' ? `new ${q}SolidColorBrush(${color})` : color;
      },
    });
  }

  // ── resource lookups by key, and bare hex strings ─────────────────────────
  for (const s of strings) {
    const before = code.slice(text.lastIndexOf('\n', s.start) + 1, s.start - 1);
    if (/(?:\b(?:Try)?FindResource\s*\(|\bResources\s*\[|\bSetResourceReference\s*\([^,()]+,)\s*$/.test(before)) {
      const rgba = lookup(s.value);
      if (rgba) add({ start: s.start, end: s.end, rgba, note: `resource "${s.value}" (edit it in XAML)` });
      continue;
    }
    if (taken.has(s.start) || !s.value.startsWith('#')) continue;
    // #RRGGBB / #AARRGGBB is a color wherever it stands; the short forms need a hint on the line (`"#123"` may be an issue number)
    if (s.value.length < 7 && !/colou?r|brush|fill|stroke|background|foreground/i.test(before)) continue;
    const p = unity ? null : parseWpfColor(s.value);
    const rgba = unity ? parseRgbaHex(s.value) : p?.rgba;
    if (rgba) add({ start: s.start, end: s.end, rgba, write: (c) => (unity ? formatRgbaHex(c) : formatWpfColor(c, p)) });
  }
  return hits.sort((a, b) => a.start - b.start);
}
