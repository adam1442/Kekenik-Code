import { ignoredDirSet } from '@/platform/ignoredDirs';
import { isGeneratedPath } from '../style/analyze';
import { isTooBroadRoot, NORMAL_LIMITS, type ScanLimits } from './limits';
import { parseFile, type Parsed } from './parseFile';
import type { ProjectIndex } from './projectIndex';

/**
 * Builds the project index incrementally: first a directory walk (cheap), then file by file. Parsing runs where `deps.parse`
 * puts it (a Web Worker in the app); this thread only reads, hands over and merges, and yields after a few ms of its own work.
 * Paused in Power Save Mode and while the user types; bounded by `deps.limits` and the real heap (`deps.memoryExceeded`).
 */
export interface BuilderDeps {
  root(): string | undefined;
  readDir(path: string): Promise<{ name: string; path: string; kind: 'file' | 'dir' | 'symlink'; size?: number }[]>;
  readText(path: string): Promise<string>;
  powerSave(): boolean;
  /** Default: on this thread. */
  parse?(path: string, text: string): Promise<Parsed>;
  limits?: ScanLimits;
  memoryExceeded?(): boolean;
  /** The user is typing: wait. */
  busy?(): boolean;
  onProgress?(done: number, total: number): void;
  onEnd?(limit: ScanLimit | null): void;
  /** Test seam. */
  setTimer?(cb: () => void, ms: number): unknown;
  clearTimer?(h: unknown): void;
}

/** The application-wide list of directories that are never scanned (D-01), plus a few that only matter for .NET sources. */
const SKIP_DIRS = ignoredDirSet('packages', 'testresults', '.svn', 'artifacts');
export type ScanLimit = 'files' | 'bytes' | 'folders' | 'memory' | 'root';
export const MAX_FILES = NORMAL_LIMITS.maxFiles;
export const MAX_FILE_CHARS = 256_000;
export const MAX_FILE_BYTES = 1_100_000; // 256 k characters are at most ~1 MB of UTF-8
const TICK_MS = 12;
const TICK_BUDGET_MS = 8;
const TICK_MAX_ELAPSED_MS = 100;
const TYPING_POLL_MS = 500;
const MAX_FILES_PER_TICK = 16;
const PAUSE_POLL_MS = 5000;
const MAX_PENDING_DIRS = 20_000;

export class IndexBuilder {
  private queue: string[] = [];
  private timer: unknown = null;
  private running = false;
  private gen = 0;
  done = false;
  limit: ScanLimit | null = null;
  private processed = 0;
  private total = 0;
  constructor(private readonly index: ProjectIndex, private readonly deps: BuilderDeps) {}

  /** Timers of the directory walk (yields and Power Save waits): tracked so `stop()` can cancel them. */
  private sleepers = new Set<{ handle: unknown; wake(): void }>();

  resources(): { timers: number; queued: number } { return { timers: (this.timer ? 1 : 0) + this.sleepers.size, queued: this.queue.length }; }
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const entry = { handle: null as unknown, wake: resolve };
      entry.handle = this.set(() => { this.sleepers.delete(entry); resolve(); }, ms);
      this.sleepers.add(entry);
    });
  }
  /** Power Save is a pause (not a shutdown): nothing is read or analysed until it ends or the builder is stopped. Returns false when stopped meanwhile. */
  private async active(gen: number): Promise<boolean> {
    while (gen === this.gen && this.deps.powerSave()) await this.sleep(PAUSE_POLL_MS);
    return gen === this.gen && this.running;
  }
  private set(cb: () => void, ms: number): unknown { return (this.deps.setTimer ?? setTimeout)(cb, ms); }
  private clear(h: unknown): void { (this.deps.clearTimer ?? ((x) => clearTimeout(x as never)))(h); }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.done = false;
    this.limit = null;
    this.processed = this.total = 0;
    const gen = ++this.gen;
    void this.walk(gen).then(() => { if (gen === this.gen) this.schedule(0); });
  }

  stop(): void {
    this.running = false;
    this.gen++;
    if (this.timer) this.clear(this.timer);
    this.timer = null;
    for (const e of [...this.sleepers]) { this.clear(e.handle); e.wake(); } // the walk wakes up, sees the new generation and ends
    this.sleepers.clear();
    this.queue.length = 0;
  }

  private async walk(gen: number): Promise<void> {
    const root = this.deps.root();
    if (!root) return;
    if (isTooBroadRoot(root)) { this.limit = 'root'; return; }
    const limits = this.deps.limits ?? NORMAL_LIMITS;
    const dirs = [root];
    let found = 0, bytes = 0, listed = 0;
    while (dirs.length && !this.limit) {
      if (!(await this.active(gen))) return;
      if (++listed > limits.maxDirs) { this.limit = 'folders'; break; }
      const dir = dirs.shift() as string;
      let entries;
      try { entries = await this.deps.readDir(dir); } catch { continue; }
      if (gen !== this.gen || !this.running) return; // an answer that arrives after stop() must not refill the queue
      for (const e of entries) {
        if (e.kind === 'dir') { if (dirs.length < MAX_PENDING_DIRS && !SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith('.')) dirs.push(e.path); continue; }
        // a huge file is never read (it would only be rejected after being loaded into memory)
        if (e.kind !== 'file' || !/\.(cs|xaml)$/i.test(e.name) || isGeneratedPath(e.path) || (e.size !== undefined && e.size > MAX_FILE_BYTES)) continue;
        // the limits hold inside one huge directory too
        if (found >= limits.maxFiles) { this.limit = 'files'; break; }
        if (bytes + (e.size ?? 0) > limits.maxTotalBytes) { this.limit = 'bytes'; break; }
        bytes += e.size ?? 0;
        found++;
        this.queue.push(e.path);
      }
      // yield between directories so a huge tree does not hog the event loop
      await this.sleep(0);
      if (gen !== this.gen) return;
    }
    if (gen !== this.gen) return;
    // XAML last: view-model links need the C# declarations, and C# is what completion needs first
    this.queue.sort((a, b) => Number(/\.xaml$/i.test(a)) - Number(/\.xaml$/i.test(b)));
    this.total = this.queue.length;
    this.deps.onProgress?.(0, this.total);
  }

  private schedule(ms: number): void {
    if (!this.running || this.timer) return;
    this.timer = this.set(() => { this.timer = null; void this.tick(); }, ms);
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    if (this.deps.powerSave()) return this.schedule(PAUSE_POLL_MS);
    if (this.deps.busy?.()) return this.schedule(TYPING_POLL_MS);
    const gen = this.gen;
    const now = (): number => performance.now();
    const t0 = now();
    let own = 0; // time spent on this thread, not waiting for the disk or the worker
    let taken = 0;
    while (this.queue.length && taken++ < MAX_FILES_PER_TICK && own < TICK_BUDGET_MS && now() - t0 < TICK_MAX_ELAPSED_MS && gen === this.gen) {
      if (this.deps.memoryExceeded?.()) { this.limit = 'memory'; this.queue.length = 0; break; }
      const path = this.queue.shift() as string;
      try {
        const text = await this.deps.readText(path);
        if (gen !== this.gen) return;
        // Power Save may have been switched on while the file was being read: no analysis now, the file stays queued for later
        if (this.deps.powerSave()) { this.queue.unshift(path); return this.schedule(PAUSE_POLL_MS); }
        this.processed++;
        let t = now();
        if (text.length > MAX_FILE_CHARS || isGeneratedPath(path, text)) continue;
        const pending = this.deps.parse ? this.deps.parse(path, text) : Promise.resolve(parseFile(path, text));
        own += now() - t;
        const parsed = await pending;
        if (gen !== this.gen) return;
        t = now();
        const applied = this.index.apply(parsed);
        own += now() - t;
        if (!applied && this.index.state === 'capped') { this.limit = 'memory'; this.queue.length = 0; break; }
      } catch { /* unreadable or unparsable file: skip */ }
    }
    if (!this.running || gen !== this.gen) return;
    this.deps.onProgress?.(this.processed, this.total);
    if (this.queue.length) this.schedule(TICK_MS);
    else {
      this.done = true;
      if (this.limit) this.index.state = 'capped';
      this.index.markReady();
      this.deps.onEnd?.(this.limit);
    }
  }
}
