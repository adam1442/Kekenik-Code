/**
 * Crash-loop guard of the project scan. A flag file is written (and awaited) BEFORE the scan starts and removed after it ended
 * and the app stayed alive for a while. A flag that is still there at the next start means the WebView died in between (hang,
 * out of memory, renderer crash): the caller switches project indexing off. A normal close / reload in the middle of a scan
 * fires `beforeunload`, which leaves a synchronous "clean exit" mark for that run, so it is not mistaken for a crash.
 */
export const GUARD_FILE = 'index-scan.flag';
/** Dispatched by the exit path: `win.destroy()` does not have to run `beforeunload`. */
export const CLEAN_EXIT_EVENT = 'kekenik:clean-exit';
export const CLEAN_KEY = 'kekenik.smart.indexCleanExit';

export interface GuardStore {
  load<T>(name: string, kind: string, sanitize: (v: unknown) => T): Promise<{ data: T | null; state: string }>;
  save(name: string, kind: string, data: unknown): Promise<void>;
  remove(name: string): Promise<void>;
}
export interface CleanMarks { get(): string | null; set(v: string): void }

const localMarks: CleanMarks = {
  get: () => { try { return localStorage.getItem(CLEAN_KEY); } catch { return null; } },
  set: (v) => { try { localStorage.setItem(CLEAN_KEY, v); } catch { /* ignore */ } },
};

export class CrashGuard {
  private runId: string | null = null;
  private readonly onUnload = (): void => { if (this.runId) this.marks.set(this.runId); };
  /** Writes are serialised: a late `finish` must not overtake the `begin` that follows it (or the other way round). */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly store: GuardStore, private readonly marks: CleanMarks = localMarks) {}

  private queue<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** True when the previous scan never ended (and the app did not close normally). Consumes the flag. */
  crashedLastTime(): Promise<boolean> {
    return this.queue(async () => {
      if (this.runId) return false; // our own scan is running
      const { data, state } = await this.store.load(GUARD_FILE, 'indexScan', (v) => v as { runId?: string });
      // not readable at all (I/O error, newer app): not evidence of a crash; `begin` fails too when the folder is unusable
      if (state === 'missing' || state === 'io-error' || state === 'newer-schema') return false;
      await this.store.remove(GUARD_FILE);
      // an unreadable / half-written flag also counts: it was being written when the app died
      return !data?.runId || this.marks.get() !== data.runId;
    });
  }

  /** Must be awaited before the scan starts. Throws when the flag cannot be written: then there is no protection, so no scan. */
  begin(): Promise<void> {
    return this.queue(async () => {
      const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      await this.store.save(GUARD_FILE, 'indexScan', { runId });
      this.runId = runId;
      if (typeof window !== 'undefined') for (const e of ['beforeunload', CLEAN_EXIT_EVENT]) window.addEventListener(e, this.onUnload);
    });
  }

  finish(): Promise<void> {
    return this.queue(async () => {
      if (!this.runId) return;
      this.runId = null;
      if (typeof window !== 'undefined') for (const e of ['beforeunload', CLEAN_EXIT_EVENT]) window.removeEventListener(e, this.onUnload);
      await this.store.remove(GUARD_FILE);
    });
  }
}
