import { ignoredDirSet } from '@/platform/ignoredDirs';
import { isGeneratedPath } from '../style/analyze';
import type { ProjectIndex } from './projectIndex';

/**
 * Builds the project index incrementally: first a directory walk (cheap), then one file per tick with a time budget, so typing
 * and rendering are never blocked. Paused entirely in Power Save Mode. No worker thread: `CsIndex` parsing is a few ms per
 * file, and a worker would have to copy the whole index back, which costs more than it saves on a 2-core machine.
 */
export interface BuilderDeps {
  root(): string | undefined;
  readDir(path: string): Promise<{ name: string; path: string; kind: 'file' | 'dir' | 'symlink'; size?: number }[]>;
  readText(path: string): Promise<string>;
  powerSave(): boolean;
  /** Test seam. */
  setTimer?(cb: () => void, ms: number): unknown;
  clearTimer?(h: unknown): void;
}

/** The application-wide list of directories that are never scanned (D-01), plus a few that only matter for .NET sources. */
const SKIP_DIRS = ignoredDirSet('packages', 'testresults', '.svn', 'artifacts');
export const MAX_FILES = 4000;
export const MAX_FILE_CHARS = 256_000;
export const MAX_FILE_BYTES = 1_100_000; // 256 k characters are at most ~1 MB of UTF-8
const TICK_MS = 12;
const TICK_BUDGET_MS = 8;
const PAUSE_POLL_MS = 5000;
const MAX_PENDING_DIRS = 20_000;

export class IndexBuilder {
  private queue: string[] = [];
  private timer: unknown = null;
  private running = false;
  private gen = 0;
  done = false;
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
    const dirs = [root];
    let found = 0;
    while (dirs.length && found < MAX_FILES) {
      if (!(await this.active(gen))) return;
      const dir = dirs.shift() as string;
      let entries;
      try { entries = await this.deps.readDir(dir); } catch { continue; }
      if (gen !== this.gen || !this.running) return; // an answer that arrives after stop() must not refill the queue
      for (const e of entries) {
        if (found >= MAX_FILES) break; // the limit holds inside one huge directory too
        // a huge file is never read (it would only be rejected after being loaded into memory)
        if (e.kind === 'dir') { if (dirs.length < MAX_PENDING_DIRS && !SKIP_DIRS.has(e.name.toLowerCase()) && !e.name.startsWith('.')) dirs.push(e.path); }
        else if (e.kind === 'file' && /\.(cs|xaml)$/i.test(e.name) && !isGeneratedPath(e.path) && !(e.size !== undefined && e.size > MAX_FILE_BYTES)) { this.queue.push(e.path); found++; }
      }
      // yield between directories so a huge tree does not hog the event loop
      await this.sleep(0);
      if (gen !== this.gen) return;
    }
    if (gen !== this.gen) return;
    // XAML last: view-model links need the C# declarations, and C# is what completion needs first
    this.queue.sort((a, b) => Number(/\.xaml$/i.test(a)) - Number(/\.xaml$/i.test(b)));
  }

  private schedule(ms: number): void {
    if (!this.running || this.timer) return;
    this.timer = this.set(() => { this.timer = null; void this.tick(); }, ms);
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    if (this.deps.powerSave()) return this.schedule(PAUSE_POLL_MS);
    const gen = this.gen;
    const t0 = Date.now();
    while (this.queue.length && Date.now() - t0 < TICK_BUDGET_MS && gen === this.gen) {
      const path = this.queue.shift() as string;
      try {
        const text = await this.deps.readText(path);
        if (gen !== this.gen) return;
        // Power Save may have been switched on while the file was being read: no analysis now, the file stays queued for later
        if (this.deps.powerSave()) { this.queue.unshift(path); return this.schedule(PAUSE_POLL_MS); }
        if (text.length > MAX_FILE_CHARS || isGeneratedPath(path, text)) continue;
        if (/\.xaml$/i.test(path)) this.index.setXaml(path, text);
        else if (!this.index.setCs(path, text) && this.index.state === 'capped') { this.queue.length = 0; break; }
      } catch { /* unreadable file: skip */ }
    }
    if (!this.running || gen !== this.gen) return;
    if (this.queue.length) this.schedule(TICK_MS);
    else { this.done = true; this.index.markReady(); }
  }
}
