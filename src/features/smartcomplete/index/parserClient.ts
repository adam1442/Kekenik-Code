import { parseFile, type ParseOptions, type Parsed } from './parseFile';

/** What the client needs of a `Worker` (tests pass a fake). */
export interface WorkerLike {
  postMessage(m: unknown): void;
  terminate(): void;
  onmessage: ((e: { data: { id: number; result?: Parsed; error?: string } }) => void) | null;
  onerror: ((e: unknown) => void) | null;
}
export interface FileParser {
  parse(path: string, text: string, opts?: ParseOptions): Promise<Parsed>;
  /** Terminates the worker once it is idle (frees its heap). The next `parse` starts a new one. */
  release(): void;
  dispose(): void;
}

/** Without a worker only small files are parsed (on the UI thread): a big one would freeze typing. */
export const MAX_INLINE_CHARS = 40_000;
const TIMEOUT_MS = 30_000;

const spawnDefault = (): WorkerLike => new Worker(new URL('./index.worker.ts', import.meta.url), { type: 'module' }) as unknown as WorkerLike;

export class WorkerParser implements FileParser {
  private worker: WorkerLike | null = null;
  private pending = new Map<number, { resolve(p: Parsed): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private seq = 0;
  private releaseWhenIdle = false;
  /** The worker script could not be started: use the inline fallback from now on. */
  broken = false;
  constructor(private readonly spawn: () => WorkerLike = spawnDefault) {}

  parse(path: string, text: string, opts: ParseOptions = {}): Promise<Parsed> {
    if (!this.worker && !this.broken) this.start();
    const w = this.worker;
    if (!w) return this.inline(path, text, opts);
    const id = ++this.seq;
    return new Promise<Parsed>((resolve, reject) => {
      // a file that hangs the parser takes the worker with it, not the editor
      const timer = setTimeout(() => this.fail(new Error('parse timeout')), TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      w.postMessage({ id, path, text, opts });
    });
  }

  private inline(path: string, text: string, opts: ParseOptions): Promise<Parsed> {
    if (text.length > MAX_INLINE_CHARS) return Promise.reject(new Error('file too large to parse without a worker'));
    try { return Promise.resolve(parseFile(path, text, opts)); } catch (e) { return Promise.reject(e as Error); }
  }

  private start(): void {
    try {
      const w = this.spawn();
      w.onmessage = ({ data }) => {
        const p = this.pending.get(data.id);
        if (!p) return;
        this.pending.delete(data.id);
        clearTimeout(p.timer);
        if (data.result) p.resolve(data.result);
        else p.reject(new Error(data.error ?? 'parse failed'));
        if (this.releaseWhenIdle && !this.pending.size) this.release();
      };
      w.onerror = () => { this.broken = true; this.fail(new Error('index worker failed')); };
      this.worker = w;
    } catch {
      this.broken = true;
    }
  }

  private fail(error: Error): void {
    this.worker?.terminate();
    this.worker = null;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
  }

  release(): void {
    // a request in flight (the open file) is allowed to finish first
    this.releaseWhenIdle = this.pending.size > 0;
    if (!this.releaseWhenIdle) this.fail(new Error('released'));
  }
  /** Terminates at once. */
  dispose(): void { this.releaseWhenIdle = false; this.fail(new Error('disposed')); }
}
