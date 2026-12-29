import { K_LIT, tokenize } from '@/features/xaml/project/csindex/tokenizer';

/**
 * 1-based numbers of the C# lines that END inside a string literal (verbatim `@"…"`, raw `"""…"""`, or a multi-line
 * interpolation): whitespace at the end of those lines is part of the value or too close to it to be touched.
 */
export function linesEndingInString(text: string): Set<number> {
  const out = new Set<number>();
  // Only these two forms can carry a string across lines; skip the scan for everything else.
  if (!text.includes('@"') && !text.includes('@$"') && !text.includes('"""')) return out;
  let line = 1;
  let newline = text.indexOf('\n');
  const advance = (): void => {
    line++;
    newline = text.indexOf('\n', newline + 1);
  };
  for (const t of tokenize(text)) {
    if (t.k !== K_LIT) continue;
    while (newline >= 0 && newline < t.s) advance();
    while (newline >= 0 && newline < t.e) {
      out.add(line);
      advance();
    }
    // Still open at the end of the file (being typed): the last line belongs to the string too.
    if (t.e >= text.length && !text.endsWith('"')) out.add(line);
  }
  return out;
}
