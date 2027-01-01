import type { AiStats } from '../../types';

/** Mirrors of the Rust structs (`src-tauri/src/ai`). Field names are camelCase on the wire. */
export interface AiEngineStatus { installed: boolean; tag: string; dir: string | null; missing: string[]; sizeBytes: number; /** A llama-server.exe the user placed in data/tools/llama/ is used. */ manual?: boolean }
export interface AiModelStatus { id: string; state: 'not-downloaded' | 'partial' | 'ready' | 'unverified'; bytes: number; path: string | null }
export interface AiServerStatus { state: 'stopped' | 'starting' | 'ready' | 'restarting' | 'failed'; modelFile: string | null; restarts: number; message: string | null; error: string | null; errorKind: string | null; logPath: string | null; /** Process id while the server is ready. */ pid?: number | null }
export interface AiProgress { target: string; state: 'downloading' | 'verifying' | 'extracting' | 'ready' | 'failed' | 'cancelled'; receivedBytes: number; totalBytes: number; message: string; error: string | null }
export interface AiLocalStatus {
  allowed: boolean;
  reason: string | null;
  platformSupported: boolean;
  dataDir: string;
  engine: AiEngineStatus;
  models: AiModelStatus[];
  server: AiServerStatus;
  downloads: AiProgress[];
  freeDiskBytes: number | null;
  freeRamBytes: number | null;
}
export interface CatalogModel { id: string; label: string; family: string; quant: string; file: string; size: number; license: string; licenseUrl: string; enabled: boolean; disabledReason?: string; recommended: boolean; note?: string; defaultContext: number; fim: { mode: 'infill' | 'completion'; verified: string } }
export interface Catalog { schema: number; engine: { tag: string; license: string; licenseUrl: string; asset: { size: number } }; models: CatalogModel[] }
export interface LocalModelFile { file: string; path: string; size: number; catalogId: string | null; verified: boolean; imported: boolean }
export interface StartOptions {
  modelFile: string; threads: number; context: number; idleMinutes: number;
  /** Custom (non-catalog) model only: id of the catalog family whose FIM tokens it uses; null/absent = the GGUF has its own (/infill). */
  fimFrom?: string | null;
}
export interface ProcessInfo { pid: number | null; rssBytes: number | null }
export interface InfillParams { prefix: string; suffix: string; maxTokens?: number; temperature?: number; stop?: string[]; extra?: { filename: string; text: string }[] }
export interface InfillEvent { /** On `delta`: uncached prompt tokens and the time the server needed to read them. */ promptTokens?: number | null; promptMs?: number | null;
  requestId: string;
  kind: 'delta' | 'done' | 'error' | 'cancelled';
  text?: string | null;
  message?: string | null;
  tokensPredicted?: number | null;
  tokensEvaluated?: number | null;
  startupMs?: number | null;
  generateMs?: number | null;
  endpoint?: string | null;
}
export interface TestResult { ok: boolean; text: string; message: string; startupMs: number; generateMs: number; endpoint: string | null }

/** Everything the local provider and its settings panel need from the native side. A test double implements the same interface. */
export interface LocalBackend {
  status(): Promise<AiLocalStatus>;
  catalog(): Promise<Catalog>;
  listModels(): Promise<LocalModelFile[]>;
  downloadEngine(): Promise<void>;
  downloadModel(id: string): Promise<void>;
  cancelDownload(target: string): Promise<void>;
  importModel(path: string): Promise<void>;
  start(o: StartOptions): Promise<AiServerStatus>;
  stop(): Promise<void>;
  /** Hashes a catalog-named file that was copied into data/models by hand (progress: target `verify:<id>`). */
  verifyModel(modelId: string): Promise<void>;
  deleteModel(file: string): Promise<void>;
  openModelsDir(): Promise<void>;
  /** Memory of the running model process. */
  processInfo(): Promise<ProcessInfo>;
  test(o: StartOptions): Promise<TestResult>;
  /** Streams the completion; aborting cancels the request in Rust (the connection to the model server is dropped). */
  infill(o: StartOptions, params: InfillParams, signal: AbortSignal): AsyncIterable<InfillEvent>;
  onDownload(cb: (p: AiProgress) => void): Promise<() => void>;
  onServer(cb: (s: AiServerStatus) => void): Promise<() => void>;
  /** Removes every event listener. */
  dispose(): void;
}

export const toStats = (e: InfillEvent): AiStats => ({
  tokensPredicted: e.tokensPredicted ?? undefined,
  tokensEvaluated: e.tokensEvaluated ?? undefined,
  startupMs: e.startupMs ?? undefined,
  generateMs: e.generateMs ?? undefined,
  endpoint: e.endpoint ?? undefined,
});
