import type { AiCapability, AiChunk, AiProvider, ChatRequest, FimRequest, ProviderHealth } from '../types';
import type { AiLocalStatus, AiProgress, AiServerStatus, Catalog, InfillEvent, InfillParams, LocalBackend, LocalModelFile, StartOptions, TestResult } from '../providers/local/backend';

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

const server = (state: AiServerStatus['state']): AiServerStatus => ({ state, modelFile: 'a.gguf', restarts: 0, message: null, error: null, errorKind: null, logPath: null });

/** In-memory LocalBackend: scripted infill events, observable cancellation and listener counts. */
export class FakeBackend implements LocalBackend {
  stops = 0;
  disposed = 0;
  cancelled = 0;
  requests: { o: StartOptions; params: InfillParams }[] = [];
  events: InfillEvent[] = [{ requestId: 'r', kind: 'delta', text: 'a + ' }, { requestId: 'r', kind: 'delta', text: 'b;' }, { requestId: 'r', kind: 'done', tokensPredicted: 4, endpoint: '/infill' }];
  hang = false;
  statusOverride: Partial<AiLocalStatus> = {};
  serverState: AiServerStatus['state'] = 'stopped';
  async status(): Promise<AiLocalStatus> {
    return {
      allowed: true, reason: null, platformSupported: true, dataDir: 'D:/kk/data',
      engine: { installed: true, tag: 'b1', dir: 'x', missing: [], sizeBytes: 1 }, models: [], server: server(this.serverState), downloads: [], freeDiskBytes: null, freeRamBytes: null,
      ...this.statusOverride,
    };
  }
  async catalog(): Promise<Catalog> { return { schema: 1, engine: { tag: 'b1', license: 'MIT', licenseUrl: 'https://x', asset: { size: 1 } }, models: [] }; }
  async listModels(): Promise<LocalModelFile[]> { return []; }
  async downloadEngine(): Promise<void> {}
  async downloadModel(): Promise<void> {}
  async cancelDownload(): Promise<void> {}
  async importModel(): Promise<void> {}
  async start(): Promise<AiServerStatus> { return server('ready'); }
  async stop(): Promise<void> { this.stops++; }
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
  async onDownload(): Promise<() => void> { return () => undefined; }
  async onServer(): Promise<() => void> { return () => undefined; }
  dispose(): void { this.disposed++; }
}

export const progressOf = (target: string): AiProgress => ({ target, state: 'downloading', receivedBytes: 1, totalBytes: 2, message: '', error: null });
