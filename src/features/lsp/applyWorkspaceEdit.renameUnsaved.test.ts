import { describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => {
  const rename = vi.fn(async () => undefined);
  return { rename, dispose: vi.fn(), save: vi.fn(async () => false), fs: { stat: async () => null, rename, mkdir: async () => undefined } };
});

vi.mock('@/app/services', () => ({ platform: () => ({ fs: h.fs }), platformReady: Promise.resolve({ fs: h.fs }) }));
vi.mock('@/features/editor/monaco/loader', () => ({ loadMonaco: async () => ({ editor: { getModel: () => null }, Uri: { parse: (s: string) => s } }) }));
vi.mock('@/features/history/hooks', () => ({ historyHooks: { beforeOperation: async () => undefined } }));
vi.mock('@/features/editor/service/documents', () => ({ disposeDoc: h.dispose, getDoc: () => ({}), getDocState: () => ({ dirty: true }), reloadDoc: async () => undefined }));
vi.mock('@/features/editor/service/EditorService', () => ({ EditorService: { closeTab: async () => true, openFile: async () => undefined } }));
vi.mock('@/features/editor/service/groupsStore', () => ({ findTabGroups: () => [], isPathOpen: () => false }));
vi.mock('@/features/editor/service/saveService', () => ({ saveDoc: h.save }));
vi.mock('@/state/notifications.store', () => ({ notify: vi.fn() }));

import { applyWorkspaceEdit } from './applyWorkspaceEdit';
import type { WorkspaceEdit } from './types';

describe('rename of a document with unsaved changes', () => {
  it('is refused when the save fails or is cancelled, keeping the buffer', async () => {
    const edit = { documentChanges: [{ kind: 'rename', oldUri: 'file:///w/a.cs', newUri: 'file:///w/b.cs' }] } as unknown as WorkspaceEdit;
    const r = await applyWorkspaceEdit(edit);
    expect(h.save).toHaveBeenCalled();
    expect(r.applied).toBe(false);
    expect(h.rename).not.toHaveBeenCalled();
    expect(h.dispose).not.toHaveBeenCalled();
  });
});
