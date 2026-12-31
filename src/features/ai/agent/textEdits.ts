/**
 * The edit format for models without tool calling, and the block matching the `propose_edit` tool uses too.
 * Model output is untrusted and often slightly wrong: be tolerant about the frame, strict about what gets replaced.
 */
import { toLf } from './diff';

export type TextOp = { kind: 'edit'; path: string; search: string; replace: string } | { kind: 'create'; path: string; content: string };

export interface Parsed { ops: TextOp[]; errors: string[] }

export const FORMAT_HELP = `To change files, answer with these blocks (the path is relative to the workspace).
Change part of a file:
FILE: path/to/File.cs
<<<<<<< SEARCH
lines copied exactly from the file, enough to be unique
=======
the new lines
>>>>>>> REPLACE
Create a file:
NEW FILE: path/to/New.cs
\`\`\`
whole content
\`\`\`
Repeat blocks as needed. Keep SEARCH small. Never write "..." or "rest unchanged" inside a block.`;

const OPEN = /^\s*<{5,9}\s*SEARCH\s*$/;
const MID = /^={5,9}\s*$/;
const CLOSE = /^\s*>{5,9}\s*REPLACE\s*$/;
const NEW_FILE = /^\s*(?:#+\s*|\*\*)?NEW FILE\s*:\s*(.+?)\s*(?:\*\*)?\s*$/i;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

const clean = (s: string): string => s.trim().replace(/^[`'"*]+|[`'"*:]+$/g, '').trim();

/** The path named on a header line (`FILE: a.cs`, `### a.cs`, `**a.cs**`, a fence with a path), if any. */
function pathOf(line: string): string | undefined {
  const fence = FENCE.exec(line);
  if (fence) return fence[2]!.trim().split(/\s+/).map(clean).find((w) => /[^.]\.\w{1,12}$|\//.test(w));
  const tagged = /^\s*(?:#+\s*|[-*]\s+|\*\*)?(?:FILE|PATH)\s*:\s*(.+)$/i.exec(line);
  if (tagged) return clean(tagged[1]!) || undefined;
  const bare = clean(line.replace(/^\s*#+\s*/, ''));
  return /^[^\s<>|?*]+\.\w{1,12}$/.test(bare) ? bare : undefined;
}

export function parseEdits(answer: string): Parsed {
  const lines = toLf(answer).split('\n');
  const ops: TextOp[] = [];
  const errors: string[] = [];
  let last: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const created = NEW_FILE.exec(lines[i]!);
    if (created) {
      const path = clean(created[1]!);
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trim()) j++;
      const fence = FENCE.exec(lines[j] ?? '');
      if (!fence) { errors.push(`NEW FILE ${path}: a fenced block must follow.`); continue; }
      let end = j + 1;
      while (end < lines.length && !(lines[end]!.trim().startsWith(fence[1]!) && /^[`~]+$/.test(lines[end]!.trim()))) end++;
      if (end >= lines.length) { errors.push(`NEW FILE ${path}: the block is not closed (the answer was cut off).`); break; }
      ops.push({ kind: 'create', path, content: `${lines.slice(j + 1, end).join('\n')}\n` });
      i = end;
      continue;
    }
    if (!OPEN.test(lines[i]!)) continue;
    let path: string | undefined;
    for (let j = i - 1; j >= Math.max(0, i - 4) && !path; j--) {
      if (CLOSE.test(lines[j]!)) break;
      path = pathOf(lines[j]!);
    }
    path ??= last;
    let mid = i + 1;
    while (mid < lines.length && !MID.test(lines[mid]!) && !OPEN.test(lines[mid]!)) mid++;
    let end = mid + 1;
    while (end < lines.length && !CLOSE.test(lines[end]!) && !OPEN.test(lines[end]!)) end++;
    if (!MID.test(lines[mid] ?? '') || !CLOSE.test(lines[end] ?? '')) {
      errors.push(`${path ?? 'A block'}: incomplete SEARCH/REPLACE block.`);
      i = Math.min(mid, lines.length) - 1;
      continue;
    }
    if (!path) errors.push('A SEARCH/REPLACE block has no file path above it.');
    else ops.push({ kind: 'edit', path, search: lines.slice(i + 1, mid).join('\n'), replace: lines.slice(mid + 1, end).join('\n') });
    last = path;
    i = end;
  }
  return { ops, errors };
}

/** The answer without the edit blocks (they are shown as a diff instead). */
export function proseOf(answer: string): string {
  const out: string[] = [];
  let skip: RegExp | null = null;
  const lines = toLf(answer).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (skip) { if (skip.test(l)) skip = null; continue; }
    if (OPEN.test(l)) {
      while (out.length && (!out[out.length - 1]!.trim() || pathOf(out[out.length - 1]!) || FENCE.test(out[out.length - 1]!))) out.pop();
      skip = CLOSE;
      // A fence around the block.
      let j = i;
      while (j < lines.length && !CLOSE.test(lines[j]!)) j++;
      if (/^\s*(`{3,}|~{3,})\s*$/.test(lines[j + 1] ?? '')) lines.splice(j + 1, 1);
      continue;
    }
    if (NEW_FILE.test(l)) {
      let j = i + 1;
      while (j < lines.length && !lines[j]!.trim()) j++;
      const fence = FENCE.exec(lines[j] ?? '');
      if (fence) {
        let end = j + 1;
        while (end < lines.length && lines[end]!.trim() !== fence[1]) end++;
        i = end;
        continue;
      }
    }
    out.push(l);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

const indentOf = (l: string): string => /^[ \t]*/.exec(l)![0];

/** Replaces the one place `search` matches. An error string says why nothing was replaced. */
export function replaceBlock(content: string, search: string, replace: string): { text: string } | { error: string } {
  const s = toLf(search).split('\n');
  const r = toLf(replace).split('\n');
  while (s.length && !s[0]!.trim()) { s.shift(); if (r.length && !r[0]!.trim()) r.shift(); }
  while (s.length && !s[s.length - 1]!.trim()) { s.pop(); if (r.length && !r[r.length - 1]!.trim()) r.pop(); }
  if (!s.length) return { error: 'SEARCH is empty.' };
  const c = content.split('\n');
  const find = (norm: (l: string) => string): number[] => {
    const want = s.map(norm);
    const hay = c.map(norm);
    const hits: number[] = [];
    for (let i = 0; i + want.length <= hay.length; i++) if (want.every((w, k) => hay[i + k] === w)) hits.push(i);
    return hits;
  };
  let hits = find((l) => l.trimEnd());
  const loose = !hits.length;
  if (loose) hits = find((l) => l.trim());
  if (hits.length > 1) return { error: `SEARCH matches ${hits.length} places; add surrounding lines.` };
  if (!hits.length) {
    const part = s.join('\n');
    const at = content.indexOf(part);
    if (s.length === 1 && at >= 0 && content.indexOf(part, at + 1) < 0) return { text: content.slice(0, at) + r.join('\n') + content.slice(at + part.length) };
    return { error: 'SEARCH was not found in the file.' };
  }
  const at = hits[0]!;
  let lines = r;
  if (loose) {
    // The model lost or added indentation: shift the replacement by the same amount.
    const have = indentOf(c[at]!);
    const said = indentOf(s[0]!);
    if (have.startsWith(said)) lines = r.map((l) => (l.trim() ? have.slice(said.length) + l : l));
    else if (said.startsWith(have)) lines = r.map((l) => l.slice(Math.min(said.length - have.length, indentOf(l).length)));
  }
  if (lines.length === 1 && lines[0] === '') lines = [];
  return { text: [...c.slice(0, at), ...lines, ...c.slice(at + s.length)].join('\n') };
}
