import type { AiCapability, AiChunk, AiProvider, ChatRequest, FimRequest, ProviderHealth } from '../types';
import type { AiLocalStatus, AiProgress, AiServerStatus, Catalog, InfillEvent, InfillParams, LocalBackend, LocalModelFile, ProcessInfo, StartOptions, TestResult } from '../providers/local/backend';

/** A provider that exists only in tests: proves that a new provider needs no change in the core (registry / router / context). */
export class FakeProvider implements AiProvider {
  readonly label: string;
  disposed = 0;
  fimCalls: FimRequest[] = [];
  chatCalls: ChatRequest[] = [];
  aborted = 0;
  constructor(readonly id: string, readonly capabilities: ReadonlySet<AiCapability>, private readonly answer = 'ok') { this.label = `Fake ${id}`; }
  async health(): Promise<ProviderHealth> { return { ok: true, state: 'ready' }; }
  async *fim(req: FimRequest, signal: AbortSignal): AsyncIterable<AiChunk> {
    this.fimCalls.push(req);
    signal.addEventListener('abort', () => this.aborted++, { once: true });
    for (const w of this.answer.split(' ')) {
      if (signal.aborted) return;
      yield { type: 'text', text: w };
      await new Promise((r) => setTimeout(r, 1));
    }
    yield { type: 'done' };
  }
  async *chat(req: ChatRequest): AsyncIterable<AiChunk> {
    this.chatCalls.push(req);
    yield { type: 'text', text: 'chat:' + req.messages.at(-1)?.content };
    yield { type: 'done' };
  }
  async dispose(): Promise<void> { this.disposed++; }
}

export const caps = (...c: AiCapability[]): ReadonlySet<AiCapability> => new Set(c);

const server = (state: AiServerStatus['state'], modelFile: string | null = 'a.gguf', pid: number | null = null): AiServerStatus => ({ state, modelFile, restarts: 0, message: null, error: null, errorKind: null, logPath: null, pid });

/** In-memory LocalBackend: scripted infill events, observable cancellation, call order and listener counts. */
export class FakeBackend implements LocalBackend {
  stops = 0;
  disposed = 0;
  cancelled = 0;
  /** Every mutating call in order, e.g. `start:a.gguf`, `stop`, `delete:x.gguf`, `download:id`. */
  calls: string[] = [];
  starts: StartOptions[] = [];
  requests: { o: StartOptions; params: InfillParams }[] = [];
  events: InfillEvent[] = [{ requestId: 'r', kind: 'delta', text: 'a + ' }, { requestId: 'r', kind: 'delta', text: 'b;' }, { requestId: 'r', kind: 'done', tokensPredicted: 4, endpoint: '/infill' }];
  hang = false;
  statusOverride: Partial<AiLocalStatus> = {};
  serverState: AiServerStatus['state'] = 'stopped';
  currentModel: string | null = null;
  startError: string | null = null;
  catalogData: Catalog = { schema: 1, engine: { tag: 'b1', license: 'MIT', licenseUrl: 'https://x', asset: { size: 1 } }, models: [] };
  local: LocalModelFile[] = [];
  rss: number | null = 300 * 1024 * 1024;
  downloadListeners = new Set<(p: AiProgress) => void>();
  serverListeners = new Set<(s: AiServerStatus) => void>();
  async status(): Promise<AiLocalStatus> {
    return {
      allowed: true, reason: null, platformSupported: true, dataDir: 'D:/kk/data',
      engine: { installed: true, tag: 'b1', dir: 'x', missing: [], sizeBytes: 1 }, models: [], server: server(this.serverState, this.currentModel ?? 'a.gguf', this.serverState === 'ready' ? 4242 : null), downloads: [], freeDiskBytes: null, freeRamBytes: null,
      ...this.statusOverride,
    };
  }
  async catalog(): Promise<Catalog> { return this.catalogData; }
  async listModels(): Promise<LocalModelFile[]> { return this.local; }
  async downloadEngine(): Promise<void> { this.calls.push('engine'); }
  async downloadModel(id: string): Promise<void> { this.calls.push(`download:${id}`); }
  async cancelDownload(t: string): Promise<void> { this.calls.push(`cancel:${t}`); }
  async importModel(p: string): Promise<void> { this.calls.push(`import:${p}`); }
  async verifyModel(id: string): Promise<void> { this.calls.push(`verify:${id}`); }
  async deleteModel(file: string): Promise<void> { this.calls.push(`delete:${file}`); this.local = this.local.filter((l) => l.file !== file); }
  async openModelsDir(): Promise<void> { this.calls.push('open'); }
  async processInfo(): Promise<ProcessInfo> { return this.serverState === 'ready' ? { pid: 4242, rssBytes: this.rss } : { pid: null, rssBytes: null }; }
  async start(o: StartOptions): Promise<AiServerStatus> {
    this.calls.push(`start:${o.modelFile}`);
    this.starts.push(o);
    if (this.startError) throw new Error(this.startError);
    this.serverState = 'ready';
    this.currentModel = o.modelFile;
    return server('ready', o.modelFile, 4242);
  }
  async stop(): Promise<void> { this.stops++; this.calls.push('stop'); this.serverState = 'stopped'; }
  async test(): Promise<TestResult> { return { ok: true, text: 'a + b;', message: 'OK', startupMs: 1, generateMs: 1, endpoint: '/infill' }; }
  async *infill(o: StartOptions, params: InfillParams, signal: AbortSignal): AsyncIterable<InfillEvent> {
    this.requests.push({ o, params });
    const onAbort = (): void => { this.cancelled++; };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      for (const e of this.events) {
        if (this.hang) await new Promise<void>((resolve) => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }); });
        if (signal.aborted) { yield { requestId: 'r', kind: 'cancelled' }; return; }
        yield e;
        await new Promise((r) => setTimeout(r, 1));
      }
    } finally { signal.removeEventListener('abort', onAbort); }
  }
  async onDownload(cb: (p: AiProgress) => void): Promise<() => void> { this.downloadListeners.add(cb); return () => { this.downloadListeners.delete(cb); }; }
  async onServer(cb: (s: AiServerStatus) => void): Promise<() => void> { this.serverListeners.add(cb); return () => { this.serverListeners.delete(cb); }; }
  emitDownload(p: AiProgress): void { for (const l of [...this.downloadListeners]) l(p); }
  dispose(): void { this.disposed++; this.downloadListeners.clear(); this.serverListeners.clear(); }
}

export const progressOf = (target: string): AiProgress => ({ target, state: 'downloading', receivedBytes: 1, totalBytes: 2, message: '', error: null });
