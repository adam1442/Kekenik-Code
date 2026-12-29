/**
 * Paths handed to mutating git commands must be matched literally: without this `a[1].cs` is a glob that also matches
 * `a1.cs`, so a rollback of one file silently discarded the other. Per-path magic (not --literal-pathspecs) is used so
 * repository hooks keep their normal pathspec behaviour.
 */
export const literal = (path: string): string => `:(literal)${path}`;

/** Windows limits a command line to 32 767 characters; stay well below it. */
export const MAX_ARG_CHARS = 8000;

/** Splits paths into groups that each fit on one command line. */
export function chunkPaths(paths: readonly string[], max = MAX_ARG_CHARS): string[][] {
  const out: string[][] = [];
  let cur: string[] = [];
  let len = 0;
  for (const p of paths) {
    const n = p.length + 14;
    if (cur.length > 0 && len + n > max) {
      out.push(cur);
      cur = [];
      len = 0;
    }
    cur.push(p);
    len += n;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}
