import type { FileSystemService } from '@/platform/types';

/**
 * Persistence for Smart Completion statistics under `<data>/smartcomplete/`.
 *  - only counters are stored, never code text (completion items are stored as 32-bit hashes);
 *  - every file is a versioned envelope with a checksum, written atomically with a `.bak` of the previous good copy;
 *  - a corrupt / unreadable file is quarantined (`*.corrupt-<time>`), the backup is tried, otherwise the caller starts empty.
 */
export const SCHEMA_VERSION = 1;
export type FsSubset = Pick<FileSystemService, 'readBytes' | 'writeBytes' | 'stat' | 'mkdir' | 'rename' | 'copy' | 'remove' | 'readDir'>;

export interface Envelope<T> { schema: number; kind: string; savedAt: number; sum: string; data: T }
export type LoadState = 'ok' | 'missing' | 'recovered-from-backup' | 'reset-corrupt' | 'newer-schema' | 'io-error';
export interface LoadResult<T> { data: T | null; state: LoadState }

export function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

const join = (a: string, b: string): string => `${a.replace(/[\\/]+$/, '')}/${b}`;
const enc = new TextEncoder();
const dec = new TextDecoder();

export class SmartStorage {
  constructor(private readonly fs: FsSubset, readonly dir: string, private readonly now: () => number = Date.now) {}

  path(name: string): string { return join(this.dir, name); }

  private async ensureDir(name: string): Promise<void> {
    const p = this.path(name);
    const parent = p.slice(0, p.lastIndexOf('/'));
    await this.fs.mkdir(parent, true);
  }

  private parse<T>(bytes: Uint8Array, kind: string): { ok: true; env: Envelope<T> } | { ok: false; newer: boolean } {
    try {
      const env = JSON.parse(dec.decode(bytes)) as Envelope<T>;
      if (!env || typeof env !== 'object' || typeof env.schema !== 'number' || env.kind !== kind) return { ok: false, newer: false };
      if (env.schema > SCHEMA_VERSION) return { ok: false, newer: true };
      if (env.sum !== fnv1a(JSON.stringify(env.data))) return { ok: false, newer: false };
      return { ok: true, env };
    } catch {
      return { ok: false, newer: false };
    }
  }

  /** `validate` must return a sanitized value or null (null = unusable). */
  async load<T>(name: string, kind: string, validate: (raw: unknown) => T | null): Promise<LoadResult<T>> {
    const main = this.path(name);
    let existed = false;
    try {
      if (await this.fs.stat(main)) {
        existed = true;
        const r = this.parse<unknown>(await this.fs.readBytes(main), kind);
        if (r.ok) {
          const v = validate(r.env.data);
          if (v !== null) return { data: v, state: 'ok' };
        } else if (r.newer) return { data: null, state: 'newer-schema' }; // written by a newer app: do not touch it
      }
    } catch {
      return { data: null, state: 'io-error' };
    }
    try {
      const bak = `${main}.bak`;
      if (await this.fs.stat(bak)) {
        const r = this.parse<unknown>(await this.fs.readBytes(bak), kind);
        if (r.ok) {
          const v = validate(r.env.data);
          if (v !== null) {
            if (existed) await this.quarantine(main);
            return { data: v, state: 'recovered-from-backup' };
          }
        }
      }
    } catch { /* fall through */ }
    if (existed) {
      await this.quarantine(main);
      return { data: null, state: 'reset-corrupt' };
    }
    return { data: null, state: 'missing' };
  }

  private async quarantine(path: string): Promise<void> {
    try {
      await this.fs.rename(path, `${path}.corrupt-${this.now()}`);
      // keep at most two quarantined copies
      const dir = path.slice(0, path.lastIndexOf('/'));
      const base = path.slice(path.lastIndexOf('/') + 1);
      const old = (await this.fs.readDir(dir)).filter((e) => e.name.startsWith(`${base}.corrupt-`)).sort((a, b) => a.name.localeCompare(b.name));
      for (const e of old.slice(0, Math.max(0, old.length - 2))) await this.fs.remove(e.path).catch(() => undefined);
    } catch { /* best effort */ }
  }

  async save<T>(name: string, kind: string, data: T): Promise<void> {
    await this.ensureDir(name);
    const main = this.path(name);
    const env: Envelope<T> = { schema: SCHEMA_VERSION, kind, savedAt: this.now(), sum: fnv1a(JSON.stringify(data)), data };
    try {
      if (await this.fs.stat(main)) {
        // Only promote the current file to .bak when it is itself valid; a corrupt main must not overwrite a good backup.
        const cur = this.parse<unknown>(await this.fs.readBytes(main), kind);
        if (cur.ok) await this.fs.copy(main, `${main}.bak`);
      }
    } catch { /* backup is best effort */ }
    await this.fs.writeBytes(main, enc.encode(JSON.stringify(env)), { atomic: true });
  }

  async remove(name: string): Promise<void> {
    for (const p of [this.path(name), `${this.path(name)}.bak`]) { try { if (await this.fs.stat(p)) await this.fs.remove(p); } catch { /* ignore */ } }
  }

  /** Keeps the `keep` most recently modified `.json` files of a sub folder. */
  async prune(sub: string, keep: number): Promise<void> {
    try {
      const files = (await this.fs.readDir(this.path(sub))).filter((e) => e.kind === 'file' && e.name.endsWith('.json')).sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const e of files.slice(keep)) { await this.fs.remove(e.path).catch(() => undefined); await this.fs.remove(`${e.path}.bak`).catch(() => undefined); }
    } catch { /* best effort */ }
  }

  async list(sub: string): Promise<string[]> {
    try { return (await this.fs.readDir(this.path(sub))).filter((e) => e.kind === 'file' && e.name.endsWith('.json')).map((e) => `${sub}/${e.name}`); } catch { return []; }
  }
}

export const projectKey = (root: string): string => fnv1a(root.replace(/\\/g, '/').toLowerCase().replace(/\/+$/, ''));
