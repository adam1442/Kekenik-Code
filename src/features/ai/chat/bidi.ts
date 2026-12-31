/**
 * Direction of mixed Persian / English text. `dir="auto"` only looks at the first strong character, so a Persian sentence
 * that starts with an English word ("React یک کتابخانه است") would be laid out left-to-right.
 * Rule per block: technical tokens (code spans, URLs, paths, identifiers) do not count; then the block is RTL when it
 * starts with an RTL word, or when at least 35 % of its words are RTL.
 */
export type Dir = 'rtl' | 'ltr';

const RTL_CHAR = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

/**
 * Technical runs that must stay left-to-right and isolated: URLs, Windows / Unix / relative paths, file names, dotted and
 * snake / camel / Pascal-case identifiers, generic types and calls.
 */
const TECHNICAL = new RegExp(
  [
    String.raw`https?:\/\/[^\s<>"'«»؟،؛]+`,
    String.raw`(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w.@-]+[\\/])+[\w.@-]*(?::\d+(?::\d+)?)?`,
    String.raw`(?:[A-Za-z_]\w*\.)+[A-Za-z_]\w*(?:\([^()\u0600-\u06FF]{0,60}\))?`,
    String.raw`\.[A-Za-z][A-Za-z0-9]{1,8}(?![\w])`,
    String.raw`[A-Za-z_]\w*(?:<[\w, .?<>\[\]]{1,60}>)?\([^()\u0600-\u06FF]{0,60}\)`,
    String.raw`[A-Za-z_]\w*<[\w, .?\[\]]{1,60}>`,
    String.raw`[A-Za-z0-9]*_\w+`,
    String.raw`[a-z]+[A-Z]\w*`,
    String.raw`[A-Z][a-z0-9]+[A-Z]\w*`,
    String.raw`[A-Za-z]+(?:#|\+\+)`,
  ].join('|'),
  'g',
);

export interface Run {
  text: string;
  technical: boolean;
}

export function splitTechnical(text: string): Run[] {
  const out: Run[] = [];
  let last = 0;
  TECHNICAL.lastIndex = 0;
  for (let m = TECHNICAL.exec(text); m; m = TECHNICAL.exec(text)) {
    // A sentence full stop or comma after a path is not part of it.
    const found = m[0].replace(/[.,:;]+$/, '');
    if (!found) continue;
    if (m.index > last) out.push({ text: text.slice(last, m.index), technical: false });
    out.push({ text: found, technical: true });
    last = m.index + found.length;
    TECHNICAL.lastIndex = last;
  }
  if (last < text.length) out.push({ text: text.slice(last), technical: false });
  return out;
}

export function directionOf(text: string): Dir {
  if (!RTL_CHAR.test(text)) return 'ltr';
  const prose = splitTechnical(text.replace(/`[^`]*`/g, ' ')).map((r) => (r.technical ? ' ' : r.text)).join('');
  const words = prose.match(/\p{L}[\p{L}\p{M}\u200c]*/gu) ?? [];
  if (!words.length) return 'rtl'; // only technical Latin tokens besides the RTL characters
  const rtl = words.filter((w) => RTL_CHAR.test(w)).length;
  // The first word as written (technical or not): an RTL opening is decisive.
  const first = /\p{L}/u.exec(text)?.[0];
  if (first && RTL_CHAR.test(first)) return 'rtl';
  return rtl / words.length >= 0.35 ? 'rtl' : 'ltr';
}

export const ZWNJ = '\u200c';

/** Shift+Space after a Persian / Arabic letter types a half-space (as on the standard Persian keyboard). */
export function wantsHalfSpace(before: string): boolean {
  return /[\u0620-\u064A\u0671-\u06D3\u06D5]$/.test(before);
}

/** Folds the variants a Persian keyboard / Arabic keyboard produce, for searching. */
export function normalizeSearch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u064A\u0649]/g, '\u06CC')
    .replace(/\u0643/g, '\u06A9')
    .replace(/[\u064B-\u065F\u0640\u200c]/g, '')
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));
}
