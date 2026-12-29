/** M-07: watcher events that arrive while the initial index is being built must not be dropped. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disk, fakePlatform, ROOT } from './fileIndexHarness';

vi.mock('@/app/services', async () => { const { fakePlatform: p } = await import('./fileIndexHarness'); return { platformReady: Promise.resolve(p) }; });
vi.mock('../workspaceWatcher', async () => {
  const { disk: d } = await import('./fileIndexHarness');
  return { workspaceWatcher: { subscribe: (cb: (b: unknown[]) => void) => { d.listeners.add(cb as never); return () => d.listeners.delete(cb as never); } } };
});
vi.mock('@/state/notifications.store', () => ({ notify: () => {} }));

import { fileIndex } from '../fileIndex';

const tick = async (n = 20): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
void fakePlatform;

beforeEach(() => disk.reset());
afterEach(() => fileIndex.stop());

describe('file index during the initial build (M-07)', () => {
  it('applies a file created while indexing once the build finishes', async () => {
    disk.add(`${ROOT}/A.cs`, `${ROOT}/src/B.cs`);
    let open!: () => void;
    disk.gate = new Promise<void>((r) => { open = r; });
    const started = fileIndex.start(ROOT);
    await tick();
    expect(fileIndex.state).toBe('indexing');

    disk.add(`${ROOT}/src/New.cs`);
    disk.emit([{ type: 'created', path: `${ROOT}/src/New.cs` }]);
    await tick();

    open();
    await started;
    await tick();
    expect(fileIndex.state).toBe('ready');
    expect([...fileIndex.files()].sort()).toEqual(['A.cs', 'src/B.cs', 'src/New.cs']);
  });

  it('keeps the order of queued events: created then deleted leaves nothing', async () => {
    disk.add(`${ROOT}/A.cs`);
    let open!: () => void;
    disk.gate = new Promise<void>((r) => { open = r; });
    const started = fileIndex.start(ROOT);
    await tick();

    disk.add(`${ROOT}/Tmp.cs`);
    disk.emit([{ type: 'created', path: `${ROOT}/Tmp.cs` }]);
    await tick();
    disk.remove(`${ROOT}/Tmp.cs`);
    disk.emit([{ type: 'deleted', path: `${ROOT}/Tmp.cs` }]);
    await tick();

    open();
    await started;
    await tick();
    expect([...fileIndex.files()]).toEqual(['A.cs']);
  });

  it('removes a file the listing saw but that was deleted while indexing', async () => {
    disk.add(`${ROOT}/A.cs`, `${ROOT}/Gone.cs`);
    let open!: () => void;
    disk.gate = new Promise<void>((r) => { open = r; });
    const started = fileIndex.start(ROOT);
    await tick();

    disk.remove(`${ROOT}/Gone.cs`);
    disk.emit([{ type: 'deleted', path: `${ROOT}/Gone.cs` }]);
    await tick();
    open();
    await started;
    await tick();
    expect([...fileIndex.files()]).toEqual(['A.cs']);
  });

  it('still applies events immediately once ready', async () => {
    disk.add(`${ROOT}/A.cs`);
    await fileIndex.start(ROOT);
    disk.add(`${ROOT}/B.cs`);
    disk.emit([{ type: 'created', path: `${ROOT}/B.cs` }]);
    await tick();
    expect([...fileIndex.files()].sort()).toEqual(['A.cs', 'B.cs']);
  });

  it('discards queued events when the workspace is closed', async () => {
    disk.add(`${ROOT}/A.cs`);
    let open!: () => void;
    disk.gate = new Promise<void>((r) => { open = r; });
    const first = fileIndex.start(ROOT);
    await tick();
    disk.add(`${ROOT}/Stale.cs`);
    disk.emit([{ type: 'created', path: `${ROOT}/Stale.cs` }]);
    await tick();
    fileIndex.stop();
    disk.remove(`${ROOT}/Stale.cs`);
    disk.gate = null;
    open();
    await first;
    await fileIndex.start(ROOT);
    await tick();
    expect([...fileIndex.files()]).toEqual(['A.cs']);
  });
});
