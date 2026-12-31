// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  decideInitialRoute,
  defaultNetworkConfig,
  formatManualProxyUrl,
  hasAvailableProxy,
  isLocalEndpointUrl,
  providerPolicyOf,
  shouldClearProxyStickiness,
  shouldFallbackToProxy,
  shouldRememberProxy,
  validateManualProxy,
} from '../routing';
import { DEFAULT_MANUAL_SOCKS5_HOST, DEFAULT_MANUAL_SOCKS5_PORT, type NetworkConfig } from '../types';
import { AutoRouter } from '../../remote/router';
import type { RemoteBackend, RemoteConfig, Route, TransportEvent, TransportRequest } from '../../remote/types';

describe('Network routing decisions', () => {
  it('defaults manual proxy to v2rayN SOCKS5 127.0.0.1:10808 and formats remote DNS socks5h:// URLs', () => {
    const def = defaultNetworkConfig();
    expect(def.mode).toBe('system');
    expect(def.manualKind).toBe('socks5');
    expect(def.manualHost).toBe(DEFAULT_MANUAL_SOCKS5_HOST);
    expect(def.manualPort).toBe(DEFAULT_MANUAL_SOCKS5_PORT);
    expect(formatManualProxyUrl('socks5', '127.0.0.1', 10808)).toBe('socks5h://127.0.0.1:10808');
    expect(formatManualProxyUrl('socks5', '127.0.0.1', 10808, 'alice')).toBe('socks5h://alice@127.0.0.1:10808');
    expect(formatManualProxyUrl('http', '127.0.0.1', 10809)).toBe('http://127.0.0.1:10809');
    expect(formatManualProxyUrl('socks5', '::1', 10808)).toBe('socks5h://[::1]:10808');
  });

  it('validates manual proxy host and port strictly', () => {
    expect(validateManualProxy('socks5', '127.0.0.1', 10808)).toEqual({ ok: true, normalizedHost: '127.0.0.1', port: 10808 });
    expect(validateManualProxy('http', '', 10808).ok).toBe(false);
    expect(validateManualProxy('http', 'http://127.0.0.1', 10808).ok).toBe(false);
    expect(validateManualProxy('socks5', '127.0.0.1', 0).ok).toBe(false);
    expect(validateManualProxy('socks5', '127.0.0.1', 70000).ok).toBe(false);
  });

  it('detects local/LAN endpoints so local servers bypass proxies', () => {
    expect(isLocalEndpointUrl('http://127.0.0.1:1234/v1')).toBe(true);
    expect(isLocalEndpointUrl('http://localhost:8080/v1')).toBe(true);
    expect(isLocalEndpointUrl('http://192.168.1.50:11434/v1')).toBe(true);
    expect(isLocalEndpointUrl('https://api.groq.com/openai/v1')).toBe(false);
  });

  it('checks proxy availability per mode (Direct / System / Manual / Built-in Xray)', () => {
    expect(hasAvailableProxy({ ...defaultNetworkConfig(), mode: 'direct' })).toBe(false);
    expect(hasAvailableProxy({ ...defaultNetworkConfig(), mode: 'system' })).toBe(true);
    expect(hasAvailableProxy({ ...defaultNetworkConfig(), mode: 'manual', manualHost: '127.0.0.1', manualPort: 10808 })).toBe(true);
    expect(hasAvailableProxy({ ...defaultNetworkConfig(), mode: 'xray' }, undefined, false)).toBe(false);
    expect(hasAvailableProxy({ ...defaultNetworkConfig(), mode: 'xray' }, undefined, true)).toBe(true);
  });

  it('routes per-provider policies: Auto (direct first + fallback), Always proxy, Never', () => {
    const now = 1_000_000;
    const cfg: NetworkConfig = {
      ...defaultNetworkConfig(),
      mode: 'manual',
      providerPolicies: { groq: 'auto', openrouter: 'always', ovh: 'never' },
    };

    expect(providerPolicyOf(cfg, 'kilo')).toBe('auto');
    // Auto: direct first, proxy when sticky cache is active
    expect(decideInitialRoute({ providerId: 'groq', config: cfg, proxiedUntil: 0, now })).toBe('direct');
    expect(decideInitialRoute({ providerId: 'groq', config: cfg, proxiedUntil: now + 60_000, now })).toBe('proxy');
    // Always proxy: starts on proxy immediately
    expect(decideInitialRoute({ providerId: 'openrouter', config: cfg, proxiedUntil: 0, now })).toBe('proxy');
    // Never: always direct even with sticky entry
    expect(decideInitialRoute({ providerId: 'ovh', config: cfg, proxiedUntil: now + 60_000, now })).toBe('direct');
    // Local server: always direct
    expect(decideInitialRoute({ providerId: 'openrouter', isLocal: true, config: cfg, now })).toBe('direct');
  });

  it('triggers Direct -> Proxy fallback on HTTP 403 or connection/timeout/DNS failure, never on 401/429/200 or Never policy', () => {
    const cfg: NetworkConfig = {
      ...defaultNetworkConfig(),
      mode: 'xray',
      providerPolicies: { groq: 'auto', ovh: 'never', kilo: 'always' },
    };

    // Auto + Xray running
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: true, currentRoute: 'direct', status: 403 })).toBe(true);
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: true, currentRoute: 'direct', status: undefined, networkError: true })).toBe(true);
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: true, currentRoute: 'direct', status: undefined, timedOut: true })).toBe(true);
    // Do NOT fallback on 401 (bad key), 429 (rate limit), 200 (OK), or when aborted
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: true, currentRoute: 'direct', status: 401 })).toBe(false);
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: true, currentRoute: 'direct', status: 429 })).toBe(false);
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: true, currentRoute: 'direct', status: 200 })).toBe(false);
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: true, currentRoute: 'direct', status: 403, signalAborted: true })).toBe(false);
    // Never policy never falls back
    expect(shouldFallbackToProxy({ providerId: 'ovh', config: cfg, xrayRunning: true, currentRoute: 'direct', status: 403 })).toBe(false);
    // When Xray is NOT running, do not fallback to dead proxy
    expect(shouldFallbackToProxy({ providerId: 'groq', config: cfg, xrayRunning: false, currentRoute: 'direct', status: 403 })).toBe(false);
    // Stickiness helpers
    expect(shouldRememberProxy(200, true)).toBe(true);
    expect(shouldRememberProxy(429, true)).toBe(true);
    expect(shouldRememberProxy(403, true)).toBe(false);
    expect(shouldClearProxyStickiness('proxy', 403)).toBe(true);
    expect(shouldClearProxyStickiness('proxy', 200)).toBe(false);
    expect(shouldClearProxyStickiness('proxy', 429)).toBe(false);
  });

  it('integrates Always proxy and Never policies cleanly in AutoRouter', async () => {
    const seenRoutes: { providerId: string; route: Route | undefined }[] = [];
    const backend: RemoteBackend = {
      async config(): Promise<RemoteConfig> {
        return {
          catalog: {
            ranking: [],
            exclude: [],
            providers: [
              { id: 'always-p', enabled: true, custom: true, models: ['m1'], proxyPolicy: 'always' },
              { id: 'never-p', enabled: true, custom: true, models: ['m2'], proxyPolicy: 'never' },
            ],
            proxy: 'socks5h://127.0.0.1:10808',
          },
          user: {},
          secrets: {},
        };
      },
      async saveConfig() {},
      async setSecret() {},
      async deleteSecret() {},
      async *request(req: TransportRequest): AsyncIterable<TransportEvent> {
        seenRoutes.push({ providerId: req.providerId, route: req.route });
        if (req.route === 'direct') {
          yield { kind: 'response', status: 403, headers: {} };
          yield { kind: 'body', text: 'blocked' };
          yield { kind: 'end' };
          return;
        }
        yield { kind: 'response', status: 200, headers: { 'content-type': 'text/event-stream' } };
        yield { kind: 'sse', data: ['{"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}', '[DONE]'] };
        yield { kind: 'end' };
      },
      async appendUsage() {},
      async readUsage() { return []; },
      async clearUsage() {},
      async loadState() { return null; },
      async saveState() {},
    };

    const router = new AutoRouter(backend);
    const sig = new AbortController().signal;

    // Provider with proxyPolicy: 'always' goes straight to proxy without touching direct!
    const out1 = [];
    for await (const c of router.chat({ messages: [{ role: 'user', content: 'hi' }], model: 'always-p/m1' }, sig)) out1.push(c);
    expect(seenRoutes).toEqual([{ providerId: 'always-p', route: 'proxy' }]);

    // Provider with proxyPolicy: 'never' stays on direct even when direct returns 403!
    seenRoutes.length = 0;
    await expect(async () => {
      for await (const _ of router.chat({ messages: [{ role: 'user', content: 'hi' }], model: 'never-p/m2' }, sig)) { /* noop */ }
    }).rejects.toThrow();
    expect(seenRoutes).toEqual([{ providerId: 'never-p', route: 'direct' }]);
  });
});
