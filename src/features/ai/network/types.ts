/**
 * Contracts for AI Network, Proxy, Built-in Xray, and Connection Doctor.
 * Kept free of Tauri imports so parsers, routing decisions, and doctor logic are unit-testable in isolation.
 */

export type NetworkMode = 'direct' | 'system' | 'manual' | 'xray';
export type ManualProxyKind = 'http' | 'socks5';
export type ProviderProxyPolicy = 'auto' | 'always' | 'never';

export const DEFAULT_MANUAL_SOCKS5_HOST = '127.0.0.1';
export const DEFAULT_MANUAL_SOCKS5_PORT = 10808;
export const DEFAULT_MANUAL_HTTP_PORT = 10809;
export const DEFAULT_XRAY_PROBE_URL = 'https://www.gstatic.com/generate_204';

export interface NetworkConfig {
  mode: NetworkMode;
  manualKind: ManualProxyKind;
  manualHost: string;
  manualPort: number;
  /** Active Built-in Xray profile id, if any. */
  xrayActiveProfile?: string;
  /** Off by default: no process runs until explicitly started. */
  xrayAutoStart?: boolean;
  /** Per-provider routing policy (`auto` = Direct first, proxy on 403/network/timeout). */
  providerPolicies: Record<string, ProviderProxyPolicy>;
  /** Lightweight endpoint used when testing Built-in Xray profile latency. */
  probeUrl?: string;
}

export interface SystemProxyInfo {
  detected: boolean;
  url?: string;
  source: 'env' | 'windows' | 'none';
}

export interface XrayBinaryStatus {
  installed: boolean;
  tag: string;
  dir?: string;
  missing: string[];
  sizeBytes: number;
  manual: boolean;
}

export interface XrayStatus {
  /** stopped | starting | running | failed */
  state: 'stopped' | 'starting' | 'running' | 'failed';
  profileId?: string;
  profileName?: string;
  /** Local loopback port on 127.0.0.1 when running. */
  port?: number;
  pid?: number;
  error?: string;
  message?: string;
}

export type XrayProtocol = 'vless' | 'vmess' | 'trojan' | 'shadowsocks';
export type XrayTransport = 'tcp' | 'ws' | 'grpc' | 'httpupgrade' | 'xhttp' | 'kcp';
export type XraySecurity = 'none' | 'tls' | 'reality';

export interface XrayProfileSummary {
  id: string;
  name: string;
  protocol: XrayProtocol;
  host: string;
  port: number;
  transport: XrayTransport;
  security: XraySecurity;
  source: 'link' | 'subscription' | 'json';
  latencyMs?: number;
  lastTestedAt?: number;
  lastError?: string;
}

export interface XrayLatencyResult {
  profileId: string;
  ok: boolean;
  latencyMs?: number;
  error?: string;
  errorKind?: 'timeout' | 'network' | 'dns' | 'config' | 'binary' | 'cancelled' | 'unknown';
}

export interface NetworkSnapshot {
  config: NetworkConfig;
  hasManualAuth: boolean;
  systemProxy: SystemProxyInfo;
  xrayBinary: XrayBinaryStatus;
  xrayStatus: XrayStatus;
  profiles: XrayProfileSummary[];
  platformSupported: boolean;
  allowed: boolean;
  reason?: string;
}

export interface XrayImportResult {
  profiles: XrayProfileSummary[];
  errors: string[];
}

// ---------------------------------------------------------------------------------------------- parser types

export interface ParsedXrayProfile {
  name: string;
  protocol: XrayProtocol;
  host: string;
  port: number;
  transport: XrayTransport;
  security: XraySecurity;
  // Protocol credentials (held in memory only for validation / config building; DPAPI-encrypted on disk in Rust)
  uuid?: string;
  password?: string;
  encryption?: string;
  flow?: string;
  alterId?: number;
  cipher?: string;
  // Transport options
  path?: string;
  hostHeader?: string;
  serviceName?: string;
  grpcMode?: 'gun' | 'multi';
  headerType?: 'none' | 'http';
  // TLS / REALITY options
  sni?: string;
  fingerprint?: string;
  alpn?: string[];
  allowInsecure?: boolean;
  realityPbk?: string;
  realitySid?: string;
  realitySpx?: string;
}

export interface ParseLinksResult {
  profiles: ParsedXrayProfile[];
  errors: string[];
}

// ---------------------------------------------------------------------------------------------- doctor types

export type DoctorOutcome =
  | 'ok'
  | 'needs-key'
  | 'bad-key'
  | 'forbidden'
  | 'timeout'
  | 'dns'
  | 'network'
  | 'rate-limited'
  | 'missing-config'
  | 'disabled'
  | 'not-configured'
  | 'skipped';

export interface DoctorLegResult {
  outcome: DoctorOutcome;
  httpStatus?: number;
  latencyMs?: number;
  detail?: string;
}

export interface DoctorProviderResult {
  providerId: string;
  providerName: string;
  enabled: boolean;
  policy: ProviderProxyPolicy;
  keyless: boolean;
  secretState: 'none' | 'set' | 'otherAddress' | 'unreadable';
  signup?: string;
  direct: DoctorLegResult;
  proxy: DoctorLegResult;
  outcome: DoctorOutcome;
  recommendedRoute: 'direct' | 'proxy' | 'none';
  fixHint: string;
}

export interface DoctorEvent {
  requestId: string;
  kind: 'provider' | 'done' | 'cancelled' | 'error';
  result?: DoctorProviderResult;
  message?: string;
}

// ---------------------------------------------------------------------------------------------- backend

export interface NetworkBackend {
  getSnapshot(): Promise<NetworkSnapshot>;
  saveNetwork(input: {
    config: NetworkConfig;
    manualUsername?: string;
    manualPassword?: string;
    clearManualAuth?: boolean;
  }): Promise<NetworkSnapshot>;
  detectSystemProxy(): Promise<SystemProxyInfo>;
  installXray(): Promise<void>;
  cancelDownload(target: string): Promise<void>;
  importXrayZip(path: string): Promise<void>;
  importXrayLinks(text: string): Promise<XrayImportResult>;
  importXraySubscription(url: string, useProxy: boolean): Promise<XrayImportResult>;
  importXrayJson(name: string | undefined, json: string): Promise<XrayImportResult>;
  selectXrayProfile(profileId: string): Promise<NetworkSnapshot>;
  deleteXrayProfile(profileId: string): Promise<NetworkSnapshot>;
  renameXrayProfile(profileId: string, name: string): Promise<NetworkSnapshot>;
  startXray(profileId?: string): Promise<XrayStatus>;
  stopXray(): Promise<XrayStatus>;
  testXrayProfile(profileId: string): Promise<XrayLatencyResult>;
  getXrayLogs(): Promise<string[]>;
  clearXrayLogs(): Promise<void>;
  testDoctorProvider(providerId: string, signal?: AbortSignal): Promise<DoctorProviderResult>;
  testDoctorAll(requestId: string, onResult: (r: DoctorProviderResult) => void, signal: AbortSignal): Promise<void>;
  subscribeStatus(onStatus: (status: XrayStatus) => void): Promise<() => void>;
}
