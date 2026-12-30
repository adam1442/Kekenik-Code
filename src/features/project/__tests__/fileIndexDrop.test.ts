/** L-03: dropping many paths from the index in one watcher batch must not scan the whole set once per path. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { disk, ROOT } from './fileIndexHarness';

vi.mock('@/app/services', async () => { const { fakePlatform: p } = await import('./fileIndexHarness'); return { platformReady: Promise.resolve(p) }; });
vi.mock('../workspaceWatcher', async () => {
  const { disk: d } = await import('./fileIndexHarness');
  return { workspaceWatcher: { subscribe: (cb: (b: unknown[]) => void) => { d.listeners.add(cb as never); return () => d.listeners.delete(cb as never); } } };
});
vi.mock('@/state/notifications.store', () => ({ notify: () => {} }));

import { fileIndex } from '../fileIndex';

const tick = async (n = 20): Promise<void> => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };
/** Resolves when the index reports a change (it debounces by 100 ms). */
const changed = (): Promise<void> => new Promise((r) => { const off = fileIndex.onDidChange(() => { off(); r(); }); });
const abs = (rel: string): string => `${ROOT}/${rel}`;
const sorted = (): string[] => [...fileIndex.files()].sort();

beforeEach(() => disk.reset());
afterEach(() => fileIndex.stop());

describe('batch deletes (L-03)', () => {
  it('removes a directory, its descendants and the file itself, but not siblings sharing a name prefix', async () => {
    disk.add(abs('a/x.cs'), abs('a/sub/y.cs'), abs('ab/z.cs'), abs('a.txt'), abs('keep.cs'));
    await fileIndex.start(ROOT);
    const done = changed();
    disk.emit([{ type: 'deleted', path: abs('a') }, { type: 'deleted', path: abs('a.txt') }]);
    await done;
    expect(sorted()).toEqual(['ab/z.cs', 'keep.cs']);
  });

  it('keeps files created after a delete of the same directory in the same batch', async () => {
    disk.add(abs('d/old.cs'), abs('o.cs'));
    await fileIndex.start(ROOT);
    disk.remove(abs('d/old.cs'));
    disk.add(abs('d/new.cs'));
    const done = changed();
    disk.emit([{ type: 'deleted', path: abs('d') }, { type: 'created', path: abs('d/new.cs') }]);
    await done;
    expect(sorted()).toEqual(['d/new.cs', 'o.cs']);
  });

  it('drops the old side of a rename and a later delete of the new side', async () => {
    disk.add(abs('A.cs'), abs('C.cs'), abs('D.cs'));
    await fileIndex.start(ROOT);
    disk.remove(abs('A.cs'), abs('C.cs'));
    disk.add(abs('B.cs'), abs('E.cs'));
    const done = changed();
    disk.emit([
      { type: 'renamed', oldPath: abs('A.cs'), path: abs('B.cs') },
      { type: 'renamed', oldPath: abs('C.cs'), path: abs('E.cs') },
      { type: 'deleted', path: abs('E.cs') },
    ]);
    await done;
    expect(sorted()).toEqual(['B.cs', 'D.cs']);
  });

  it('handles 2 000 deletes in a 100 000-file index without a per-path scan', async () => {
    const DIRS = 2500;
    const PER = 40;
    for (let d = 0; d < DIRS; d++) for (let f = 0; f < PER; f++) disk.files.add(abs(`dir${d}/f${f}.cs`));
    await fileIndex.start(ROOT);
    await new Promise((r) => setTimeout(r, 150)); // let the build's debounced notification pass
    expect(fileIndex.files().length).toBe(DIRS * PER);

    const batch = Array.from({ length: 2000 }, (_, d) => ({ type: 'deleted' as const, path: abs(`dir${d}`) }));
    const t0 = performance.now();
    const done = changed();
    disk.emit(batch);
    await done;
    const ms = performance.now() - t0;
    expect(fileIndex.files().length).toBe((DIRS - 2000) * PER);
    expect(fileIndex.files().every((f) => Number(f.slice(3, f.indexOf('/'))) >= 2000)).toBe(true);
    // The debounce alone is 100 ms; the per-path scan took 3+ seconds here (single pass: well under 300 ms).
    expect(ms).toBeLessThan(1200);
  }, 60_000);
});
