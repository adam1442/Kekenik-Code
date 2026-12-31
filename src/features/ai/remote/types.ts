/** Data shapes of the chat providers. No Tauri here: everything is testable with a fake backend. */

export interface Limits {
  /** `model` = counted per model, otherwise for the whole provider. */
  scope?: 'model' | 'provider';
  rpm?: number;
  rph?: number;
  rpd?: number;
  tpm?: number;
  tpd?: number;
}

export interface ProviderDef {
  id: string;
  name?: string;
  baseUrl?: string;
  /** Off unless the user switched it on: code leaves the computer. */
  enabled?: boolean;
  custom?: boolean;
  keyless?: boolean;
  discover?: { freeOnly?: boolean; stripPrefix?: string };
  /** Fixed model list (replaces discovery when there is no `discover`). */
  models?: string[];
  limits?: Limits;
  /** The user's own ceiling: wins over `limits` and `modelLimits`. Empty / 0 = none. */
  cap?: Limits;
  modelLimits?: (Limits & { match: string })[];
  /** When the daily quota starts again. */
  reset?: 'utc' | 'pacific';
  /** Send `stream_options.include_usage` (default: only built-in providers except Mistral). */
  streamUsage?: boolean;
  /** `false` = the models of this provider cannot call tools. */
  tools?: boolean;
  needs?: string[];
  params?: Record<string, string>;
  signup?: string;
  privacy?: string;
  note?: string;
  /** Provider id `local` only: the GGUF inside data/models. */
  modelFile?: string;
  context?: number;
}

export interface Catalog {
  checked?: string;
  ranking: string[];
  exclude: string[];
  providers: ProviderDef[];
  /** `http://host:port`: tried when a provider refuses or cannot be reached directly. */
  proxy?: string;
}

export interface UserConfig {
  providers?: ProviderDef[];
  ranking?: string[];
  exclude?: string[];
  proxy?: string;
  /** Provider ids in the order Auto tries them; unlisted ones follow by model rank. */
  order?: string[];
}

export type SecretState = 'none' | 'set' | 'otherAddress' | 'unreadable';

export type NetworkMode = 'direct' | 'system' | 'manual' | 'xray';
export type RoutePolicy = 'auto' | 'proxy' | 'direct';

export interface NetworkRouting {
  mode: NetworkMode;
  /** A retry through a proxy is possible. */
  proxyReady: boolean;
  providers: Record<string, RoutePolicy>;
}

export interface RemoteConfig {
  catalog: Catalog;
  user: UserConfig;
  secrets: Record<string, SecretState>;
  /** Absent = only the legacy `catalog.proxy`. */
  network?: NetworkRouting;
}

export interface ModelInfo {
  id: string;
  /** `undefined` = not declared by the provider. */
  tools?: boolean;
  context?: number;
}

export interface Candidate {
  provider: string;
  model: string;
  rank: number;
  tools?: boolean;
  def: ProviderDef;
}

export type Route = 'system' | 'direct' | 'proxy';

export interface TransportRequest {
  providerId: string;
  kind: 'chat' | 'models';
  body?: Record<string, unknown>;
  route?: Route;
  local?: { modelFile: string; context?: number };
}

export type TransportEvent =
  | { kind: 'response'; status: number; headers: Record<string, string> }
  | { kind: 'sse'; data: string[] }
  | { kind: 'body'; text: string }
  | { kind: 'end' }
  | { kind: 'error'; message: string };

export interface UsageRecord {
  ts: number;
  provider: string;
  model: string;
  requestId: string;
  /** Hash of the conversation (`conversationKey`), never its text. */
  conversation?: string;
  status: 'ok' | 'failed' | 'cancelled' | 'interrupted';
  reason?: string;
  httpStatus?: number;
  inputTokens?: number;
  outputTokens?: number;
  inputEstimated: boolean;
  outputEstimated: boolean;
  ttftMs?: number;
  durationMs?: number;
  rate: Record<string, string>;
}

export interface RemoteBackend {
  config(): Promise<RemoteConfig>;
  saveConfig(user: UserConfig): Promise<void>;
  setSecret(providerId: string, key: string): Promise<void>;
  deleteSecret(providerId: string): Promise<void>;
  /** Ends after `end` or `error`; returns silently when `signal` aborts (the native request is cancelled). */
  request(req: TransportRequest, signal: AbortSignal): AsyncIterable<TransportEvent>;
  appendUsage(record: UsageRecord): Promise<void>;
  readUsage(sinceMs: number): Promise<UsageRecord[]>;
  clearUsage(): Promise<void>;
  loadState(): Promise<unknown>;
  saveState(state: unknown): Promise<void>;
}
