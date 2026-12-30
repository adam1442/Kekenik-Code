// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * M-02: applying a merge to a file that is not open keeps the working file's encoding and BOM and writes atomically.
 * The disk is a byte map; documents, git and the mini editor are faked (the file is never open here).
 */
const h = vi.hoisted(() => {
  const disk = new Map<string, Uint8Array>();
  const writes: { path: string; atomic?: boolean }[] = [];
  const blobs: { yours: Uint8Array; theirs: Uint8Array } = { yours: new Uint8Array(), theirs: new Uint8Array() };
  const notes: { kind: string; title: string }[] = [];
  const fs = {
    readBytes: async (p: string) => {
      const b = disk.get(p);
      if (!b) throw new Error('ENOENT');
      return b;
    },
    writeBytes: async (p: string, b: Uint8Array, o?: { atomic?: boolean }) => {
      writes.push({ path: p, atomic: o?.atomic });
      disk.set(p, b);
    },
  };
  return { disk, writes, blobs, notes, platform: { fs } };
});

vi.mock('@/app/services', () => ({ platform: () => h.platform, platformReady: Promise.resolve(h.platform) }));
vi.mock('@/features/editor/service/documents', () => ({ getDoc: () => undefined, getDocState: () => undefined }));
vi.mock('@/features/editor/service/saveService', () => ({ saveDoc: async () => true }));
vi.mock('@/state/notifications.store', () => ({ notify: (n: { kind: string; title: string }) => void h.notes.push(n) }));
vi.mock('../controller', () => ({ currentRoot: () => '/w', getService: () => ({ readFile: async (_r: string, rev: string) => (rev === ':2' ? h.blobs.yours : h.blobs.theirs) }) }));
vi.mock('../ui/MiniEditor', () => ({ MiniEditor: ({ value }: { value: string }) => createElement('pre', null, value) }));
vi.mock('../ops', () => ({ runOp: async () => undefined }));

import { DialogHost } from '@/features/project/dialogs';
import { showMergeDialog } from '../dialogs/MergeDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
const bytes = (...parts: (number[] | Uint8Array)[]): number[] => parts.flatMap((p) => Array.from(p));
const SALAM_1256 = [0xd3, 0xe1, 0xc7, 0xe3];
const flush = (): Promise<void> => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string): HTMLButtonElement | undefined => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label);
async function click(label: string): Promise<void> {
  expect(button(label), `button ${label}`).toBeTruthy();
  await act(async () => button(label)!.click());
  await flush();
}
async function resolveWith(take: 'Take Yours' | 'Take Theirs'): Promise<void> {
  await act(async () => void showMergeDialog('a.cs'));
  await flush();
  await click(take);
  await click('Apply and Mark Resolved');
}

beforeEach(async () => {
  h.disk.clear();
  h.writes.length = 0;
  h.notes.length = 0;
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(createElement(DialogHost)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = '';
});

describe('Merge apply keeps the working file encoding (M-02)', () => {
  it('UTF-8 with BOM stays UTF-8 with BOM', async () => {
    h.disk.set('/w/a.cs', new Uint8Array(bytes([0xef, 0xbb, 0xbf], utf8('<<<<<<< x\nours\n=======\ntheirs\n>>>>>>> y\n'))));
    h.blobs.yours = utf8('yours \u0633\n');
    h.blobs.theirs = utf8('theirs \u0633\n');
    await resolveWith('Take Theirs');
    expect(Array.from(h.disk.get('/w/a.cs')!)).toEqual(bytes([0xef, 0xbb, 0xbf], utf8('theirs \u0633\n')));
    expect(h.writes).toEqual([{ path: '/w/a.cs', atomic: true }]);
  });

  it('Windows-1256 stays Windows-1256 (the merged text comes from UTF-8 blobs)', async () => {
    h.disk.set('/w/a.cs', new Uint8Array(bytes(utf8('// '), SALAM_1256, utf8('\n'))));
    h.blobs.yours = utf8('// yours\n');
    h.blobs.theirs = utf8('// \u0633\u0644\u0627\u0645 theirs\n'); // سلام
    await resolveWith('Take Theirs');
    expect(Array.from(h.disk.get('/w/a.cs')!)).toEqual(bytes(utf8('// '), SALAM_1256, utf8(' theirs\n')));
    expect(h.writes).toEqual([{ path: '/w/a.cs', atomic: true }]);
  });

  it('characters the working encoding cannot hold are not turned into "?": the file is written as UTF-8 and the user is told', async () => {
    h.disk.set('/w/a.cs', new Uint8Array(bytes(utf8('// '), SALAM_1256, utf8('\n'))));
    h.blobs.yours = utf8('// yours\n');
    h.blobs.theirs = utf8('// \u{1F600}\n');
    await resolveWith('Take Theirs');
    expect(Array.from(h.disk.get('/w/a.cs')!)).toEqual(Array.from(utf8('// \u{1F600}\n')));
    expect(h.notes.some((n) => n.kind === 'warning')).toBe(true);
  });

  it('a missing working file is written as plain UTF-8', async () => {
    h.blobs.yours = utf8('yours\n');
    h.blobs.theirs = utf8('theirs\n');
    await resolveWith('Take Yours');
    expect(Array.from(h.disk.get('/w/a.cs')!)).toEqual(Array.from(utf8('yours\n')));
  });
});
