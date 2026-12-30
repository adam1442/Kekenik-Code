import type { FsSubset } from '../storage';

/** Tiny in-memory file system for tests (paths are plain strings). */
export function memFs(): FsSubset & { files: Map<string, Uint8Array>; writes: { path: string; atomic?: boolean }[] } {
  const files = new Map<string, Uint8Array>();
  const writes: { path: string; atomic?: boolean }[] = [];
  const entry = (path: string) => ({ name: path.slice(path.lastIndexOf('/') + 1), path, kind: 'file' as const, size: files.get(path)!.length, mtimeMs: 1 });
  return {
    files, writes,
    async readBytes(p) { const b = files.get(p); if (!b) throw new Error(`ENOENT ${p}`); return b; },
    async writeBytes(p, d, o) { writes.push({ path: p, atomic: o?.atomic }); files.set(p, d); },
    async stat(p) { return files.has(p) ? { path: p, kind: 'file', size: files.get(p)!.length, mtimeMs: 1 } : null; },
    async mkdir() { /* implicit */ },
    async rename(a, b) { const d = files.get(a); if (!d) throw new Error('ENOENT'); files.delete(a); files.set(b, d); },
    async copy(a, b) { const d = files.get(a); if (!d) throw new Error('ENOENT'); files.set(b, new Uint8Array(d)); },
    async remove(p) { files.delete(p); },
    async readDir(dir) { return [...files.keys()].filter((k) => k.startsWith(`${dir}/`) && !k.slice(dir.length + 1).includes('/')).map(entry); },
  };
}
