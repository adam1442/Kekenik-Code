/** H-01: tools that save by renaming a temporary file over the original must not leave the open buffer stale. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import type { FsChange } from '@/platform/types';
import { disposeDoc, getDoc, getDocState, listDocs, openDoc } from '../documents';
import { startExternalWatch } from '../externalChanges';
import { saveDoc } from '../saveService';
import { h, tick, type FakeModel } from './fakes';

const P = '/w/A.cs';
let emit: (batch: FsChange[]) => void;
let stop: () => void;
const send = async (...batch: FsChange[]): Promise<void> => {
  emit(batch);
  await tick();
};
const open = async (): Promise<FakeModel> => {
  h.external(P, 'base');
  const model = (await openDoc(P)).model as unknown as FakeModel;
  await tick();
  return model;
};
/** `echo x > A.cs.tmp && move /Y A.cs.tmp A.cs` */
const atomicSave = async (text: string): Promise<void> => {
  h.external(`${P}.tmp`, text);
  await h.platform.fs.rename(`${P}.tmp`, P);
};
const renamed = (oldPath: string, path: string): FsChange => ({ type: 'renamed', oldPath, path });

beforeEach(() => {
  (h.platform.fs as { watch: unknown }).watch = async (_root: string, onChange: (batch: FsChange[]) => void) => {
    emit = onChange;
    return () => {};
  };
  stop = startExternalWatch();
});
afterEach(async () => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  stop();
  await tick();
  h.reset();
});

describe('atomic saves by other tools (H-01)', () => {
  it('reloads a clean document when a temporary file is renamed over it', async () => {
    const model = await open();
    await atomicSave('new');
    await send(renamed(`${P}.tmp`, P));
    expect(model.getValue()).toBe('new');
    expect(getDocState(P)).toMatchObject({ external: 'none', dirty: false });
  });

  it('marks a dirty document as changed and keeps the buffer', async () => {
    const model = await open();
    model.setValue('mine');
    await atomicSave('theirs');
    await send(renamed(`${P}.tmp`, P));
    expect(model.getValue()).toBe('mine');
    expect(getDocState(P)?.external).toBe('changed');
  });

  it('recovers from “original renamed to a backup, then replaced” in one batch or two', async () => {
    const model = await open();
    await h.platform.fs.rename(P, `${P}.bak`);
    await send(renamed(P, `${P}.bak`));
    expect(getDocState(P)?.external).toBe('deleted');
    await atomicSave('new');
    await send(renamed(`${P}.tmp`, P));
    expect(getDocState(P)?.external).toBe('none');
    expect(model.getValue()).toBe('new');
  });

  it('is not marked deleted when the batch lists the replacement before the backup rename', async () => {
    const model = await open();
    await h.platform.fs.rename(P, `${P}.bak`);
    await atomicSave('new');
    await send(renamed(`${P}.tmp`, P), renamed(P, `${P}.bak`));
    expect(getDocState(P)?.external).toBe('none');
    expect(model.getValue()).toBe('new');
  });

  it('clears “deleted” on a dirty buffer when the very same file is renamed back', async () => {
    const model = await open();
    model.setValue('mine');
    await h.platform.fs.rename(P, `${P}.bak`);
    await send(renamed(P, `${P}.bak`));
    await h.platform.fs.rename(`${P}.bak`, P);
    await send(renamed(`${P}.bak`, P));
    expect(getDocState(P)?.external).toBe('none');
    expect(getDoc(P)?.model.getValue()).toBe('mine');
  });

  it('still reports a file that was renamed away', async () => {
    await open();
    await h.platform.fs.rename(P, '/w/B.cs');
    await send(renamed(P, '/w/B.cs'));
    expect(getDocState(P)?.external).toBe('deleted');
  });

  it('does not trust a late “deleted” event for a file that is on disk (save through a temporary file)', async () => {
    const model = await open();
    model.setValue('mine');
    expect(await saveDoc(P)).toBe(true);
    expect(getDocState(P)).toMatchObject({ external: 'none', dirty: false });
    // The watcher reports the remove half of the atomic replace after the save is complete.
    await send({ type: 'deleted', path: P });
    expect(getDocState(P)?.external).toBe('none');
    expect(model.getValue()).toBe('mine');
    expect(h.text(P)).toBe('mine');
  });

  it('keeps a dirty buffer unflagged when “deleted” arrives for a file that is still there', async () => {
    const model = await open();
    model.setValue('typing');
    await send({ type: 'deleted', path: P });
    expect(getDocState(P)?.external).toBe('none');
    expect(model.getValue()).toBe('typing');
  });

  it('still reports a file that is really gone', async () => {
    await open();
    await h.platform.fs.remove(P);
    await send({ type: 'deleted', path: P });
    expect(getDocState(P)?.external).toBe('deleted');
  });
});
