/** M-04: one watcher per folder, and watchers are released when the files they serve are closed. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { useWorkspace } from '@/state/workspace.store';
import { disposeDoc, listDocs, openDoc } from '../documents';
import { ensureWatching, startExternalWatch } from '../externalChanges';
import { h, tick } from './fakes';

const active = new Set<string>();
const watch = vi.fn<(root: string) => Promise<() => void>>();
/** Native watcher that only becomes ready when the test says so. */
let ready: (() => void)[] = [];
let held = false;
let stop: () => void;
const release = async (): Promise<void> => {
  held = false;
  ready.splice(0).forEach((r) => r());
  await tick();
};
const open = async (path: string): Promise<void> => {
  h.external(path, 'x');
  await openDoc(path);
  await tick();
};
const close = async (path: string): Promise<void> => {
  disposeDoc(path);
  await tick();
};

beforeEach(() => {
  active.clear();
  ready = [];
  held = false;
  watch.mockReset().mockImplementation(async (root) => {
    if (held) await new Promise<void>((r) => ready.push(r));
    active.add(root);
    return () => void active.delete(root);
  });
  (h.platform.fs as { watch: unknown }).watch = watch;
  stop = startExternalWatch();
});
afterEach(async () => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  useWorkspace.setState({ root: undefined });
  stop();
  await tick();
  h.reset();
});

describe('file watcher lifecycle (M-04)', () => {
  it('creates one watcher when the same folder is requested twice at once', async () => {
    held = true;
    const both = Promise.all([ensureWatching('/o/a.cs'), ensureWatching('/o/b.cs'), ensureWatching('/o/sub/c.cs')]);
    await tick();
    await release();
    await both;
    expect(watch).toHaveBeenCalledTimes(1);
  });

  it('releases the watcher when the last file of an outside folder is closed', async () => {
    await open('/o/a.cs');
    await open('/o/b.cs');
    await close('/o/a.cs');
    expect([...active]).toEqual(['/o']);
    await close('/o/b.cs');
    expect([...active]).toEqual([]);
    await open('/o/a.cs'); // and watches again next time
    expect([...active]).toEqual(['/o']);
  });

  it('watches the workspace folder itself, not its parent', async () => {
    useWorkspace.setState({ root: '/o/ws' });
    await tick();
    expect([...active]).toEqual(['/o/ws']);
  });

  it('keeps the workspace watcher, but not the one of a parent folder opened from outside', async () => {
    await open('/o/parent.cs');
    useWorkspace.setState({ root: '/o/ws' });
    await tick();
    await close('/o/parent.cs');
    expect([...active]).toEqual(['/o/ws']);
  });

  it('does not leak a watcher that becomes ready after its file was closed, or after shutdown', async () => {
    held = true;
    await open('/o/a.cs');
    await close('/o/a.cs');
    await release();
    expect([...active]).toEqual([]);

    held = true;
    await open('/p/a.cs');
    stop();
    await release();
    expect([...active]).toEqual([]);
  });

  it('can retry after a watcher failed to start', async () => {
    watch.mockRejectedValueOnce(new Error('too many active watchers'));
    await expect(ensureWatching('/o/a.cs')).rejects.toThrow();
    await ensureWatching('/o/a.cs');
    expect([...active]).toEqual(['/o']);
  });
});
