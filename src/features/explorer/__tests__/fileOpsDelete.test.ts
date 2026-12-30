import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ask = vi.hoisted(() => ({ choice: 'cancel' as 'save' | 'discard' | 'cancel', asked: [] as string[][] }));

vi.mock('@/app/services', async () => { const { h } = await import('../../editor/service/__tests__/fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('@/features/editor/monaco/loader', async () => { const { h } = await import('../../editor/service/__tests__/fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('@/features/editor/monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));
vi.mock('@/features/editor/service/uiState', () => ({ confirmClose: async (p: string[]) => (ask.asked.push(p), ask.choice) }));
vi.mock('@/features/history/hooks', () => ({ historyHooks: { beforeDelete: async () => {}, afterMove: async () => {} } }));
const permanent = vi.hoisted(() => ({ ok: false }));
vi.mock('../../project/dialogs', () => ({ confirmDialog: async () => permanent.ok }));
vi.mock('../../project/legacySync', () => ({ syncLegacyProjects: async () => {} }));

import { disposeDoc, getDoc, listDocs, openDoc } from '@/features/editor/service/documents';
import { EditorService } from '@/features/editor/service/EditorService';
import { isPathOpen, useGroups } from '@/features/editor/service/groupsStore';
import { h, type FakeModel } from '../../editor/service/__tests__/fakes';
import { deleteEntries } from '../fileOps';

const A = '/w/dir/a.cs';
const B = '/w/dir/b.cs';
const OTHER = '/w/other.cs';
const openDirty = async (p: string, text: string): Promise<void> => {
  await EditorService.openFile(p);
  (getDoc(p)!.model as unknown as FakeModel).setValue(text);
};

beforeEach(() => {
  h.external(A, 'a');
  h.external(B, 'b');
  h.external(OTHER, 'o');
  ask.choice = 'cancel';
  ask.asked = [];
});
afterEach(() => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  useGroups.setState({ groups: { 1: { id: 1, tabs: [], active: null } }, layout: { kind: 'leaf', groupId: 1 }, focused: 1, mru: [], closed: [] });
  h.reset();
});

describe('delete with unsaved changes (C-03)', () => {
  it('Cancel keeps the file on disk and the buffer in its tab', async () => {
    await openDirty(A, 'unsaved');
    expect(await deleteEntries([A])).toBe(false);
    expect(h.text(A)).toBe('a');
    expect(isPathOpen(A)).toBe(true);
    expect(getDoc(A)!.model.getValue()).toBe('unsaved');
  });

  it('Cancel stops the whole delete: one question, nothing is removed or closed', async () => {
    await EditorService.openFile(OTHER);
    await openDirty(A, 'ua');
    await openDirty(B, 'ub');
    expect(await deleteEntries([OTHER, '/w/dir'])).toBe(false);
    expect(ask.asked).toEqual([[A, B]]);
    expect([...h.disk.keys()].sort()).toEqual([A, B, OTHER].sort());
    expect([A, B, OTHER].every(isPathOpen)).toBe(true);
  });

  it("Don't Save deletes and drops the buffers", async () => {
    await openDirty(A, 'unsaved');
    await EditorService.openFile(B);
    ask.choice = 'discard';
    expect(await deleteEntries(['/w/dir'])).toBe(true);
    expect([...h.disk.keys()]).toEqual([OTHER]);
    expect(listDocs()).toEqual([]);
    expect(isPathOpen(A) || isPathOpen(B)).toBe(false);
  });

  it('a dirty document without a tab is asked about too', async () => {
    (await openDoc(A)).model.setValue('edited by a tool');
    expect(await deleteEntries(['/w/dir'])).toBe(false);
    expect(ask.asked).toEqual([[A]]);
    expect(h.text(A)).toBe('a');
  });
});

describe('Recycle Bin unavailable (C-03)', () => {
  const refuse = (): void => {
    const remove = h.platform.fs.remove;
    vi.spyOn(h.platform.fs, 'remove').mockImplementation(async (p: string, o?: { toTrash?: boolean }) => {
      if (o?.toTrash) throw new Error(`ETRASH: '${p}' could not be moved to the Recycle Bin (shell error 0x78)`);
      return remove(p);
    });
  };
  afterEach(() => void vi.restoreAllMocks());

  it('deletes permanently only after a second confirmation', async () => {
    refuse();
    permanent.ok = false;
    await deleteEntries([OTHER]);
    expect(h.text(OTHER)).toBe('o');
    permanent.ok = true;
    await deleteEntries([OTHER]);
    expect(h.disk.has(OTHER)).toBe(false);
  });

  it('a cancelled shell dialog is just an error', async () => {
    vi.spyOn(h.platform.fs, 'remove').mockRejectedValue(new Error('ETRASH: cancelled, not deleted'));
    permanent.ok = true;
    await expect(deleteEntries([OTHER])).rejects.toThrow('cancelled');
    expect(h.text(OTHER)).toBe('o');
  });
});
