/** C-06: with hot exit, the window must not close silently over a buffer that could not be journaled. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const env = vi.hoisted(() => ({ choice: 'cancel' as 'save' | 'discard' | 'cancel', asked: [] as string[][] }));

vi.mock('@/app/services', async () => {
  const { h } = await import('@/features/editor/service/__tests__/fakes');
  const platform = { fs: { ...h.platform.fs, mkdir: async () => {} }, system: { info: async () => ({ appDataDir: '/appdata' }) } };
  h.platform = platform as unknown as typeof h.platform;
  return { platform: () => platform, platformReady: Promise.resolve(platform) };
});
vi.mock('@/features/editor/monaco/loader', async () => { const { h } = await import('@/features/editor/service/__tests__/fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('@/features/editor/monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));
vi.mock('@/features/editor/service/uiState', () => ({ confirmClose: async (paths: string[]) => { env.asked.push(paths); return env.choice; } }));

import { disposeDoc, getDocState, listDocs, openDoc } from '@/features/editor/service/documents';
import { h, tick, type FakeModel } from '@/features/editor/service/__tests__/fakes';
import { useSettings } from '@/state/settings.store';
import { installJournal, listJournal } from '../journal';
import { requestExit } from '../windowLifecycle';

installJournal();

const MB = 1024 * 1024;
const dirty = async (path: string, size: number): Promise<void> => {
  h.external(path, 'base');
  ((await openDoc(path)).model as unknown as FakeModel).setValue('x'.repeat(size));
};
const journaled = async (): Promise<string[]> => (await listJournal()).map((j) => j.entry.path).sort();

beforeEach(() => {
  env.choice = 'cancel';
  env.asked = [];
  useSettings.getState().setValue('files.hotExit', 'remember', 'app');
  useSettings.getState().setValue('recovery.maxTotalMB', 5, 'app');
  // readDir over the flat fake disk, for listJournal()
  (h.platform.fs as { readDir: unknown }).readDir = async (dir: string) =>
    [...h.disk.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => ({ kind: 'file', name: k.slice(dir.length + 1), path: k }));
  const stat = h.platform.fs.stat;
  (h.platform.fs as { stat: unknown }).stat = async (p: string) => (await stat(p)) ?? ([...h.disk.keys()].some((k) => k.startsWith(`${p}/`)) ? { kind: 'dir', mtimeMs: 0, size: 0 } : null);
});
afterEach(async () => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  await tick();
  h.reset();
});

describe('hot exit never drops a buffer silently (C-06)', () => {
  it('closes without asking when everything fits in the journal', async () => {
    await dirty('/w/a.cs', MB);
    await dirty('/w/b.cs', MB);
    expect(await requestExit()).toBe(true);
    expect(env.asked).toEqual([]);
    expect(await journaled()).toEqual(['/w/a.cs', '/w/b.cs']);
  });

  it('asks about the files that exceed the cap, and Cancel keeps the window open', async () => {
    await dirty('/w/a.cs', 3 * MB);
    await dirty('/w/b.cs', 3 * MB);
    expect(await requestExit()).toBe(false);
    expect(env.asked).toEqual([['/w/b.cs']]);
    expect(getDocState('/w/b.cs')?.dirty).toBe(true);
  });

  it('asks about a buffer larger than 8 million characters; Save writes it and keeps the others journaled', async () => {
    await dirty('/w/a.cs', MB);
    await dirty('/w/huge.cs', 8_000_001);
    env.choice = 'save';
    expect(await requestExit()).toBe(true);
    expect(env.asked).toEqual([['/w/huge.cs']]);
    expect(h.text('/w/huge.cs').length).toBeGreaterThanOrEqual(8_000_001);
    expect(await journaled()).toEqual(['/w/a.cs']);
    expect(h.text('/w/a.cs')).toBe('base'); // hot exit: not saved, only remembered
  });

  it("Don't Save also removes an older journal entry of the discarded buffer", async () => {
    await dirty('/w/a.cs', MB);
    await requestExit();
    (listDocs()[0].model as unknown as FakeModel).setValue('y'.repeat(6 * MB));
    env.choice = 'discard';
    expect(await requestExit()).toBe(true);
    expect(await journaled()).toEqual([]);
  });

  it('asks when writing the journal fails', async () => {
    await dirty('/w/a.cs', 10);
    const write = h.platform.fs.writeBytes;
    (h.platform.fs as { writeBytes: unknown }).writeBytes = async () => { throw new Error('disk full'); };
    expect(await requestExit()).toBe(false);
    expect(env.asked).toEqual([['/w/a.cs']]);
    (h.platform.fs as { writeBytes: unknown }).writeBytes = write;
  });
});
