import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeapQueries } from '@/features/profiler/host/heapQueries';
import { useMem } from '@/features/profiler/memory/memStore';
import { cancelTake, loadSnapshots, takeSnapshot } from '@/features/profiler/memory/snapshotService';
import { takeHeapSnapshot, useSnapshot } from '@/features/profiler/session/snapshot';
import { MEM } from '@/features/profiler/strings.mem';
import { useWorkspace } from '@/state/workspace.store';

/** A heap whose `take` waits until the test ends it or it is cancelled. */
function heap() {
  let finish: (v: unknown) => void = () => undefined;
  const take = vi.fn((_pid: number, _p: unknown, o: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    finish = resolve;
    o.signal.addEventListener('abort', () => reject(Object.assign(new Error('cancelled'), { code: 'E_CANCELLED' })));
  }));
  const list = vi.fn(async () => [{ snapshotId: 'x', takenUtc: '2026' }]);
  return { take, list, finish: () => finish({ snapshotId: 'x' }), queries: { take, list } as unknown as HeapQueries };
}

beforeEach(() => { useWorkspace.setState({ root: 'C:/a' }); useMem.getState().reset(); useSnapshot.setState({ busy: false, last: null }); });

describe('one snapshot at a time, whatever page asked for it (N-09)', () => {
  it('refuses a Live page snapshot while the Memory page takes one, and keeps Cancel working', async () => {
    const h = heap();
    const running = takeSnapshot(h.queries, 1);
    const request = vi.fn();
    await expect(takeHeapSnapshot({ request, on: () => () => undefined, hold: () => () => undefined } as never, { sessionsDir: 'd', workspaceKey: 'w' }, 1)).resolves.toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(useMem.getState().taking).not.toBeNull();
    cancelTake();
    await expect(running).resolves.toBeNull();
    expect(useMem.getState().taking).toBeNull();
    expect(useSnapshot.getState().busy).toBe(false);
  });

  it('says why the Memory page cannot take one during a Live page snapshot', async () => {
    useSnapshot.setState({ busy: true });
    const h = heap();
    await expect(takeSnapshot(h.queries, 1)).resolves.toBeNull();
    expect(h.take).not.toHaveBeenCalled();
    expect(useMem.getState().takeError).toBe(MEM.snap.inProgress);
  });

  it('cancels and forgets everything of the old folder on a workspace switch (N-10)', async () => {
    const h = heap();
    await loadSnapshots(h.queries);
    useMem.getState().set({ namespace: 'Old.App' });
    const running = takeSnapshot(h.queries, 1);
    useWorkspace.setState({ root: 'C:/b' });
    await expect(running).resolves.toBeNull();
    expect(useMem.getState()).toMatchObject({ taking: null, namespace: '', snapshots: [], takeError: null });
    await loadSnapshots(h.queries);
    expect(useMem.getState().snapshots).toEqual([]);
  });
});
