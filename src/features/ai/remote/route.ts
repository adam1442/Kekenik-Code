/**
 * Smart routing: direct first, the proxy only when the provider refuses (403) or cannot be reached.
 * This is the plan; Rust (`network/config.rs`) enforces the same policy and knows the proxy address.
 */
import type { NetworkRouting, ProviderDef, RemoteConfig, Route } from './types';

export interface RoutePlan {
  route: Route;
  /** A failed direct attempt may be repeated through the proxy. */
  fallback: boolean;
}

export function networkOf(cfg: RemoteConfig): NetworkRouting {
  return cfg.network ?? { mode: cfg.catalog.proxy ? 'manual' : 'system', proxyReady: !!cfg.catalog.proxy, providers: {} };
}

/** `remembered`: the proxy worked for this provider recently and the direct way did not. */
export function planRoute(cfg: RemoteConfig, def: ProviderDef, remembered: boolean): RoutePlan {
  const net = networkOf(cfg);
  const direct: RoutePlan = { route: 'direct', fallback: false };
  // Servers on this PC or the local network are never reached through a proxy.
  if (def.id === 'local' || def.baseUrl?.startsWith('http://') || net.mode === 'direct') return direct;
  const policy = net.providers[def.id] ?? 'auto';
  if (policy === 'direct') return direct;
  if (policy === 'proxy') return { route: 'proxy', fallback: false };
  if (!net.proxyReady) return direct;
  return remembered ? { route: 'proxy', fallback: false } : { route: 'direct', fallback: true };
}

/** Raised when the network settings change, so that a running router forgets its cached configuration. */
let revision = 0;
export const networkChanged = (): void => void revision++;
export const networkRevision = (): number => revision;
