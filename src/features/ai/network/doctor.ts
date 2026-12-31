/**
 * Connection Doctor: classifies per-provider Direct and Proxy probes into clear outcomes
 * (OK, Needs API key, Invalid API key, 403 Forbidden, Timeout, DNS error, Network error, Rate limited, Missing config)
 * and generates actionable fix guidance.
 */
import type { ProviderDef, RemoteConfig, SecretState } from '../remote/types';
import type { DoctorLegResult, DoctorOutcome, DoctorProviderResult, NetworkConfig, ProviderProxyPolicy } from './types';
import { providerPolicyOf } from './routing';

export interface ProbeSignal {
  status?: number;
  errorCode?: 'dns' | 'timeout' | 'network' | 'socks5' | 'proxy-auth' | 'missing-config';
  latencyMs?: number;
  detail?: string;
}

/** Classifies a single Direct or Proxy HTTP probe response or transport error. */
export function classifyProbe(
  signal: ProbeSignal,
  opts: { keyless?: boolean; hasFixedModelsOnly?: boolean } = {},
): DoctorLegResult {
  const { status, errorCode, latencyMs, detail } = signal;

  if (errorCode === 'missing-config') {
    return { outcome: 'missing-config', latencyMs, detail: detail ?? 'Required provider parameter is missing.' };
  }
  if (errorCode === 'dns') {
    return { outcome: 'dns', latencyMs, detail: detail ?? 'DNS resolution failed.' };
  }
  if (errorCode === 'timeout') {
    return { outcome: 'timeout', latencyMs, detail: detail ?? 'Connection timed out.' };
  }
  if (errorCode === 'socks5' || errorCode === 'proxy-auth' || errorCode === 'network') {
    return { outcome: 'network', latencyMs, detail: detail ?? 'Could not connect.' };
  }

  if (status === undefined || status === 0) {
    const lower = (detail ?? '').toLowerCase();
    if (lower.includes('dns')) return { outcome: 'dns', latencyMs, detail: detail ?? 'DNS lookup failed.' };
    if (lower.includes('timeout') || lower.includes('timed out') || lower.includes('timedout')) {
      return { outcome: 'timeout', latencyMs, detail: detail ?? 'Connection timed out.' };
    }
    return { outcome: 'network', latencyMs, detail: detail ?? 'Connection failed.' };
  }

  if (status === 401 || status === 402) {
    return {
      outcome: 'bad-key',
      httpStatus: status,
      latencyMs,
      detail: status === 402 ? 'HTTP 402 (payment / active API plan required).' : 'HTTP 401 (API key rejected).',
    };
  }
  if (status === 403) {
    return { outcome: 'forbidden', httpStatus: 403, latencyMs, detail: 'HTTP 403 Forbidden (geo-block or IP restriction).' };
  }
  if (status === 429) {
    // A 429 proves the endpoint was reached and the key (if any) was accepted!
    return { outcome: 'ok', httpStatus: 429, latencyMs, detail: 'Reachable (HTTP 429 rate-limited right now).' };
  }
  if (status >= 200 && status < 300) {
    return { outcome: 'ok', httpStatus: status, latencyMs };
  }
  if ((status === 404 || status === 405) && opts.hasFixedModelsOnly) {
    // Providers like Cloudflare Workers AI do not expose GET /models; getting HTTP 404/405 proves TLS + endpoint reachability.
    return { outcome: 'ok', httpStatus: status, latencyMs, detail: 'Endpoint reachable (model list checked on first chat).' };
  }
  return { outcome: 'network', httpStatus: status, latencyMs, detail: `Unexpected HTTP ${status}${detail ? `: ${detail}` : ''}` };
}

/** Short English label for badges and table cells in Connection Doctor. */
export function outcomeLabel(outcome: DoctorOutcome, httpStatus?: number): string {
  switch (outcome) {
    case 'ok':
      return httpStatus === 429 ? 'OK (429)' : 'OK';
    case 'needs-key':
      return 'Needs API key';
    case 'bad-key':
      return httpStatus === 402 ? 'Plan / billing (402)' : 'Invalid key (401)';
    case 'forbidden':
      return '403 Forbidden';
    case 'timeout':
      return 'Timeout';
    case 'dns':
      return 'DNS error';
    case 'network':
      return 'Connection error';
    case 'rate-limited':
      return 'Rate limited';
    case 'missing-config':
      return 'Missing config';
    case 'disabled':
      return 'Disabled';
    case 'not-configured':
      return 'No proxy';
    case 'skipped':
      return 'Skipped';
  }
}

/** Combines Direct + Proxy probe results with provider configuration to compute overall outcome, route recommendation, and fix guidance. */
export function summarizeDoctorResult(input: {
  def: ProviderDef;
  secretState: SecretState;
  policy?: ProviderProxyPolicy;
  direct: DoctorLegResult;
  proxy: DoctorLegResult;
  hasProxyConfigured: boolean;
  missingParam?: string;
}): DoctorProviderResult {
  const { def, secretState, policy = 'auto', direct, proxy, hasProxyConfigured, missingParam } = input;
  const keyless = def.keyless === true || def.id === 'local';
  const needsKey = !keyless && !def.custom;

  // 1. Missing required parameter (e.g. Cloudflare account_id)
  if (missingParam) {
    const leg: DoctorLegResult = {
      outcome: 'missing-config',
      detail: `Missing "${missingParam}" parameter in data/ai/providers.json.`,
    };
    return {
      providerId: def.id,
      providerName: def.name ?? def.id,
      enabled: def.enabled === true,
      policy,
      keyless,
      secretState,
      signup: def.signup,
      direct: leg,
      proxy: { outcome: 'skipped' },
      outcome: 'missing-config',
      recommendedRoute: 'none',
      fixHint: `Set "${missingParam}" for ${def.name ?? def.id} in data/ai/providers.json before testing.`,
    };
  }

  // 2. Unusable stored secret (wrong server origin or unreadable DPAPI file)
  if (secretState === 'otherAddress' || secretState === 'unreadable') {
    const leg: DoctorLegResult = {
      outcome: 'bad-key',
      detail: secretState === 'otherAddress' ? 'Saved key belongs to a different base URL.' : 'Saved key cannot be decrypted on this Windows account.',
    };
    return {
      providerId: def.id,
      providerName: def.name ?? def.id,
      enabled: def.enabled === true,
      policy,
      keyless,
      secretState,
      signup: def.signup,
      direct: leg,
      proxy: { outcome: 'skipped' },
      outcome: 'bad-key',
      recommendedRoute: 'none',
      fixHint:
        secretState === 'otherAddress'
          ? 'The stored API key was bound to another address. Re-enter the key for the current provider URL.'
          : 'The encrypted key file could not be decrypted (copied from another PC/account). Re-enter the API key.',
    };
  }

  // 3. Provider requires a key and none is saved
  if (secretState === 'none' && needsKey) {
    const leg: DoctorLegResult = { outcome: 'needs-key', detail: 'No API key saved in data/secrets/.' };
    return {
      providerId: def.id,
      providerName: def.name ?? def.id,
      enabled: def.enabled === true,
      policy,
      keyless,
      secretState,
      signup: def.signup,
      direct: leg,
      proxy: hasProxyConfigured ? { outcome: 'skipped' } : { outcome: 'not-configured' },
      outcome: 'needs-key',
      recommendedRoute: 'none',
      fixHint: def.signup
        ? `Create an API key at ${def.signup} and save it (encrypted with Windows DPAPI in data/secrets/).`
        : 'Save an API key for this provider (encrypted with Windows DPAPI in data/secrets/).',
    };
  }

  // 4. Both direct and proxy tested (or direct tested when no proxy)
  const directOk = direct.outcome === 'ok';
  const proxyOk = proxy.outcome === 'ok';

  let outcome: DoctorOutcome;
  let recommendedRoute: 'direct' | 'proxy' | 'none';
  let fixHint: string;

  if (directOk && policy !== 'always') {
    outcome = 'ok';
    recommendedRoute = 'direct';
    fixHint = proxyOk
      ? 'Direct connection works. Keep routing on Auto (direct first, automatic proxy fallback).'
      : 'Direct connection works without needing a proxy.';
  } else if (proxyOk) {
    outcome = 'ok';
    recommendedRoute = 'proxy';
    if (direct.outcome === 'forbidden') {
      fixHint = 'Direct access is blocked (HTTP 403), but the proxy works. Use Auto or Always proxy mode.';
    } else if (direct.outcome === 'dns') {
      fixHint = 'Local DNS failed, but the proxy works with remote DNS (SOCKS5/Xray). Keep proxy enabled.';
    } else if (direct.outcome === 'timeout' || direct.outcome === 'network') {
      fixHint = 'Direct connection is filtered or unreachable, but the proxy works. Keep Built-in Xray or manual proxy active.';
    } else {
      fixHint = 'Reachable via proxy. Set this provider to Always proxy for faster responses.';
    }
  } else if (direct.outcome === 'bad-key' || proxy.outcome === 'bad-key') {
    outcome = 'bad-key';
    recommendedRoute = 'none';
    fixHint =
      direct.httpStatus === 402 || proxy.httpStatus === 402
        ? 'This provider returned HTTP 402 (free tier does not include API access; check billing/plan).'
        : 'The provider rejected the API key (HTTP 401). Revoke the old key, generate a new one, and save it again.';
  } else if (direct.outcome === 'forbidden' && proxy.outcome === 'forbidden') {
    outcome = 'forbidden';
    recommendedRoute = 'none';
    fixHint = 'Both Direct and Proxy received HTTP 403. Your proxy exit region may also be blocked; try a different Xray/v2ray server.';
  } else if (direct.outcome === 'forbidden') {
    outcome = 'forbidden';
    recommendedRoute = hasProxyConfigured ? 'proxy' : 'none';
    fixHint = hasProxyConfigured
      ? 'Direct access returned HTTP 403 (geo-block). Switch mode to Built-in Xray, SOCKS5, or HTTP proxy, or set policy to Always proxy.'
      : 'Direct access returned HTTP 403 (geo-block). Configure Built-in Xray or a manual SOCKS5/HTTP proxy above.';
  } else if (direct.outcome === 'dns' && (proxy.outcome === 'not-configured' || proxy.outcome === 'skipped')) {
    outcome = 'dns';
    recommendedRoute = 'none';
    fixHint = 'DNS lookup failed on this PC. Enable Built-in Xray or SOCKS5 (remote DNS) to bypass local DNS filtering.';
  } else if (proxy.outcome === 'dns' && direct.outcome === 'dns') {
    outcome = 'dns';
    recommendedRoute = 'none';
    fixHint = 'DNS failed on both routes. Check your internet connection or try a proxy with remote DNS (SOCKS5/Xray).';
  } else if (direct.outcome === 'timeout' && (proxy.outcome === 'not-configured' || proxy.outcome === 'skipped')) {
    outcome = 'timeout';
    recommendedRoute = 'none';
    fixHint = 'Direct connection timed out (endpoint may be filtered). Configure Built-in Xray or v2rayN SOCKS5 (127.0.0.1:10808).' ;
  } else if (proxy.outcome === 'timeout') {
    outcome = 'timeout';
    recommendedRoute = 'none';
    fixHint = direct.outcome === 'ok'
      ? 'Proxy timed out, while Direct works. Switch to Direct or choose a faster Xray profile.'
      : 'Both Direct and Proxy timed out. Check that v2rayN / Built-in Xray is running and select a working profile.';
  } else {
    outcome = 'network';
    recommendedRoute = 'none';
    if (!hasProxyConfigured) {
      fixHint = 'Could not connect directly. If your network filters AI APIs, enable Built-in Xray or manual SOCKS5/HTTP proxy.';
    } else if (proxy.detail) {
      fixHint = `Connection failed (${proxy.detail}). Verify that your local proxy or Built-in Xray profile is running and reachable.`;
    } else {
      fixHint = 'Connection failed on both routes. Check firewall/proxy settings and re-test.';
    }
  }

  return {
    providerId: def.id,
    providerName: def.name ?? def.id,
    enabled: def.enabled === true,
    policy,
    keyless,
    secretState,
    signup: def.signup,
    direct,
    proxy,
    outcome,
    recommendedRoute,
    fixHint,
  };
}

/** Helper to inspect all providers in a `RemoteConfig` and produce an initial Doctor table before live probing. */
export function buildInitialDoctorRows(cfg: RemoteConfig, netConfig?: NetworkConfig | null): DoctorProviderResult[] {
  return cfg.catalog.providers.map((def) => {
    const secretState: SecretState = cfg.secrets[def.id] ?? 'none';
    const policy = providerPolicyOf(netConfig, def.id);
    const keyless = def.keyless === true || def.id === 'local';
    const needsKey = !keyless && !def.custom;
    const missingParam = (def.needs ?? []).find((n) => !def.params?.[n]?.trim());

    if (missingParam) {
      return summarizeDoctorResult({
        def,
        secretState,
        policy,
        direct: { outcome: 'missing-config' },
        proxy: { outcome: 'skipped' },
        hasProxyConfigured: false,
        missingParam,
      });
    }
    if (secretState === 'otherAddress' || secretState === 'unreadable') {
      return summarizeDoctorResult({
        def,
        secretState,
        policy,
        direct: { outcome: 'bad-key' },
        proxy: { outcome: 'skipped' },
        hasProxyConfigured: false,
      });
    }
    if (secretState === 'none' && needsKey) {
      return summarizeDoctorResult({
        def,
        secretState,
        policy,
        direct: { outcome: 'needs-key' },
        proxy: { outcome: 'skipped' },
        hasProxyConfigured: false,
      });
    }
    return {
      providerId: def.id,
      providerName: def.name ?? def.id,
      enabled: def.enabled === true,
      policy,
      keyless,
      secretState,
      signup: def.signup,
      direct: { outcome: def.id === 'local' ? 'ok' : 'skipped', detail: def.id === 'local' ? 'Local loopback model' : 'Not tested yet' },
      proxy: { outcome: 'skipped', detail: 'Not tested yet' },
      outcome: def.enabled === true ? 'skipped' : 'disabled',
      recommendedRoute: 'direct',
      fixHint: def.enabled === true
        ? 'Click Test to check Direct and Proxy reachability.'
        : 'Switch this provider on in data/ai/providers.json (or chat settings) to use it.',
    };
  });
}

export function formatLatency(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms)) return '—';
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}
