import type { AiPosition, AiRange, AiTextEdit, AiWorkspaceEdit } from './types';

/**
 * Helpers for `AiWorkspaceEdit`: apply to text (for previews and tests), invert (for undo), group per file.
 * The UI applies a workspace edit through the editor's normal edit API as ONE undo step; these functions are the pure part.
 */

const lineStarts = (text: string): number[] => {
  const s = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) s.push(i + 1);
  return s;
};

export function offsetAt(text: string, pos: AiPosition, starts = lineStarts(text)): number {
  const line = Math.min(Math.max(pos.line, 0), starts.length - 1);
  const lineEnd = line + 1 < starts.length ? starts[line + 1] - 1 : text.length;
  return Math.min(starts[line] + Math.max(pos.character, 0), lineEnd);
}

export function positionAt(text: string, offset: number): AiPosition {
  const starts = lineStarts(text);
  let line = 0;
  while (line + 1 < starts.length && starts[line + 1] <= offset) line++;
  return { line, character: offset - starts[line] };
}

const overlaps = (a: [number, number], b: [number, number]): boolean => a[0] < b[1] && b[0] < a[1];

export function editsByFile(edit: AiWorkspaceEdit): Map<string, AiTextEdit[]> {
  const m = new Map<string, AiTextEdit[]>();
  for (const e of edit.edits) (m.get(e.path) ?? m.set(e.path, []).get(e.path)!).push(e);
  return m;
}

/** Applies the edits of ONE file. Overlapping edits are rejected (the model must not produce them). */
export function applyEdits(text: string, edits: readonly AiTextEdit[]): string {
  const starts = lineStarts(text);
  const spans = edits.map((e) => ({ e, a: offsetAt(text, e.range.start, starts), b: offsetAt(text, e.range.end, starts) }));
  for (const s of spans) if (s.b < s.a) throw new Error('Invalid edit range (end before start)');
  const sorted = [...spans].sort((x, y) => x.a - y.a || x.b - y.b);
  for (let i = 1; i < sorted.length; i++) if (overlaps([sorted[i - 1].a, sorted[i - 1].b], [sorted[i].a, sorted[i].b])) throw new Error('Overlapping edits');
  let out = '';
  let at = 0;
  for (const s of sorted) { out += text.slice(at, s.a) + s.e.newText; at = s.b; }
  return out + text.slice(at);
}

/** The edit that undoes `edits` when applied to the *result* of applying them to `text` (single file). */
export function invertEdits(text: string, edits: readonly AiTextEdit[]): AiTextEdit[] {
  const starts = lineStarts(text);
  const spans = edits.map((e) => ({ e, a: offsetAt(text, e.range.start, starts), b: offsetAt(text, e.range.end, starts) })).sort((x, y) => x.a - y.a);
  const after = applyEdits(text, edits);
  const inv: AiTextEdit[] = [];
  let shift = 0;
  for (const s of spans) {
    const startOff = s.a + shift;
    const endOff = startOff + s.e.newText.length;
    const range: AiRange = { start: positionAt(after, startOff), end: positionAt(after, endOff) };
    inv.push({ path: s.e.path, range, newText: text.slice(s.a, s.b) });
    shift += s.e.newText.length - (s.b - s.a);
  }
  return inv;
}

/** Short human description for the preview header, e.g. `2 edits in 1 file`. */
export function describeEdit(edit: AiWorkspaceEdit): string {
  const files = new Set(edit.edits.map((e) => e.path)).size;
  return `${edit.edits.length} edit${edit.edits.length === 1 ? '' : 's'} in ${files} file${files === 1 ? '' : 's'}`;
}
