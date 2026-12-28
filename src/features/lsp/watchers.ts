import { platformReady } from '@/app/services';
import { dirname, isUnder, join, normalizeKey, relative, toFileUri } from '@/platform/path';
import type { FileSystemService, FsChange } from '@/platform/types';
import type { LspClient } from './LspClient';

const IGNORED = /(^|\/)(bin|obj|\.git|node_modules|\.vs|\.idea)(\/|$)/;
/** Temp files of the atomic save (`fs.rs` `write_atomic`): never of interest to the server. */
const SAVE_TEMP = /\.kk\d+-\d+\.tmp$/;
const SOURCE = /\.(cs|razor|cshtml)$/i;
const MAX_KNOWN = 100_000;
const MAX_DEPTH = 24;

export interface WatcherOptions {
  /** Send a change for the owning .csproj when a source file is added, so the server reloads that project. */
  reloadProjects?: boolean;
  /** Wraps the notification for added source files (re-opens those already open in the editor). */
  announce?: (added: string[], send: () => void) => void;
}

async function listSources(fs: FileSystemService, root: string, dir: string, out: string[], depth = 0): Promise<void> {
  if (depth > MAX_DEPTH || out.length >= MAX_KNOWN) return;
  const entries = await fs.readDir(dir).catch(() => []);
  for (const e of entries) {
    if (IGNORED.test(relative(root, e.path))) continue;
    if (e.kind === 'dir') await listSources(fs, root, e.path, out, depth + 1);
    else if (SOURCE.test(e.name)) out.push(e.path);
  }
}

/** The nearest .csproj at or above the file's folder, not above the workspace root. */
async function owningProject(fs: FileSystemService, root: string, file: string): Promise<string | null> {
  let dir = dirname(file);
  for (let i = 0; i < MAX_DEPTH && isUnder(root, dir, true); i++) {
    const hit = (await fs.readDir(dir).catch(() => [])).find((e) => e.kind === 'file' && /\.csproj$/i.test(e.name));
    if (hit) return join(dir, hit.name);
    const up = dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return null;
}

/**
 * FS watcher → batched `workspace/didChangeWatchedFiles` (1 created, 2 changed, 3 deleted), ignoring bin/obj/.git.
 * Source files are tracked, because an atomic save looks like a rename onto the file: only a file that did not exist
 * before is reported as created.
 */
export async function startFileWatcher(client: LspClient, root: string, options: WatcherOptions = {}): Promise<() => void> {
  const fs = (await platformReady).fs;
  const known = new Map<string, string>(); // key → path
  const queued: FsChange[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;
  let scanned = false;

  const flush = async (): Promise<void> => {
    const batch = queued.splice(0);
    const pending = new Map<string, number>();
    const added = new Set<string>();
    const remove = (path: string): void => {
      const key = normalizeKey(path);
      known.delete(key);
      added.delete(path);
      pending.set(path, 3);
      // A deleted or moved folder reports only itself.
      for (const [k, p] of known) {
        if (!k.startsWith(`${key}/`)) continue;
        known.delete(k);
        pending.set(p, 3);
      }
    };
    const put = (path: string): void => {
      const key = normalizeKey(path);
      if (SOURCE.test(path) && !known.has(key)) {
        known.set(key, path);
        added.add(path);
        pending.set(path, 1);
      } else pending.set(path, SOURCE.test(path) ? 2 : 1);
    };
    for (const c of batch) {
      if (IGNORED.test(relative(root, c.path)) || SAVE_TEMP.test(c.path)) continue;
      if (c.type === 'deleted') {
        remove(c.path);
        continue;
      }
      if (c.type === 'renamed' && c.oldPath && !SAVE_TEMP.test(c.oldPath)) remove(c.oldPath);
      if (c.type === 'modified') {
        if (SOURCE.test(c.path) && !known.has(normalizeKey(c.path))) put(c.path);
        else pending.set(c.path, 2);
        continue;
      }
      if ((await fs.stat(c.path).catch(() => null))?.kind === 'dir') {
        const inside: string[] = [];
        await listSources(fs, root, c.path, inside);
        inside.forEach(put);
      } else put(c.path);
    }
    if (stopped || !pending.size) return;
    if (options.reloadProjects) {
      for (const file of added) {
        const project = await owningProject(fs, root, file);
        if (project && !pending.has(project)) pending.set(project, 2);
      }
    }
    const changes = Array.from(pending, ([path, type]) => ({ uri: toFileUri(path), type }));
    const send = (): void => client.notify('workspace/didChangeWatchedFiles', { changes });
    if (added.size && options.announce) options.announce([...added], send);
    else send();
  };

  const schedule = (): void => {
    if (!scanned || timer || !queued.length) return;
    timer = setTimeout(() => {
      timer = null;
      chain = chain.then(flush).catch((e) => console.error('[lsp.watch]', e));
    }, 120);
  };

  // Subscribe first and scan after, so nothing created during the scan is missed.
  const off = await fs.watch(root, (batch: FsChange[]) => {
    queued.push(...batch);
    schedule();
  });
  // Not awaited: a large workspace must not delay the server start. Changes stay queued until the scan is done.
  void (async () => {
    const existing: string[] = [];
    await listSources(fs, root, root, existing);
    // A file created while scanning may be in the list, but the server has not been told: leave it unknown.
    const fresh = new Set(queued.filter((c) => c.type === 'created' || c.type === 'renamed').map((c) => normalizeKey(c.path)));
    for (const p of existing) if (!fresh.has(normalizeKey(p))) known.set(normalizeKey(p), p);
    scanned = true;
    schedule();
  })();

  return () => {
    stopped = true;
    off();
    if (timer) clearTimeout(timer);
  };
}
