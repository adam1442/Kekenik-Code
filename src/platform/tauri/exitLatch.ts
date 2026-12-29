import type { Unsubscribe } from '../types';

/**
 * "The process/pty has exited with this code" as a one-shot value (D-05: `process.ts` and `pty.ts` carried the same
 * `exitCode` + `exitSubs` + `onExit` code). `fire` is idempotent; a late `onExit` subscriber is told on a microtask,
 * so a handler is never called before `onExit` returns.
 */
export class ExitLatch {
  private code: number | null | undefined;
  private readonly subs = new Set<(code: number | null) => void>();

  /** True once `fire` has been called. */
  get done(): boolean {
    return this.code !== undefined;
  }

  /** Records the exit code and tells every subscriber once. Returns false (and does nothing) when already fired. */
  fire(code: number | null): boolean {
    if (this.code !== undefined) return false;
    this.code = code;
    for (const s of [...this.subs]) s(code);
    this.subs.clear();
    return true;
  }

  onExit(cb: (code: number | null) => void): Unsubscribe {
    if (this.code !== undefined) {
      const code = this.code;
      queueMicrotask(() => cb(code));
      return () => undefined;
    }
    this.subs.add(cb);
    return () => void this.subs.delete(cb);
  }
}
