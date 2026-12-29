/** H-02: after the native watcher dropped events, every open file below the watched folder is checked again. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ overflow: [] as (() => void)[] }));

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));
vi.mock('@/platform/tauri/core', () => ({
  EventRouter: class {
    constructor(private event: string) {}
    async add(_id: string, cb: (p: unknown) => void) {
      if (this.event === 'fs://overflow') native.overflow.push(() => cb({}));
      return () => {};
    }
  },
  invoke: async () => {},
  newId: () => 'w1',
  toFsError: (e: unknown) => e,
}));

import { TauriFs } from '@/platform/tauri/fs';
import { useWorkspace } from '@/state/workspace.store';
import { disposeDoc, getDocState, keepBuffer, listDocs, openDoc } from '../documents';
import { startExternalWatch } from '../externalChanges';
import { h, tick, type FakeModel } from './fakes';

let stop: () => void;
const open = async (path: string): Promise<FakeModel> => {
  h.external(path, 'base');
  const model = (await openDoc(path)).model as unknown as FakeModel;
  await tick();
  return model;
};
const overflow = async (): Promise<void> => {
  native.overflow.forEach((f) => f());
  await tick(30);
};

beforeEach(() => {
  native.overflow = [];
  const fs = new TauriFs();
  (h.platform.fs as { watch: unknown }).watch = fs.watch.bind(fs);
  useWorkspace.setState({ root: '/w' });
  stop = startExternalWatch();
});
afterEach(async () => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  stop();
  useWorkspace.setState({ root: undefined });
  await tick();
  h.reset();
});

describe('watcher overflow (H-02)', () => {
  it('reloads, flags or marks every open tab below the root', async () => {
    const clean = await open('/w/src/clean.cs');
    const dirty = await open('/w/dirty.cs');
    await open('/w/gone.cs');
    const same = await open('/w/same.cs');
    dirty.setValue('mine');
    // a big branch switch: the watcher reports nothing but the overflow
    h.external('/w/src/clean.cs', 'other branch');
    h.external('/w/dirty.cs', 'other branch');
    h.disk.delete('/w/gone.cs');
    await overflow();
    expect(clean.getValue()).toBe('other branch');
    expect(getDocState('/w/src/clean.cs')?.external).toBe('none');
    expect(dirty.getValue()).toBe('mine');
    expect(getDocState('/w/dirty.cs')?.external).toBe('changed');
    expect(getDocState('/w/gone.cs')?.external).toBe('deleted');
    expect(same.getVersionId()).toBe(1);
    expect(getDocState('/w/same.cs')?.external).toBe('none');
  });

  it('does not bring “deleted” back for a deleted file the user chose to keep', async () => {
    await open('/w/kept.cs');
    h.disk.delete('/w/kept.cs');
    await keepBuffer('/w/kept.cs');
    await overflow();
    expect(getDocState('/w/kept.cs')?.external).toBe('none');
  });
});
