import { useWorkspace } from '@/state/workspace.store';
import type { HeapQueries } from '../host/heapQueries';
import type { SnapshotInfo, SnapshotProgressEvent } from '../host/protocol';
import { describeError } from '../model/errors';
import { isCancelled } from '../cpu/asyncUtil';
import { useSnapshot } from '../session/snapshot';
import { MEM } from '../strings.mem';
import { UI } from '../strings.ui';
import { useMem } from './memStore';

/** Lives outside React: leaving the Memory page keeps the snapshot in flight and its Cancel button working. */
let controller: AbortController | null = null;
/** The folder each `HeapQueries` was made for: its late answers must not fill the store of another one. */
const owners = new WeakMap<HeapQueries, string | undefined>();

function ownerOf(heap: HeapQueries): string | undefined {
  if (!owners.has(heap)) owners.set(heap, useWorkspace.getState().root);
  return owners.get(heap);
}

// Snapshots, selections and filters belong to one folder.
useWorkspace.subscribe((s, p) => {
  if (s.root === p.root) return;
  controller?.abort();
  controller = null;
  useMem.getState().reset();
});

export async function loadSnapshots(heap: HeapQueries): Promise<void> {
  const owner = ownerOf(heap);
  const current = (): boolean => useWorkspace.getState().root === owner;
  if (!current()) return;
  try {
    const list = await heap.list();
    if (current()) useMem.getState().setSnapshots(list);
  } catch (e) {
    if (current() && !isCancelled(e)) useMem.setState({ loaded: true, takeError: friendly(e) });
  }
}

const friendly = (e: unknown): string => { const f = describeError(e); return `${f.message} ${f.hint}`.trim(); };

/** Takes one snapshot of `pid`; progress goes to the store. Resolves `null` when cancelled or failed (the store has the reason). */
export async function takeSnapshot(heap: HeapQueries, pid: number, o: { sessionId?: string | null; name?: string } = {}): Promise<SnapshotInfo | null> {
  if (useMem.getState().taking) return null;
  // `useSnapshot` is the one lock: the Live page takes snapshots through it too.
  if (useSnapshot.getState().busy) { useMem.setState({ takeError: MEM.snap.inProgress }); return null; }
  ownerOf(heap);
  const mine = (controller = new AbortController());
  useSnapshot.setState({ busy: true, phase: UI.live.snapshotBusy, percent: null, error: null });
  useMem.setState({ taking: { phase: null, percent: null, objects: 0 }, takeError: null });
  try {
    const info = await heap.take(
      pid,
      { collectFirst: useMem.getState().collectFirst, name: o.name ?? null, sessionId: o.sessionId ?? null },
      { signal: mine.signal, onProgress: (p: SnapshotProgressEvent) => {
        useSnapshot.setState({ phase: p.phase, percent: p.percent });
        if (!mine.signal.aborted) useMem.setState({ taking: { phase: p.phase, percent: p.percent, objects: p.objects } });
      } },
    );
    await loadSnapshots(heap);
    return info;
  } catch (e) {
    if (!mine.signal.aborted && !isCancelled(e)) useMem.setState({ takeError: friendly(e) });
    return null;
  } finally {
    useSnapshot.setState({ busy: false, phase: null, percent: null });
    if (controller === mine) { controller = null; useMem.setState({ taking: null }); }
  }
}

export function cancelTake(): void { controller?.abort(); }

export async function removeSnapshot(heap: HeapQueries, id: string): Promise<void> {
  try { await heap.remove(id); } catch (e) { useMem.setState({ takeError: friendly(e) }); }
  await loadSnapshots(heap);
}

export async function renameSnapshot(heap: HeapQueries, id: string, name: string): Promise<void> {
  try { await heap.rename(id, name.trim()); } catch (e) { useMem.setState({ takeError: friendly(e) }); }
  await loadSnapshots(heap);
}
