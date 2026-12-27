/**
 * XP-18: the source ranges of the shown picture are handed to the editor (Monaco decorations), which moves them with every edit,
 * so a click on an older picture still finds its element.
 */
import type { SourceSpan } from './protocol';
import { remapIndex } from './spanRemap';
import { buildIndex, type PreviewIndex } from './store';

export interface Range1 { startLine: number; startCol: number; endLine: number; endCol: number }
/** Ranges that follow the edits of one document; `current()` keeps the order they were given in. */
export interface RangeTracker { current(): (Range1 | null)[]; dispose(): void }
export type TrackFn = (ranges: Range1[]) => RangeTracker | null;

export interface TrackedIndex { live(text: string): PreviewIndex; dispose(): void }

const offset = (lines: number[], line: number, col: number): number => (lines[line - 1] ?? Number.MAX_SAFE_INTEGER) + col - 1;
function lineStarts(t: string): number[] {
  const a = [0];
  for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) a.push(i + 1);
  return a;
}
const tagAt = (t: string, at: number): string | null => (t[at] === '<' ? (/^<([^\s/>]+)/.exec(t.slice(at, at + 200))?.[1] ?? null) : null);

/** `index` belongs to `from`; `now` is the current buffer. */
export function trackIndex(index: PreviewIndex, from: string, now: string, track: TrackFn): TrackedIndex | null {
  const base = from === now ? index : remapIndex(index, from, now);
  const lines = lineStarts(now);
  const items = base.spanList.map((s) => ({ uid: s.uid, tag: tagAt(now, offset(lines, s.startLine, s.startCol)), s }));
  const tracker = track(items.flatMap(({ s }): Range1[] => [
    { startLine: s.startLine, startCol: s.startCol, endLine: s.endLine, endCol: s.endCol },
    { startLine: s.startLine, startCol: s.startCol, endLine: s.tagEndLine ?? s.endLine, endCol: s.tagEndCol ?? s.endCol },
  ]));
  if (!tracker) return null;
  let cache: { text: string; out: PreviewIndex } | null = null;
  return {
    live(text) {
      if (cache?.text === text) return cache.out;
      const ranges = tracker.current();
      const at = lineStarts(text);
      const spans = new Map<string, SourceSpan>();
      items.forEach((item, i) => {
        const r = ranges[2 * i];
        const tag = ranges[2 * i + 1];
        const empty = !!r && r.startLine === r.endLine && r.startCol === r.endCol; // a deleted range collapses
        // A deleted or overwritten element no longer looks like itself: right or empty, never unrelated text.
        if (!r || empty || !item.tag || tagAt(text, offset(at, r.startLine, r.startCol)) !== item.tag || text[offset(at, r.endLine, r.endCol) - 1] !== '>') return;
        spans.set(item.uid, { uid: item.uid, ...r, ...(item.s.tagEndLine !== undefined && tag ? { tagEndLine: tag.endLine, tagEndCol: tag.endCol } : {}) });
      });
      // Replaced wholesale (formatter, reload): the common prefix / suffix may still locate it.
      if (!spans.size) for (const s of remapIndex(index, from, text).spanList) spans.set(s.uid, s);
      cache = { text, out: buildIndex([...index.byUid.values()], [...spans.values()]) };
      return cache.out;
    },
    dispose: () => tracker.dispose(),
  };
}
