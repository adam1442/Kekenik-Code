/** Pure text transforms (no platform access). */
import { linesEndingInString } from '@/features/editor/service/stringLines';

/** In C# (`path` is .cs/.csx) lines that end inside a multi-line string literal keep their whitespace: it is part of the value. */
export function trimTrailingWhitespace(t: string, path = ''): string {
  const keep = /\.csx?$/i.test(path) ? linesEndingInString(t) : undefined;
  if (!keep?.size) return t.replace(/[ \t]+$/gm, '');
  return t
    .split('\n')
    .map((l, i) => (keep.has(i + 1) ? l : l.replace(/[ \t]+(?=\r?$)/, '')))
    .join('\n');
}

export function ensureFinalNewline(t: string): string {
  if (t.length === 0 || t.endsWith('\n')) return t;
  return t + (t.includes('\r\n') ? '\r\n' : '\n');
}

export const TEXT_STEPS: Record<string, (t: string, path?: string) => string> = { trimWhitespace: trimTrailingWhitespace, finalNewline: ensureFinalNewline };
