import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * C-01: Replace in Files plans against the same text that is later written. The plan is made from the bytes of a
 * closed file, decoded like the editor does (`decodeBytes`), so a Windows-1256 file keeps its columns.
 * Only the platform, Monaco and the open-document registry are faked; planning, the WorkspaceEdit applier and the
 * encoder are real.
 */
const h = vi.hoisted(() => {
  const disk = new Map<string, Uint8Array>();
  const writes: { path: string; atomic?: boolean }[] = [];
  const fs = {
    stat: async (p: string) => (disk.has(p) ? { kind: 'file', mtimeMs: 1, size: disk.get(p)!.length } : null),
    readBytes: async (p: string) => disk.get(p)!,
    writeBytes: async (p: string, b: Uint8Array, o?: { atomic?: boolean }) => {
      writes.push({ path: p, atomic: o?.atomic });
      disk.set(p, b);
    },
  };
  return { disk, writes, platform: { fs } };
});

vi.mock('@/app/services', () => ({ platform: () => h.platform, platformReady: Promise.resolve(h.platform) }));
vi.mock('@/features/history/hooks', () => ({ historyHooks: { beforeOperation: async () => undefined } }));
vi.mock('@/features/editor/monaco/loader', () => ({ loadMonaco: async () => ({ Uri: { parse: (s: string) => s }, editor: { getModel: () => null } }) }));
vi.mock('@/features/editor/service/EditorService', () => ({ EditorService: { getDocument: () => undefined } }));
vi.mock('@/features/editor/service/documents', () => ({ disposeDoc: () => undefined, getDoc: () => undefined, getDocState: () => undefined, reloadDoc: async () => undefined }));
vi.mock('@/features/editor/service/groupsStore', () => ({ findTabGroups: () => [], isPathOpen: () => false }));
vi.mock('@/features/editor/service/saveService', () => ({ saveDoc: async () => undefined }));
vi.mock('@/state/notifications.store', () => ({ notify: () => undefined }));

import { DEFAULT_FIND, type FindOptions } from '../pattern';
import type { FGroup } from '../findStore';
import { applyReplace, planReplace } from '../replace';

const PATH = '/w/legacy.cs';
const opts: FindOptions = { ...DEFAULT_FIND, pattern: 'Foo', replace: 'Bar', matchCase: true, persian: false };

/** Windows-1256 bytes. Line 1 alone is also valid UTF-8 (D4 A1 = U+0521); line 2 is what makes the whole file 1256. */
const LINE1 = 'var t = "\u0634\u060C x"; Foo();';
function file1256(): Uint8Array {
  const b: number[] = [];
  for (const ch of LINE1) b.push(ch === '\u0634' ? 0xd4 : ch === '\u060C' ? 0xa1 : ch.charCodeAt(0));
  b.push(0x0d, 0x0a, ...Array.from('// ').map((c) => c.charCodeAt(0)), 0xd3, 0xe1, 0xc7, 0xe3, 0x0d, 0x0a); // سلام
  return new Uint8Array(b);
}
const group = (col: number): FGroup => ({ path: PATH, rel: 'legacy.cs', collapsed: false, excluded: false, matches: [{ line: 1, col, len: 3, preview: LINE1 } as never] });

beforeEach(() => {
  h.disk.clear();
  h.writes.length = 0;
  h.disk.set(PATH, file1256());
});

describe('Replace in Files on a Windows-1256 file (C-01)', () => {
  it('plans and applies the replacement exactly over the match; the other bytes stay identical', async () => {
    const original = file1256();
    // The column the search reports for the decoded (Windows-1256) text.
    const col = LINE1.indexOf('Foo') + 1;
    expect(col).toBe(17);
    const plan = await planReplace(opts, [group(col)]);
    expect(plan.skipped).toBe(0);
    expect(plan.edits).toHaveLength(1);
    await applyReplace(plan, opts);
    const out = h.disk.get(PATH)!;
    expect(out.length).toBe(original.length);
    const at = Array.from(original).findIndex((_, i) => original[i] === 0x46 && original[i + 1] === 0x6f); // "Fo"
    const diff = Array.from(out).flatMap((b, i) => (b === original[i] ? [] : [i]));
    expect(diff.length).toBeGreaterThan(0);
    expect(Math.min(...diff)).toBeGreaterThanOrEqual(at);
    expect(Math.max(...diff)).toBeLessThan(at + 3);
    expect(new TextDecoder('windows-1256').decode(out).split('\r\n')[0]).toBe(LINE1.replace('Foo', 'Bar'));
    expect(h.writes).toEqual([{ path: PATH, atomic: true }]);
  });

  it('never writes at a column that was computed from different text (stale hit is skipped)', async () => {
    const original = file1256();
    const utf8Col = new TextDecoder('utf-8').decode(original).split('\n')[0].indexOf('Foo') + 1;
    expect(utf8Col).toBe(16);
    const plan = await planReplace(opts, [group(utf8Col)]);
    expect(plan.edits).toHaveLength(0);
    expect(plan.skipped).toBe(1);
    await applyReplace(plan, opts);
    expect(Array.from(h.disk.get(PATH)!)).toEqual(Array.from(original));
  });
});
