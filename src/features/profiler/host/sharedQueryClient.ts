import { ProfilerError } from './client';

/** The first query of a session analyses the whole trace. */
export const ANALYSIS_TIMEOUT_MS = 10 * 60_000;

/**
 * What `CpuQueries` and `RuntimeQueries` have in common (D-03): one filter shared by every view of a session,
 * identical requests in flight share one promise, and changing the filter (for example the brush of the master
 * timeline) cancels everything that was asked with the old one (rejects with `E_CANCELLED`).
 */
export abstract class SharedQueryClient<Filter extends object> {
  protected filter: Filter;
  private abort = new AbortController();
  private readonly inFlight = new Map<string, Promise<unknown>>();

  protected constructor(defaults: Filter, filter: Partial<Filter>, private readonly cancelledMessage: string) {
    this.filter = { ...defaults, ...filter };
  }

  setFilter(next: Partial<Filter>): void {
    const filter = { ...this.filter, ...next };
    if (JSON.stringify(filter) === JSON.stringify(this.filter)) return;
    this.filter = filter;
    this.cancel();
  }

  /** Cancels every request in flight. Call when the view closes. */
  cancel(): void {
    this.abort.abort();
    this.abort = new AbortController();
    this.inFlight.clear();
  }

  /** The signal of the current filter generation (aborted by `cancel()` / `setFilter()`). */
  protected get signal(): AbortSignal {
    return this.abort.signal;
  }

  protected share<T>(key: string, start: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const running = this.inFlight.get(key) as Promise<T> | undefined;
    if (running) return running;
    const { signal } = this.abort;
    const forget = (): void => { if (this.inFlight.get(key) === p) this.inFlight.delete(key); };
    const p: Promise<T> = start(signal).then(
      (value) => {
        forget();
        // The answer can cross the cancellation on the wire; a stale page must never reach the view.
        if (signal.aborted) throw new ProfilerError('E_CANCELLED', this.cancelledMessage);
        return value;
      },
      (error: unknown) => { forget(); throw error; },
    );
    this.inFlight.set(key, p);
    return p;
  }
}
