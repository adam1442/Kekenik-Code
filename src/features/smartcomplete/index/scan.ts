import type { IndexBuilder, ScanLimit } from './builder';
import type { CrashGuard } from './crashGuard';

export type ScanPhase = 'waiting' | 'scanning' | 'done' | 'limit' | 'stopped';
export interface ScanStatus { phase: ScanPhase; done: number; total: number; note?: string }

/** The flag is kept a little after the scan: a machine that ran out of memory often dies just afterwards. */
export const GUARD_GRACE_MS = 30_000;
const PROGRESS_MS = 500;
const LIMIT_NOTES: Record<ScanLimit, string> = {
  files: 'too many files; only a part is indexed', bytes: 'the sources are too large; only a part is indexed', folders: 'too many folders; only a part is indexed',
  memory: 'memory limit reached; only a part is indexed', root: 'this folder is too broad to be indexed (a drive or user folder)',
};

export interface ScanDeps {
  guard: CrashGuard;
  createBuilder(events: { onProgress(done: number, total: number): void; onEnd(limit: ScanLimit | null): void }): IndexBuilder;
  whenReady?(signal: AbortSignal): Promise<void>;
  onStatus(s: ScanStatus | null): void;
  /** The previous scan took the app down. */
  onCrashDetected(): void;
  /** The scan ended or was cancelled: free the parser. */
  onIdle(): void;
}

/** One project scan: guard check → wait for the project → flag → scan (cancellable) → flag removed. */
export class ProjectScan {
  private readonly abort = new AbortController();
  private builder: IndexBuilder | null = null;
  private grace: ReturnType<typeof setTimeout> | null = null;
  private last: ScanStatus = { phase: 'waiting', done: 0, total: 0 };
  private reportedAt = 0;
  constructor(private readonly deps: ScanDeps) {}

  resources(): { timers: number } { return { timers: (this.builder?.resources().timers ?? 0) + (this.grace ? 1 : 0) }; }

  private report(s: ScanStatus): void { this.last = s; if (!this.abort.signal.aborted) this.deps.onStatus(s); }

  start(): void { void this.run().catch(() => this.report({ ...this.last, phase: 'stopped', note: 'the scan could not start' })); }

  private async run(): Promise<void> {
    const { signal } = this.abort;
    const { guard } = this.deps;
    // reported even when this scan was cancelled meanwhile (the workspace arriving at startup replaces the first scan):
    // the flag is consumed here, so staying silent would let the next scan take the app down again
    if (await guard.crashedLastTime()) { this.deps.onCrashDetected(); return; }
    if (signal.aborted) return;
    this.report({ phase: 'waiting', done: 0, total: 0 });
    await this.deps.whenReady?.(signal);
    if (signal.aborted) return;
    await guard.begin(); // no flag, no protection: a failure here means no scan
    if (signal.aborted) { await guard.finish(); return; }
    this.builder = this.deps.createBuilder({
      onProgress: (done, total) => {
        const now = Date.now();
        if (done > 0 && done < total && now - this.reportedAt < PROGRESS_MS) return;
        this.reportedAt = now;
        this.report({ phase: 'scanning', done, total });
      },
      onEnd: (limit) => {
        this.report({ phase: limit ? 'limit' : 'done', done: this.last.done, total: this.last.total, note: limit ? LIMIT_NOTES[limit] : undefined });
        this.deps.onIdle();
        this.grace = setTimeout(() => { this.grace = null; void guard.finish().catch(() => undefined); }, GUARD_GRACE_MS);
      },
    });
    this.report({ phase: 'scanning', done: 0, total: 0 });
    this.builder.start();
  }

  /** Cancels (user request, setting switched off, workspace closed). A deliberate stop is not a crash. */
  stop(): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort();
    this.builder?.stop();
    if (this.grace) clearTimeout(this.grace);
    this.grace = null;
    this.deps.onIdle();
    void this.deps.guard.finish().catch(() => undefined);
  }
}
