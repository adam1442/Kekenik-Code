/** Shared fakes for the file index tests: an in-memory disk, a gated `listFiles`, and a manual watcher. */
import type { DirEntry, FileStat, FsChange } from '@/platform/types';

export const ROOT = '/w';

export const disk = {
  files: new Set<string>(),
  /** While set, `listFiles` waits for it before yielding anything (simulates a slow initial scan). */
  gate: null as Promise<void> | null,
  listeners: new Set<(b: FsChange[]) => void>(),
  reset(): void {
    this.files = new Set();
    this.gate = null;
    this.listeners = new Set();
  },
  add(...paths: string[]): void { for (const p of paths) this.files.add(p); },
  remove(...paths: string[]): void { for (const p of paths) this.files.delete(p); },
  emit(batch: FsChange[]): void { for (const l of [...this.listeners]) l(batch); },
};

const isDir = (p: string): boolean => { const pre = `${p}/`; for (const f of disk.files) if (f.startsWith(pre)) return true; return false; };

export const fakePlatform = {
  fs: {
    async stat(p: string): Promise<FileStat | null> {
      if (disk.files.has(p)) return { path: p, kind: 'file', size: 1, mtimeMs: 1 };
      return isDir(p) ? { path: p, kind: 'dir', size: 0, mtimeMs: 1 } : null;
    },
    async readDir(p: string): Promise<DirEntry[]> {
      const pre = `${p}/`;
      const names = new Set<string>();
      for (const f of disk.files) if (f.startsWith(pre)) names.add(f.slice(pre.length).split('/')[0]);
      return [...names].map((name) => ({ name, path: `${pre}${name}`, kind: disk.files.has(`${pre}${name}`) ? 'file' : 'dir', size: 0, mtimeMs: 1 }) as DirEntry);
    },
  },
  search: {
    async *listFiles(_root: string, _o: unknown, signal: AbortSignal): AsyncIterable<string[]> {
      const snapshot = [...disk.files];
      if (disk.gate) await disk.gate;
      if (signal.aborted) return;
      yield snapshot;
    },
  },
};
