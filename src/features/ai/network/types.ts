/** Contract with `src-tauri/src/ai/network/` (docs/ai-chat/NETWORK.md). No Tauri here. */
import type { NetworkMode, RemoteConfig, RoutePolicy } from '../remote/types';

export type { NetworkMode, RoutePolicy };
export type ProxyKind = 'http' | 'socks5';

export interface NetworkConfig {
  mode: NetworkMode;
  manual: { kind: ProxyKind; host: string; port: number };
  providers: Record<string, RoutePolicy>;
}

export interface ServerInfo {
  id: string;
  name: string;
  protocol: string;
  address: string;
  port: number;
  network: string;
  security: string;
  warnings: string[];
  subscription: string | null;
}

export interface NetStatus {
  config: NetworkConfig;
  systemProxy: boolean;
  xray: {
    installed: boolean;
    tag: string;
    asset: string;
    status: { running: boolean; port: number | null; profileId: string | null; error: string | null };
  };
  profiles: ServerInfo[];
  subscriptions: { id: string; name: string }[];
  active: string | null;
  storeError: string | null;
}

export type ProbePath = 'direct' | 'proxy';

export interface ProbeResult {
  status: number | null;
  error: 'dns' | 'timeout' | 'tls' | 'connect' | 'proxy' | 'setup' | null;
  detail: string;
  latencyMs: number;
  keySent: boolean;
}

export interface ImportResult {
  added: number;
  errors: string[];
}

export interface NetworkBackend {
  state(): Promise<NetStatus>;
  /** Provider catalog (names, sign-up links, which need a key). */
  providers(): Promise<RemoteConfig>;
  saveConfig(config: NetworkConfig): Promise<void>;
  probe(providerId: string, path: ProbePath): Promise<ProbeResult>;
  importText(text: string): Promise<ImportResult>;
  importFile(path: string): Promise<ImportResult>;
  subscription(req: { id?: string; name?: string; url?: string }): Promise<ImportResult>;
  remove(kind: 'server' | 'subscription', id: string): Promise<void>;
  select(id: string): Promise<void>;
  start(): Promise<void>;
  stop(): Promise<void>;
  log(): Promise<string[]>;
  latency(id: string): Promise<number>;
  /** Downloads the pinned release, or installs the ZIP at `zipPath`. */
  install(zipPath: string | null, onProgress: (received: number, total: number) => void): Promise<void>;
  cancelInstall(): Promise<void>;
  pickFile(title: string, name: string, extensions: string[]): Promise<string | null>;
}
