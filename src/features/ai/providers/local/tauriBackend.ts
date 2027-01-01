import type { AiLocalStatus, AiProgress, AiServerStatus, Catalog, InfillEvent, InfillParams, LocalBackend, LocalModelFile, ProcessInfo, StartOptions, TestResult } from './backend';

/** The two Tauri primitives we use. Injected so that the request/cancel logic can be tested without Tauri. */
export interface Ipc {
  invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T>;
  listen<T>(event: string, cb: (payload: T) => void): Promise<() => void>;
}

/** The real IPC. `@tauri-apps/api` is only loaded when the first call is made (never in the browser preview, never when the feature is off). */
export function tauriIpc(): Ipc {
  return {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      const { invoke } = await import('@/platform/tauri/core');
      return invoke<T>(cmd, args);
    },
    async listen<T>(event: string, cb: (payload: T) => void): Promise<() => void> {
      const { loadEvent } = await import('@/platform/tauri/core');
      const { listen } = await loadEvent();
      return listen<T>(event, (e) => cb(e.payload));
    },
  };
}

let seq = 0;
/** How long a cancelled request may take to be confirmed before the next one is sent anyway. */
export const CANCEL_CONFIRM_MS = 5000;

/**
 * One request on the wire at a time. While it runs only the newest later one is kept waiting; an older waiter is dropped.
 */
class LatestGate {
  private busy = false;
  private waiter: ((go: boolean) => void) | null = null;

  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false);
    if (!this.busy) { this.busy = true; return Promise.resolve(true); }
    this.waiter?.(false);
    return new Promise((resolve) => {
      const done = (go: boolean): void => {
        signal.removeEventListener('abort', onAbort);
        if (this.waiter === done) this.waiter = null;
        resolve(go);
      };
      const onAbort = (): void => done(false);
      this.waiter = done;
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  release(): void {
    const next = this.waiter;
    if (next) next(true); else this.busy = false;
  }
}

const newRequestId = (): string => `i${Date.now().toString(36)}${(++seq).toString(36)}`;

/**
 * One native `ai://infill` listener shared by all requests in flight; it is added with the first request and removed when the last
 * one ends, so an idle feature holds no listener.
 */
class InfillHub {
  private subs = new Map<string, (e: InfillEvent) => void>();
  private unlisten: (() => void) | null = null;
  private pending: Promise<void> | null = null;
  private disposed = false;
  constructor(private readonly ipc: Ipc) {}

  get active(): number { return this.subs.size; }

  async subscribe(id: string, cb: (e: InfillEvent) => void): Promise<() => void> {
    if (this.disposed) throw new Error('The local model backend was disposed');
    this.subs.set(id, cb);
    if (!this.unlisten) {
      this.pending ??= this.ipc.listen<InfillEvent>('ai://infill', (e) => this.subs.get(e.requestId)?.(e)).then((u) => {
        if (this.disposed) { u(); return; } // answered after dispose(): nobody owns it any more
        this.unlisten = u;
        if (this.subs.size === 0) this.release();
      }).finally(() => { this.pending = null; });
      try { await this.pending; } catch (e) { this.subs.delete(id); throw e; } // a failed `listen` must not leave a dead subscriber behind
    }
    return () => {
      this.subs.delete(id);
      if (this.subs.size === 0) this.release();
    };
  }

  private release(): void {
    const u = this.unlisten;
    this.unlisten = null;
    u?.();
  }
  dispose(): void { this.disposed = true; this.subs.clear(); this.release(); }
}

export class TauriLocalBackend implements LocalBackend {
  private hub: InfillHub;
  private gate = new LatestGate();
  private unlistens = new Set<() => void>();
  private disposed = false;
  constructor(private readonly ipc: Ipc = tauriIpc()) { this.hub = new InfillHub(ipc); }

  status(): Promise<AiLocalStatus> { return this.ipc.invoke('ai_status'); }
  catalog(): Promise<Catalog> { return this.ipc.invoke('ai_catalog'); }
  listModels(): Promise<LocalModelFile[]> { return this.ipc.invoke('ai_list_models'); }
  downloadEngine(): Promise<void> { return this.ipc.invoke('ai_download_engine'); }
  downloadModel(modelId: string): Promise<void> { return this.ipc.invoke('ai_download_model', { modelId }); }
  cancelDownload(target: string): Promise<void> { return this.ipc.invoke('ai_cancel_download', { target }); }
  importModel(path: string): Promise<void> { return this.ipc.invoke('ai_import_model', { path }); }
  start(o: StartOptions): Promise<AiServerStatus> { return this.ipc.invoke('ai_start', { request: o }); }
  stop(): Promise<void> { return this.ipc.invoke('ai_stop'); }
  verifyModel(modelId: string): Promise<void> { return this.ipc.invoke('ai_verify_model', { modelId }); }
  deleteModel(file: string): Promise<void> { return this.ipc.invoke('ai_delete_model', { file }); }
  openModelsDir(): Promise<void> { return this.ipc.invoke('ai_open_models_dir'); }
  processInfo(): Promise<ProcessInfo> { return this.ipc.invoke('ai_process_info'); }
  test(o: StartOptions): Promise<TestResult> { return this.ipc.invoke('ai_test', { request: o }); }

  async *infill(o: StartOptions, params: InfillParams, signal: AbortSignal): AsyncIterable<InfillEvent> {
    if (!(await this.gate.acquire(signal))) return;
    const requestId = newRequestId();
    const queue: InfillEvent[] = [];
    let wake: (() => void) | null = null;
    let unsub: (() => void) | null = null;
    let sent = false;
    let ended = false;
    let free: (() => void) | null = null;
    // The consumer stops at once on abort, but the gate stays taken until the Rust job says it has ended.
    const finish = (): void => {
      if (free === null) return;
      const f = free;
      free = null;
      f();
    };
    const push = (e: InfillEvent): void => {
      if (e.kind !== 'delta') { ended = true; finish(); }
      queue.push(e);
      wake?.();
    };
    const cancel = (): void => void this.ipc.invoke('ai_infill_cancel', { requestId }).catch(() => undefined);
    const onAbort = (): void => { cancel(); wake?.(); };
    try {
      unsub = await this.hub.subscribe(requestId, push);
      if (signal.aborted) return;
      signal.addEventListener('abort', onAbort, { once: true });
      await this.ipc.invoke('ai_infill', { request: { requestId, ...o, params } });
      sent = true;
      if (signal.aborted) cancel(); // the abort may have raced the start of the request
      for (;;) {
        if (signal.aborted) { yield { requestId, kind: 'cancelled' }; return; }
        while (queue.length) {
          const e = queue.shift()!;
          yield e;
          if (e.kind !== 'delta') return;
        }
        await new Promise<void>((resolve) => { wake = resolve; if (queue.length || signal.aborted) resolve(); });
        wake = null;
      }
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (!sent || ended) {
        unsub?.();
        this.gate.release();
      } else {
        cancel(); // the consumer may have stopped reading without aborting
        const timer = setTimeout(() => finish(), CANCEL_CONFIRM_MS);
        free = () => { clearTimeout(timer); unsub?.(); this.gate.release(); };
      }
    }
  }

  /** Registers a native listener. One that comes back after `dispose()` is released immediately; `off` frees exactly once. */
  private async track(p: Promise<() => void>): Promise<() => void> {
    const u = await p;
    if (this.disposed) { u(); return () => undefined; }
    const off = (): void => { if (this.unlistens.delete(off)) u(); };
    this.unlistens.add(off);
    return off;
  }
  onDownload(cb: (p: AiProgress) => void): Promise<() => void> { return this.track(this.ipc.listen<AiProgress>('ai://download', cb)); }
  onServer(cb: (s: AiServerStatus) => void): Promise<() => void> { return this.track(this.ipc.listen<AiServerStatus>('ai://server', cb)); }

  dispose(): void {
    this.disposed = true;
    this.hub.dispose();
    for (const off of [...this.unlistens]) off();
  }
}
