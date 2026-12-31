/**
 * Smart routing decisions for AI network modes and per-provider policies.
 *
 * Policies (per provider):
 * - `auto`   (default): Direct first; fall back to proxy on HTTP 403 or connection/network/timeout/DNS failure.
 *                       Remembers working proxy route for a TTL and drops it when proxy fails.
 * - `always` : Always use the configured proxy (never try direct first).
 * - `never`  : Always connect directly (never use a proxy).
 *
 * Built-in Xray, Manual HTTP, Manual SOCKS5 (remote DNS), System proxy, and Direct are all resolved through one policy.
 */
import {
  DEFAULT_MANUAL_SOCKS5_HOST,
  DEFAULT_MANUAL_SOCKS5_PORT,
  type ManualProxyKind,
  type NetworkConfig,
  type NetworkMode,
  type ProviderProxyPolicy,
} from './types';
import type { Route } from '../remote/types';

export const PROXY_STICKY_TTL_MS = 6 * 60 * 60 * 1000;

export function defaultNetworkConfig(): NetworkConfig {
  return {
    mode: 'system',
    manualKind: 'socks5',
    manualHost: DEFAULT_MANUAL_SOCKS5_HOST,
    manualPort: DEFAULT_MANUAL_SOCKS5_PORT,
    xrayAutoStart: false,
    providerPolicies: {},
  };
}

export function providerPolicyOf(config: NetworkConfig | null | undefined, providerId: string): ProviderProxyPolicy {
  return config?.providerPolicies?.[providerId] ?? 'auto';
}

/** True when `host` is a loopback or private LAN address (local servers never go through an external proxy). */
export function isLocalEndpointUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (h === 'localhost' || h === '::1' || h === '[::1]') return true;
    if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h)) return true;
    const m172 = /^172\.(\d{1,3})\./.exec(h);
    if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Resolves whether a usable proxy is available for a given network configuration.
 * `xrayRunning` indicates whether Built-in Xray currently has an active local inbound.
 */
export function hasAvailableProxy(config: NetworkConfig | null | undefined, legacyProxyUrl?: string, xrayRunning = false): boolean {
  const mode: NetworkMode = config?.mode ?? (legacyProxyUrl ? 'manual' : 'system');
  if (mode === 'direct') return false;
  if (mode === 'xray') return xrayRunning;
  if (mode === 'manual') {
    const host = (config?.manualHost ?? '').trim();
    const port = config?.manualPort ?? 0;
    return host.length > 0 && port >= 1 && port <= 65535;
  }
  // `system` mode: proxy is available when env/Windows proxy is detected or legacy proxy is configured.
  return true;
}

/** Initial route before sending a request to `providerId`. */
export function decideInitialRoute(params: {
  providerId: string;
  policy?: ProviderProxyPolicy;
  isLocal?: boolean;
  baseUrl?: string;
  config?: NetworkConfig | null;
  legacyProxyUrl?: string;
  xrayRunning?: boolean;
  proxiedUntil?: number;
  now?: number;
}): Route {
  const { providerId, policy: explicitPolicy, isLocal = false, baseUrl, config, legacyProxyUrl, xrayRunning = false, proxiedUntil = 0, now = Date.now() } = params;
  if (isLocal || isLocalEndpointUrl(baseUrl)) return 'direct';

  const policy = explicitPolicy ?? providerPolicyOf(config, providerId);
  if (policy === 'never') return 'direct';

  const mode: NetworkMode = config?.mode ?? (legacyProxyUrl ? 'manual' : 'system');
  if (mode === 'direct' && !legacyProxyUrl) return 'direct';

  if (policy === 'always') {
    if (mode === 'direct') return 'direct';
    if (mode === 'xray') return xrayRunning ? 'proxy' : 'direct';
    return 'proxy';
  }

  // `auto` policy: rayegan smart routing
  if (mode === 'direct' && !legacyProxyUrl) return 'direct';
  if (mode === 'xray' && !xrayRunning) return 'direct';

  // Stay on the proxy if a recent failure proved direct is blocked for this provider.
  if (proxiedUntil > now) return 'proxy';

  // Direct first; proxy is tried on 403 or connection failure.
  return mode === 'direct' ? 'direct' : 'direct';
}

/**
 * Decides whether a failed attempt on `currentRoute` should automatically retry over the proxy.
 * Triggers on HTTP 403 (geo/IP block) or connection failure (network/DNS/reset/timeout before response headers).
 * Never triggers when aborted, when policy is `never`/`always`, or when already on `proxy`.
 */
export function shouldFallbackToProxy(params: {
  providerId: string;
  policy?: ProviderProxyPolicy;
  isLocal?: boolean;
  baseUrl?: string;
  config?: NetworkConfig | null;
  legacyProxyUrl?: string;
  xrayRunning?: boolean;
  currentRoute: Route;
  status?: number;
  networkError?: boolean;
  timedOut?: boolean;
  signalAborted?: boolean;
}): boolean {
  const {
    providerId,
    policy: explicitPolicy,
    isLocal = false,
    baseUrl,
    config,
    legacyProxyUrl,
    xrayRunning = false,
    currentRoute,
    status,
    networkError = false,
    timedOut = false,
    signalAborted = false,
  } = params;

  if (signalAborted || isLocal || isLocalEndpointUrl(baseUrl)) return false;
  if (currentRoute !== 'direct') return false;
  if ((explicitPolicy ?? providerPolicyOf(config, providerId)) !== 'auto') return false;

  const mode: NetworkMode = config?.mode ?? (legacyProxyUrl ? 'manual' : 'system');
  if (mode === 'direct') return false;
  if (mode === 'xray' && !xrayRunning) return false;

  // HTTP 403 (Cloudflare / regional block) OR no HTTP response (connection refused/reset/DNS/connect timeout)
  if (status === 403) return true;
  if (status === undefined && (networkError || timedOut)) return true;
  return false;
}

/** Remember proxy stickiness when proxy actually answered the request. */
export function shouldRememberProxy(status: number | undefined, hasProxy: boolean): boolean {
  return hasProxy && (status === 200 || status === 429);
}

/** Clear proxy stickiness when proxy itself fails to reach the provider. */
export function shouldClearProxyStickiness(route: Route, status: number | undefined): boolean {
  return route === 'proxy' && status !== 200 && status !== 429;
}

export interface ManualProxyValidation {
  ok: boolean;
  error?: string;
  normalizedHost?: string;
  port?: number;
}

export function validateManualProxy(kind: ManualProxyKind, host: string, port: number): ManualProxyValidation {
  const h = host.trim();
  if (!h) return { ok: false, error: 'Proxy host is required (for example 127.0.0.1).' };
  if (/[\s/?#@\\]/.test(h)) return { ok: false, error: 'Proxy host must not contain spaces, scheme, or path.' };
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: 'Proxy port must be a whole number between 1 and 65535.' };
  }
  if (kind !== 'http' && kind !== 'socks5') {
    return { ok: false, error: 'Proxy protocol must be HTTP or SOCKS5.' };
  }
  return { ok: true, normalizedHost: h, port };
}

/** Formats a manual proxy URL; for SOCKS5 always emits `socks5h://` so DNS is resolved remotely at the proxy. */
export function formatManualProxyUrl(kind: ManualProxyKind, host: string, port: number, username?: string): string {
  const cleanHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const creds = username ? `${encodeURIComponent(username)}@` : '';
  const scheme = kind === 'socks5' ? 'socks5h' : 'http';
  return `${scheme}://${creds}${cleanHost}:${port}`;
}
