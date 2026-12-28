import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FsChange } from '@/platform/types';
import type { LspClient } from './LspClient';

const files = new Set<string>();
let emit: (batch: FsChange[]) => void = () => undefined;
const fs = {
  async readDir(dir: string) {
    const out = new Map<string, { name: string; path: string; kind: 'file' | 'dir' }>();
    for (const f of files) {
      if (!f.startsWith(`${dir}/`)) continue;
      const [name, ...rest] = f.slice(dir.length + 1).split('/');
      out.set(name, { name, path: `${dir}/${name}`, kind: rest.length ? 'dir' : 'file' });
    }
    return [...out.values()];
  },
  async stat(path: string) {
    return files.has(path) ? { kind: 'file' } : { kind: 'dir' };
  },
  async watch(_root: string, cb: (batch: FsChange[]) => void) {
    emit = cb;
    return () => undefined;
  },
};
vi.mock('@/app/services', () => ({ platformReady: Promise.resolve({ fs }) }));

const { startFileWatcher } = await import('./watchers');

describe('LSP file watcher', () => {
  const notify = vi.fn();
  const announce = vi.fn((_added: string[], send: () => void) => send());
  const tmp = '/w/.B.cs.kk1-2.tmp';
  const sent = (): [string, number][] => notify.mock.calls.flatMap((c) => c[1].changes.map((x: { uri: string; type: number }) => [x.uri, x.type]));

  beforeEach(async () => {
    vi.useFakeTimers();
    files.clear();
    files.add('/w/App.csproj').add('/w/A.cs');
    notify.mockClear();
    announce.mockClear();
    await startFileWatcher({ notify } as unknown as LspClient, '/w', { reloadProjects: true, announce });
    await vi.advanceTimersByTimeAsync(10);
  });
  afterEach(() => vi.useRealTimers());

  it('reports a new file as created, reloads its project and announces it', async () => {
    files.add('/w/B.cs');
    emit([{ type: 'created', path: tmp }, { type: 'renamed', path: '/w/B.cs', oldPath: tmp }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toEqual([['file:///w/B.cs', 1], ['file:///w/App.csproj', 2]]);
    expect(announce).toHaveBeenCalledWith(['/w/B.cs'], expect.any(Function));
  });

  it('reports an atomic save of an existing file as changed only', async () => {
    emit([{ type: 'renamed', path: '/w/A.cs', oldPath: tmp }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toEqual([['file:///w/A.cs', 2]]);
    expect(announce).not.toHaveBeenCalled();
  });

  it('reports the files of a deleted folder', async () => {
    files.add('/w/sub/C.cs');
    emit([{ type: 'created', path: '/w/sub' }]);
    await vi.advanceTimersByTimeAsync(200);
    notify.mockClear();
    emit([{ type: 'deleted', path: '/w/sub' }]);
    await vi.advanceTimersByTimeAsync(200);
    expect(sent()).toContainEqual(['file:///w/sub/C.cs', 3]);
  });
});
