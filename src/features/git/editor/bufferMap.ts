/** Pure helpers that relate the committed text of a file to the live editor buffer (no Monaco imports). */
import type { BlameLine } from '../types';
import { lineDiff, type Hunk } from './lineDiff';

export const UNCOMMITTED = '0'.repeat(40);

/**
 * Re-indexes blame of the committed file onto the buffer (both 1-based): untouched lines keep their commit wherever they
 * moved to, edited and inserted lines are "not committed yet".
 */
export function mapBlame(blame: readonly BlameLine[], head: readonly string[], buffer: readonly string[]): BlameLine[] {
  const out: BlameLine[] = [];
  let a = 0;
  let b = 0;
  const copyUntil = (end: number): void => {
    for (; b < end; a++, b++) {
      const src = blame[a + 1];
      if (src) out[b + 1] = { ...src, line: b + 1 };
    }
  };
  for (const h of lineDiff(head, buffer)) {
    copyUntil(h.bStart);
    for (; b < h.bStart + h.bCount; b++) out[b + 1] = { line: b + 1, hash: UNCOMMITTED, author: '', time: 0, summary: '' };
    a = h.aStart + h.aCount;
  }
  copyUntil(buffer.length);
  return out;
}

export interface TextEdit {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
  text: string;
}

/**
 * The edit that puts the committed lines of hunk `h` back. `lines` are the model's lines. A hunk touching the end of the
 * buffer has no following line to anchor on, so the edit must start at the end of the previous one.
 */
export function revertEdit(lines: readonly string[], head: readonly string[], h: Hunk, eol: string): TextEdit {
  const old = head.slice(h.aStart, h.aStart + h.aCount);
  const n = lines.length;
  const end = h.bStart + h.bCount;
  if (end < n) return { startLineNumber: h.bStart + 1, startColumn: 1, endLineNumber: end + 1, endColumn: 1, text: old.map((l) => l + eol).join('') };
  const endColumn = (lines[n - 1]?.length ?? 0) + 1;
  if (h.bStart === 0) return { startLineNumber: 1, startColumn: 1, endLineNumber: n, endColumn, text: old.join(eol) };
  return { startLineNumber: h.bStart, startColumn: (lines[h.bStart - 1]?.length ?? 0) + 1, endLineNumber: n, endColumn, text: old.map((l) => eol + l).join('') };
}

/** 0-based buffer line a hunk is shown on (a deletion sits on the line that follows it, or on the last line). */
export const anchorLine = (h: Hunk, lineCount: number): number => Math.max(0, Math.min(h.bStart, lineCount - 1));

/** Hunks touching the 1-based inclusive line range. */
export function hunksInRange(hunks: readonly Hunk[], from: number, to: number, lineCount: number): Hunk[] {
  return hunks.filter((h) => {
    const first = anchorLine(h, lineCount) + 1;
    const last = h.bCount === 0 ? first : h.bStart + h.bCount;
    return first <= to && last >= from;
  });
}
