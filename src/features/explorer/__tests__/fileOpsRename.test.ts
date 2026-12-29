import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('../../editor/service/__tests__/fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('@/features/editor/monaco/loader', async () => { const { h } = await import('../../editor/service/__tests__/fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('@/features/editor/monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));
vi.mock('@/features/editor/editorSettings', async (original) => {
  const real = await original<typeof import('@/features/editor/editorSettings')>();
  return { ...real, getEditorSettings: () => ({ ...real.getEditorSettings(), maxLiveModels: 4 }) };
});
vi.mock('@/features/history/hooks', () => ({ historyHooks: { beforeDelete: async () => {}, afterMove: async () => {} } }));
vi.mock('../../project/legacySync', () => ({ syncLegacyProjects: async () => {} }));

import { disposeDoc, docEvents, getDoc, getDocState, listDocs, openDoc, patchDoc } from '@/features/editor/service/documents';
import { EditorService } from '@/features/editor/service/EditorService';
import { allOpenPaths, useGroups } from '@/features/editor/service/groupsStore';
import { saveAll, saveDoc } from '@/features/editor/service/saveService';
import { h, type FakeModel } from '../../editor/service/__tests__/fakes';
import { deleteEntries, moveEntry, renameEntry } from '../fileOps';

const OLD = '/w/dir/old.cs';
const NEW = '/w/dir/new.cs';
const openDirty = async (p: string, text: string): Promise<FakeModel> => {
  await EditorService.openFile(p);
  const model = getDoc(p)!.model as unknown as FakeModel;
  model.setValue(text);
  return model;
};

beforeEach(() => h.external(OLD, 'disk'));
afterEach(() => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  useGroups.setState({ groups: { 1: { id: 1, tabs: [], active: null } }, layout: { kind: 'leaf', groupId: 1 }, focused: 1, mru: [], closed: [] });
  h.reset();
});

describe('rename / move with unsaved changes (C-04)', () => {
  it('Save All after a rename writes the edits to the new file only', async () => {
    const before = await openDirty(OLD, 'edited');
    await renameEntry(OLD, 'new.cs');
    expect(allOpenPaths()).toEqual([NEW]);
    expect(getDoc(OLD)).toBeUndefined();
    expect(before.disposed).toBe(true);
    expect(getDoc(NEW)!.model.getValue()).toBe('edited');
    expect(getDoc(NEW)!.model.uri.toString()).toContain('new.cs');
    expect(getDocState(NEW)).toMatchObject({ path: NEW, dirty: true, external: 'none' });
    expect(await saveAll()).toBe(1);
    expect([...h.disk.keys()]).toEqual([NEW]);
    expect(h.text(NEW)).toBe('edited');
  });

  it('keeps encoding, BOM and line endings, and later edits mark the new document', async () => {
    const model = await openDirty(OLD, 'سلام\nدنیا');
    model.setEOL(1);
    patchDoc(getDoc(OLD)!.key, { encoding: 'utf-16le', bom: true });
    await renameEntry(OLD, 'new.cs');
    expect(getDocState(NEW)).toMatchObject({ encoding: 'utf-16le', bom: true, eol: 'CRLF' });
    expect(getDoc(NEW)!.model.getValue()).toBe('سلام\r\nدنیا');
    expect(await saveDoc(NEW)).toBe(true);
    expect([...h.disk.get(NEW)!.bytes.slice(0, 2)]).toEqual([0xff, 0xfe]);
    (getDoc(NEW)!.model as unknown as FakeModel).setValue('more');
    expect(getDocState(NEW)!.dirty).toBe(true);
  });

  it('a move to another folder carries the dirty document, even one without a tab', async () => {
    (await openDoc(OLD)).model.setValue('edited by a tool');
    await moveEntry(OLD, '/w/other');
    expect(await saveAll({ auto: true })).toBe(1);
    expect([...h.disk.keys()]).toEqual(['/w/other/old.cs']);
    expect(h.text('/w/other/old.cs')).toBe('edited by a tool');
  });

  it('the old document is disposed (journal entry removed) and the new one is announced as dirty (journal entry written)', async () => {
    await openDirty(OLD, 'edited');
    const events: string[] = [];
    const offs = [
      docEvents.disposed.event((k) => events.push(`disposed ${k}`)),
      docEvents.opened.event((d) => events.push(`opened ${d.path}`)),
      docEvents.contentChanged.event((d) => events.push(`changed ${d.path} ${getDocState(d.path)!.dirty}`)),
    ];
    await renameEntry(OLD, 'new.cs');
    offs.forEach((off) => off());
    expect(events).toEqual([`disposed ${OLD}`, `opened ${NEW}`, `changed ${NEW} true`]);
  });

  it('does not replace an unsaved buffer that is already at the target', async () => {
    h.external(NEW, 'n');
    await openDirty(NEW, 'keep me');
    h.disk.delete(NEW); // deleted outside the editor
    await openDirty(OLD, 'edited');
    await expect(renameEntry(OLD, 'new.cs')).rejects.toThrow('unsaved changes');
    expect(getDoc(NEW)!.model.getValue()).toBe('keep me');
    expect(h.text(OLD)).toBe('disk');
  });

  it('a case-only rename keeps the edits', async () => {
    await openDirty('/w/dir/old.cs', 'edited');
    EditorService.renameFile('/w/dir/old.cs', '/w/dir/Old.cs');
    expect(getDoc('/w/dir/Old.cs')!.model.getValue()).toBe('edited');
    expect(getDocState('/w/dir/Old.cs')!.dirty).toBe(true);
    expect(allOpenPaths()).toEqual(['/w/dir/Old.cs']);
  });
});

describe('tabs whose model was unloaded (M-06)', () => {
  const files = Array.from({ length: 10 }, (_, i) => `/w/dir/f${i}.cs`);
  const openAll = async (): Promise<void> => {
    for (const f of files) {
      h.external(f, f);
      await EditorService.openFile(f);
    }
    expect(listDocs()).toHaveLength(4); // the rest of the tabs have no model
  };

  it('renaming the folder moves every tab, loaded or not', async () => {
    await openAll();
    await renameEntry('/w/dir', 'moved');
    const expected = files.map((f) => f.replace('/w/dir/', '/w/moved/'));
    expect(allOpenPaths().sort()).toEqual(expected.sort());
    await EditorService.openFile(expected[0]);
    expect(getDoc(expected[0])!.model.getValue()).toBe(files[0]);
  });

  it('deleting the folder closes every tab, loaded or not', async () => {
    await openAll();
    await deleteEntries(['/w/dir']);
    expect(allOpenPaths()).toEqual([]);
  });
});
