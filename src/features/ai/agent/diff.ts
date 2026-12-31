/** Line diff (Myers) and the helpers built on it. All text here uses `\n`. Pure. */
import type { AiTextEdit } from '../types';

/** Lines `[aStart, aEnd)` of the old text become `lines`, which start at `bStart` of the new one. */
export interface Hunk { aStart: number; aEnd: number; bStart: number; lines: string[] }

export const toLf = (s: string): string => s.replace(/\r\n?/g, '\n');

const MAX_D = 3000;

/** Matching line pairs of the two middles, or `null` when they differ too much to be worth it. */
function matches(a: string[], b: string[]): [number, number][] | null {
  const n = a.length;
  const m = b.length;
  const max = Math.min(n + m, MAX_D);
  const off = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[off + k - 1]! < v[off + k + 1]!) ? v[off + k + 1]! : v[off + k - 1]! + 1;
      while (x < n && x - k < m && a[x] === b[x - k]) x++;
      v[off + k] = x;
      if (x >= n && x - k >= m) { found = d; break; }
    }
    trace.push(v.slice(off - d, off + d + 1));
  }
  if (found < 0) return null;
  const out: [number, number][] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1]!;
    const at = (k: number): number => prev[k + d - 1] ?? 0;
    const k = x - y;
    const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
    const pk = down ? k + 1 : k - 1;
    const px = at(pk);
    const py = px - pk;
    const sx = down ? px : px + 1;
    while (x > sx && y > 0 && a[x - 1] === b[y - 1]) { x--; y--; out.push([x, y]); }
    x = px;
    y = py;
  }
  while (x > 0 && y > 0) { x--; y--; out.push([x, y]); }
  return out.reverse();
}

/** Changes from `before` to `after`; changes at most `join` equal lines apart are one hunk. */
export function diffHunks(before: string, after: string, join = 1): Hunk[] {
  if (before === after) return [];
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const pairs = matches(am, bm) ?? [];
  pairs.push([am.length, bm.length]);
  const raw: { a0: number; a1: number; b0: number; b1: number }[] = [];
  let i = 0;
  let j = 0;
  for (const [x, y] of pairs) {
    if (x > i || y > j) {
      const last = raw[raw.length - 1];
      if (last && i - last.a1 <= join) { last.a1 = x; last.b1 = y; }
      else raw.push({ a0: i, a1: x, b0: j, b1: y });
    }
    i = x + 1;
    j = y + 1;
  }
  return raw.map((h) => ({ aStart: head + h.a0, aEnd: head + h.a1, bStart: head + h.b0, lines: bm.slice(h.b0, h.b1) }));
}

/** `before` with only the chosen hunks applied. */
export function compose(before: string, hunks: readonly Hunk[], chosen: (index: number) => boolean): string {
  const a = before.split('\n');
  const out: string[] = [];
  let at = 0;
  hunks.forEach((h, i) => {
    if (!chosen(i)) return;
    for (; at < h.aStart; at++) out.push(a[at]!);
    for (const l of h.lines) out.push(l);
    at = h.aEnd;
  });
  for (; at < a.length; at++) out.push(a[at]!);
  return out.join('\n');
}

/** The change `before` → `after` as LSP-shaped edits. */
export function toTextEdits(path: string, before: string, after: string): AiTextEdit[] {
  const a = before.split('\n');
  const end = (line: number) => ({ line, character: a[line]!.length });
  return diffHunks(before, after).map((h) => {
    if (h.aEnd < a.length) {
      return { path, range: { start: { line: h.aStart, character: 0 }, end: { line: h.aEnd, character: 0 } }, newText: h.lines.map((l) => `${l}\n`).join('') };
    }
    if (h.aStart === 0) return { path, range: { start: { line: 0, character: 0 }, end: end(a.length - 1) }, newText: h.lines.join('\n') };
    return { path, range: { start: end(h.aStart - 1), end: end(a.length - 1) }, newText: h.lines.map((l) => `\n${l}`).join('') };
  });
}
