/** 1-based line and column of a UTF-16 `offset` in `text` (lines split on `\n`; a trailing `\r` counts as part of the previous line). */
export function lineCol(text: string, offset: number): { line: number; column: number } {
  let line = 1;
  let last = -1;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
    line++;
    last = i;
  }
  return { line, column: offset - last };
}

/** The trimmed text of the line containing `offset`, cut to `max` characters (for result lists). */
export function snippetAt(text: string, offset: number, max = 160): string {
  const ls = text.lastIndexOf('\n', offset - 1) + 1;
  const le = text.indexOf('\n', offset);
  return text.slice(ls, le < 0 ? undefined : le).trim().slice(0, max);
}
