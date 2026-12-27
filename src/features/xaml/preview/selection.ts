/**
 * XP-17: host uids are positional, so the selected element is remembered by what it IS in the source — its x:Name, the place its
 * source range moved to, or its tag path — and found again in the source map of the next picture.
 */
import { parseXaml } from '../parser/parse';
import type { XamlElement } from '../parser/types';
import type { SourceSpan } from './protocol';
import type { PreviewIndex } from './store';

/** A source text and the source map that belongs to it. */
export interface Snapshot { text: string; index: PreviewIndex }

function lineStarts(t: string): number[] {
  const a = [0];
  for (let i = t.indexOf('\n'); i >= 0; i = t.indexOf('\n', i + 1)) a.push(i + 1);
  return a;
}
const offsetIn = (lines: number[], s: SourceSpan): number => (lines[s.startLine - 1] ?? Number.MAX_SAFE_INTEGER) + s.startCol - 1;
const nameOf = (el: XamlElement): string | undefined => el.attributes.find((a) => a.name.full === 'x:Name' || a.name.full === 'Name')?.value;

function tagPath(el: XamlElement, roots: XamlElement[]): [string, number][] {
  const path: [string, number][] = [];
  for (let e: XamlElement | null = el; e; e = e.parent) {
    const tag = e.name.full;
    const same: XamlElement[] = (e.parent?.children ?? roots).filter((c) => c.name.full === tag);
    path.unshift([tag, same.indexOf(e)]);
  }
  return path;
}
function atPath(roots: XamlElement[], path: [string, number][]): XamlElement | null {
  let list = roots;
  let found: XamlElement | null = null;
  for (const [tag, i] of path) {
    found = list.filter((c) => c.name.full === tag)[i] ?? null;
    if (!found) return null;
    list = found.children;
  }
  return found;
}

/**
 * The uids of `next` that correspond to `uids` of `prev` (null = gone). `tracked` is `prev.index` with its positions already moved
 * into `next.text` (editor decorations); pass null when that is not available.
 */
export function carryUids(uids: (string | null)[], prev: Snapshot, next: Snapshot, tracked: PreviewIndex | null): (string | null)[] {
  if (uids.every((u) => !u)) return uids.map(() => null);
  const before = parseXaml(prev.text, 0);
  const after = parseXaml(next.text, 0);
  const prevLines = lineStarts(prev.text);
  const nextLines = lineStarts(next.text);
  return uids.map((uid) => {
    const span = uid ? prev.index.spans.get(uid) : undefined;
    if (!uid || !span) return null;
    const offset = offsetIn(prevLines, span);
    const el = before.elements.find((e) => e.range.start === offset);
    if (!el) return null;
    const name = nameOf(el);
    let target: XamlElement | null | undefined;
    if (name) {
      const named = after.elements.filter((e) => nameOf(e) === name && e.name.full === el.name.full);
      if (named.length === 1) target = named[0];
    }
    const moved = tracked?.spans.get(uid);
    if (!target && moved) {
      const at = offsetIn(nextLines, moved);
      target = after.elements.find((e) => e.range.start === at && e.name.full === el.name.full);
    }
    target ??= atPath(after.roots, tagPath(el, before.roots));
    if (!target) return null;
    // Templated items share one source range: keep the same instance.
    const nth = prev.index.spanList.filter((s) => offsetIn(prevLines, s) === offset).findIndex((s) => s.uid === uid);
    const start = target.range.start;
    const same = next.index.spanList.filter((s) => offsetIn(nextLines, s) === start);
    return (same[nth] ?? same[0])?.uid ?? null;
  });
}
