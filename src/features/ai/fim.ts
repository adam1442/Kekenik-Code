/**
 * Post-processing of fill-in-the-middle output. Pure functions.
 *
 * Models differ: some stop at the end of the hole, some (e.g. DeepSeek-Coder base) have no end-of-middle token and run on into the
 * text that already follows the caret. `trimToSuffix` removes that run-on; `cleanCompletion` applies all the rules.
 */

const SPECIAL = /<\|[a-z_]+\|>|<｜[^｜]+｜>|<fim_[a-z]+>|<empty_output>|<\/?s>/gi;

/** Control characters (everything below U+0020 except tab / CR / LF, and DEL) and lone surrogate halves. Valid source code has none of them. */
// eslint-disable-next-line no-control-regex
const UNFIT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** True when the model's text cannot be code at all (NUL bytes, escape sequences, broken UTF-16): such an answer is dropped, not repaired. */
export const isGarbage = (s: string): boolean => UNFIT.test(s);

const braceDepth = (s: string): number => {
  let d = 0;
  for (const ch of s) { if (ch === '{') d++; else if (ch === '}') d--; }
  return d;
};

/**
 * Cuts the completion where it starts repeating the text after the caret. A cut is made at a line start where the non-blank lines of
 * the suffix begin again (at least `min(2, suffix lines)` of them), and only where the braces opened by the completion are closed —
 * so a legitimately generated `}` is never mistaken for the suffix's.
 */
export function trimToSuffix(completion: string, suffix: string): string {
  const suf = suffix.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 4);
  if (!suf.length || !completion) return completion;
  const need = Math.min(2, suf.length);
  const lines = completion.split('\n');
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    if (i > 0) {
      // compare the following non-blank lines with the suffix's
      let matched = 0;
      for (let j = i, k = 0; j < lines.length && k < suf.length; j++) {
        const t = lines[j].trim();
        if (!t) continue;
        if (t === suf[k] || (j === lines.length - 1 && suf[k].startsWith(t) && t.length > 0)) { matched++; k++; } else break;
      }
      if (matched >= need && braceDepth(completion.slice(0, offset)) <= 0) return completion.slice(0, offset).replace(/\s+$/, '');
    }
    offset += lines[i].length + 1;
  }
  return completion;
}

export function limitLines(text: string, maxLines: number): string {
  const lines = text.split('\n');
  return lines.length <= maxLines ? text : lines.slice(0, Math.max(1, maxLines)).join('\n');
}

export interface CleanOptions {
  suffix: string;
  maxLines: number;
}

/** Returns the text to show as ghost text (`''` = nothing worth showing). */
export function cleanCompletion(raw: string, o: CleanOptions): string {
  if (isGarbage(raw)) return '';
  let t = raw.replace(/\r\n?/g, '\n').replace(SPECIAL, '');
  t = trimToSuffix(t, o.suffix);
  t = limitLines(t, o.maxLines);
  t = t.replace(/[ \t]+$/gm, '').replace(/\s+$/, '');
  if (!t.trim()) return '';
  // A completion that only repeats what follows the caret adds nothing.
  const nextLine = o.suffix.split('\n')[0]?.trim() ?? '';
  if (nextLine && t.trim() === nextLine) return '';
  return t;
}

/** Splits the text around the caret into prefix / suffix windows of at most `chars` characters in total (prefix gets 3/4), cut at line starts. */
/**
 * Like `windowAround`, but the start of the prefix moves in blocks of a quarter of its size instead of sliding with the caret:
 * consecutive keystrokes send the same beginning, so llama-server only reads what was typed since the last request.
 */
export function stableWindow(text: string, offset: number, preChars: number, sufChars: number): { prefix: string; suffix: string } {
  const block = Math.max(1, Math.floor(preChars / 4));
  let start = offset > preChars ? Math.ceil((offset - preChars) / block) * block : 0;
  if (start > 0) { const nl = text.indexOf('\n', start - 1); if (nl >= 0 && nl < offset) start = nl + 1; }
  const prefix = text.slice(start, offset);
  // Near the top of a file a fixed suffix would be most of the prompt (and nothing after the caret can be reused).
  const after = Math.min(sufChars, Math.max(32, Math.floor(prefix.length / 8)));
  let suffix = text.slice(offset, offset + after);
  if (offset + after < text.length) { const nl = suffix.lastIndexOf('\n'); if (nl > 0) suffix = suffix.slice(0, nl + 1); }
  return { prefix, suffix };
}

export function windowAround(text: string, offset: number, chars: number): { prefix: string; suffix: string } {
  const preMax = Math.floor(chars * 0.75);
  const sufMax = chars - preMax;
  let prefix = text.slice(Math.max(0, offset - preMax), offset);
  if (offset > preMax) { const nl = prefix.indexOf('\n'); if (nl >= 0) prefix = prefix.slice(nl + 1); }
  let suffix = text.slice(offset, offset + sufMax);
  if (offset + sufMax < text.length) { const nl = suffix.lastIndexOf('\n'); if (nl > 0) suffix = suffix.slice(0, nl + 1); }
  return { prefix, suffix };
}
