/** M-09: hot exit must not put an old buffer over a file that changed on disk while the app was closed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => {
  const { h } = await import('@/features/editor/service/__tests__/fakes');
  const platform = { fs: { ...h.platform.fs, mkdir: async () => {} }, system: { info: async () => ({ appDataDir: '/appdata' }) } };
  h.platform = platform as unknown as typeof h.platform;
  return { platform: () => platform, platformReady: Promise.resolve(platform) };
});
vi.mock('@/features/editor/monaco/loader', async () => { const { h } = await import('@/features/editor/service/__tests__/fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('@/features/editor/monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));
vi.mock('@/features/editor/service/EditorService', async () => { const { openDoc } = await import('@/features/editor/service/documents'); return { EditorService: { openFile: async (p: string) => void (await openDoc(p)) } }; });

import { disposeDoc, getDoc, getDocState, listDocs, openDoc } from '@/features/editor/service/documents';
import { saveAll } from '@/features/editor/service/saveService';
import { h, tick } from '@/features/editor/service/__tests__/fakes';
import { cyrb53 } from '@/features/history/hash';
import { useSafetyUi } from '@/features/history/uiStore';
import { useSettings } from '@/state/settings.store';
import { flushJournal, installJournal, listJournal } from '../journal';
import { recoverItems, startRecoveryCheck } from '../recoveryService';

installJournal();

const P = '/w/یادداشت.cs';
const dir = `/appdata/recovery/${cyrb53('_external')}`;
/** What the previous run left behind: `text` was unsaved and the file on disk was `base`. */
const previousRun = async (text: string, path = P): Promise<void> => {
  h.external(path, 'base');
  const st = (await h.platform.fs.stat(path))!;
  h.external(`${dir}/${cyrb53(path)}.json`, JSON.stringify({ v: 1, path, text, encoding: 'utf-8', bom: false, eol: 'LF', savedAt: Date.now(), diskMtime: st.mtimeMs, diskSize: st.size }));
};

beforeEach(() => {
  useSettings.getState().setValue('files.hotExit', 'remember', 'app');
  useSafetyUi.setState({ recovery: null });
  (h.platform.fs as { readDir: unknown }).readDir = async (d: string) =>
    [...h.disk.keys()].filter((k) => k.startsWith(`${d}/`)).map((k) => ({ kind: 'file', name: k.slice(d.length + 1), path: k }));
  const stat = h.platform.fs.stat;
  (h.platform.fs as { stat: unknown }).stat = async (p: string) => {
    const file = await stat(p);
    return file ?? ([...h.disk.keys()].some((k) => k.startsWith(`${p}/`)) ? { kind: 'dir', mtimeMs: 0, size: 0 } : null);
  };
});
afterEach(async () => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  await tick();
  h.reset();
});

describe('hot exit after the disk changed (M-09)', () => {
  it('restores silently when the file is as the app left it', async () => {
    await previousRun('unsaved');
    await startRecoveryCheck();
    expect(getDoc(P)!.model.getValue()).toBe('unsaved');
    expect(useSafetyUi.getState().recovery).toBeNull();
  });

  it('offers the comparison instead, and autosave leaves the newer file alone', async () => {
    await previousRun('unsaved');
    h.external(P, 'newer (git pull)');
    await openDoc(P); // the session restored the tab
    await startRecoveryCheck();
    expect(getDocState(P)?.dirty).toBe(false);
    expect(useSafetyUi.getState().recovery).toMatchObject([{ diskChanged: true, diskText: 'newer (git pull)' }]);
    await saveAll({ auto: true });
    expect(h.text(P)).toBe('newer (git pull)');
    expect((await listJournal()).map((j) => j.entry.text)).toEqual(['unsaved']);
  });

  it('keeps autosave off after “Recover” and asks again after the next restart', async () => {
    await previousRun('unsaved');
    h.external(P, 'newer (git pull)');
    await startRecoveryCheck();
    await recoverItems(useSafetyUi.getState().recovery!);
    expect(getDoc(P)!.model.getValue()).toBe('unsaved');
    expect(getDocState(P)).toMatchObject({ dirty: true, external: 'changed' });
    await saveAll({ auto: true });
    expect(h.text(P)).toBe('newer (git pull)');

    await flushJournal(); // hot exit again
    const [kept] = await listJournal();
    expect(kept.entry.diskMtime).not.toBe((await h.platform.fs.stat(P))!.mtimeMs);
  });

  it('keeps the held text when the user postpones and then edits the file', async () => {
    await previousRun('unsaved');
    h.external(P, 'newer (git pull)');
    await startRecoveryCheck();
    getDoc(P) ?? (await openDoc(P));
    getDoc(P)!.model.setValue('typed after Decide Later');
    await flushJournal();
    expect((await listJournal()).map((j) => j.entry.text).sort()).toEqual(['typed after Decide Later', 'unsaved']);
  });

  it('does not re-create a file that was deleted while the app was closed', async () => {
    await previousRun('unsaved');
    h.disk.delete(P);
    await startRecoveryCheck();
    expect(h.disk.has(P)).toBe(false);
    expect(useSafetyUi.getState().recovery).toMatchObject([{ exists: false }]);
  });
});
