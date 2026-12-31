/**
 * Connection Doctor runner: for every provider, one probe without and one with the proxy, then the pure classification of `doctor.ts`.
 * No Tauri here: the probe is injected (`ai_net_probe` in the app, a fake in the tests).
 *
 * Rules
 *  - nothing is sent for a provider the user has not switched on, for a missing parameter, or when a key is known to be missing or unreadable
 *    (those rows are answered from the configuration, `buildInitialDoctorRows`);
 *  - the local model is never probed through the network;
 *  - a provider whose policy is `never` has no proxy leg, and without any proxy the proxy leg says "No proxy";
 *  - providers are tested one after another (weak machines, and a shared proxy), `Test all` stops at the next provider when cancelled.
 */
import type { RemoteConfig } from '../remote/types';
import { buildInitialDoctorRows, classifyProbe, summarizeDoctorResult, type ProbeSignal } from './doctor';
import { hasAvailableProxy, providerPolicyOf } from './routing';
import type { DoctorLegResult, DoctorProviderResult, NetworkConfig, NetworkSnapshot } from './types';

export type ProbeRoute = 'direct' | 'proxy';

export interface DoctorDeps {
  /** One `GET /models` to the provider through `route`. Must not throw for network failures: they are a `ProbeSignal`. */
  probe(providerId: string, route: ProbeRoute, signal?: AbortSignal): Promise<ProbeSignal>;
  remoteConfig(): Promise<RemoteConfig>;
  /** The saved network configuration and whether a proxy can be used right now. */
  network(): Promise<{ config: NetworkConfig; hasProxy: boolean }>;
}

/** Is there a proxy a request could use right now? (Built-in Xray also counts when it would be started by the first request.) */
export function proxyUsable(s: Pick<NetworkSnapshot, 'config' | 'systemProxy' | 'xrayStatus' | 'xrayBinary'>): boolean {
  const c = s.config;
  switch (c.mode) {
    case 'direct': return false;
    case 'system': return s.systemProxy.detected;
    case 'manual': return hasAvailableProxy(c, undefined, false);
    case 'xray': return s.xrayStatus.state === 'running' || (!!c.xrayAutoStart && !!c.xrayActiveProfile && s.xrayBinary.installed);
  }
}

const safeProbe = async (deps: DoctorDeps, id: string, route: ProbeRoute, signal?: AbortSignal): Promise<ProbeSignal> => {
  try {
    return await deps.probe(id, route, signal);
  } catch (e) {
    // The command itself failed (the proxy could not be started, the provider is off ...): show the reason, not a stack.
    return { errorCode: 'network', detail: e instanceof Error ? e.message : String(e) };
  }
};

export async function testProvider(deps: DoctorDeps, providerId: string, signal?: AbortSignal): Promise<DoctorProviderResult> {
  const [cfg, net] = await Promise.all([deps.remoteConfig(), deps.network()]);
  const rows = buildInitialDoctorRows(cfg, net.config);
  const initial = rows.find((r) => r.providerId === providerId);
  const def = cfg.catalog.providers.find((p) => p.id === providerId);
  if (!initial || !def) throw new Error(`Unknown provider ${providerId}`);
  // Decided by the configuration alone: nothing leaves the computer.
  if (initial.outcome !== 'skipped') return initial;
  if (providerId === 'local') {
    return { ...initial, outcome: 'ok', direct: { outcome: 'ok', detail: 'Local model on this computer' }, proxy: { outcome: 'skipped', detail: 'Not used for the local model' }, fixHint: 'The local model runs on this computer; no network is used.' };
  }

  const policy = providerPolicyOf(net.config, providerId);
  const opts = { keyless: def.keyless === true, hasFixedModelsOnly: !def.discover && !!def.models?.length };
  const proxyLeg = async (): Promise<DoctorLegResult> => {
    if (policy === 'never') return { outcome: 'skipped', detail: 'Policy: never use the proxy' };
    if (!net.hasProxy) return { outcome: 'not-configured', detail: 'No proxy is configured or running' };
    return classifyProbe(await safeProbe(deps, providerId, 'proxy', signal), opts);
  };
  const [direct, proxy] = await Promise.all([
    safeProbe(deps, providerId, 'direct', signal).then((s) => classifyProbe(s, opts)),
    proxyLeg(),
  ]);
  if (signal?.aborted) return { ...initial, direct: { outcome: 'skipped', detail: 'Cancelled' }, proxy: { outcome: 'skipped', detail: 'Cancelled' } };
  return summarizeDoctorResult({ def, secretState: cfg.secrets[providerId] ?? 'none', policy, direct, proxy, hasProxyConfigured: net.hasProxy });
}

export async function testAll(deps: DoctorDeps, onResult: (r: DoctorProviderResult) => void, signal: AbortSignal): Promise<void> {
  const cfg = await deps.remoteConfig();
  for (const def of cfg.catalog.providers) {
    if (signal.aborted) return;
    try {
      const r = await testProvider(deps, def.id, signal);
      if (!signal.aborted) onResult(r);
    } catch (e) {
      if (signal.aborted) return;
      throw e;
    }
  }
}
