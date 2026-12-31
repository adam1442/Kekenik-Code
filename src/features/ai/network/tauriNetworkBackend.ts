/**
 * The Rust side of AI ▸ Network (`ai_net_*`, `ai_xray_*`; contract: docs/ai-chat/NETWORK.md). This is the only file that knows the
 * command names. Nothing is started or listened to until a method is called; `subscribe*` return the function that removes the listener.
 */
import { tauriIpc, type Ipc } from '../providers/local/tauriBackend';
import { TauriRemoteBackend } from '../remote/tauriBackend';
import type { RemoteBackend, UserConfig } from '../remote/types';
import type { ProbeSignal } from './doctor';
import { testAll, testProvider, proxyUsable, type DoctorDeps, type ProbeRoute } from './doctorRunner';
import type {
  DoctorProviderResult, NetworkBackend, NetworkConfig, NetworkSnapshot, SystemProxyInfo, XrayImportResult, XrayLatencyResult, XrayStatus,
} from './types';

export interface XrayProgress {
  target: string;
  state: 'downloading' | 'verifying' | 'extracting' | 'ready' | 'failed' | 'cancelled';
  receivedBytes: number;
  totalBytes: number;
  message: string;
  error?: string | null;
}

export type ProviderPolicies = NetworkConfig['providerPolicies'];

/**
 * The router reads `proxyPolicy` from the provider entries of data/ai/providers.json, the page keeps the same value in the network
 * configuration. This writes the entries that differ (the Rust side merges every field of a user entry into the catalog).
 */
export async function syncProviderPolicies(remote: Pick<RemoteBackend, 'config' | 'saveConfig'>, policies: ProviderPolicies): Promise<boolean> {
  const { catalog, user } = await remote.config();
  const providers = [...(user.providers ?? [])];
  let changed = false;
  for (const def of catalog.providers) {
    const want = policies[def.id] ?? 'auto';
    if ((def.proxyPolicy ?? 'auto') === want) continue;
    const i = providers.findIndex((p) => p.id === def.id);
    if (i < 0) providers.push({ id: def.id, proxyPolicy: want });
    else providers[i] = { ...providers[i]!, proxyPolicy: want };
    changed = true;
  }
  if (changed) await remote.saveConfig({ ...user, providers } as UserConfig);
  return changed;
}

export class TauriNetworkBackend implements NetworkBackend {
  constructor(
    private readonly ipc: Ipc = tauriIpc(),
    private readonly remote: RemoteBackend = new TauriRemoteBackend(ipc),
  ) {}

  getSnapshot(): Promise<NetworkSnapshot> { return this.ipc.invoke('ai_net_snapshot'); }

  async saveNetwork(input: { config: NetworkConfig; manualUsername?: string; manualPassword?: string; clearManualAuth?: boolean }): Promise<NetworkSnapshot> {
    const snap = await this.ipc.invoke<NetworkSnapshot>('ai_net_save', { ...input });
    await syncProviderPolicies(this.remote, input.config.providerPolicies);
    return snap;
  }

  detectSystemProxy(): Promise<SystemProxyInfo> { return this.ipc.invoke('ai_net_detect_system_proxy'); }
  installXray(): Promise<void> { return this.ipc.invoke('ai_xray_install'); }
  cancelDownload(target: string): Promise<void> { return this.ipc.invoke('ai_xray_cancel', { target }); }
  importXrayZip(path: string): Promise<void> { return this.ipc.invoke('ai_xray_import_zip', { path }); }
  importXrayLinks(text: string): Promise<XrayImportResult> { return this.ipc.invoke('ai_xray_import_links', { text }); }
  importXraySubscription(url: string, useProxy: boolean): Promise<XrayImportResult> { return this.ipc.invoke('ai_xray_import_subscription', { url, useProxy }); }
  importXrayJson(name: string | undefined, json: string): Promise<XrayImportResult> { return this.ipc.invoke('ai_xray_import_json', { name, json }); }
  selectXrayProfile(profileId: string): Promise<NetworkSnapshot> { return this.ipc.invoke('ai_xray_select', { profileId }); }
  deleteXrayProfile(profileId: string): Promise<NetworkSnapshot> { return this.ipc.invoke('ai_xray_delete', { profileId }); }
  renameXrayProfile(profileId: string, name: string): Promise<NetworkSnapshot> { return this.ipc.invoke('ai_xray_rename', { profileId, name }); }
  startXray(profileId?: string): Promise<XrayStatus> { return this.ipc.invoke('ai_xray_start', { profileId }); }
  stopXray(): Promise<XrayStatus> { return this.ipc.invoke('ai_xray_stop'); }
  testXrayProfile(profileId: string): Promise<XrayLatencyResult> { return this.ipc.invoke('ai_xray_test', { profileId }); }
  getXrayLogs(): Promise<string[]> { return this.ipc.invoke('ai_xray_logs'); }
  clearXrayLogs(): Promise<void> { return this.ipc.invoke('ai_xray_clear_logs'); }

  subscribeStatus(onStatus: (status: XrayStatus) => void): Promise<() => void> {
    return this.ipc.listen<XrayStatus>('ai://xray-status', onStatus);
  }

  /** Download / unpack progress of the Xray binary. */
  subscribeProgress(on: (p: XrayProgress) => void): Promise<() => void> {
    return this.ipc.listen<XrayProgress>('ai://xray-progress', (p) => { if (p.target === 'xray') on(p); });
  }

  // ------------------------------------------------------------------------------------------ Connection Doctor

  private deps(): DoctorDeps {
    return {
      probe: (providerId: string, route: ProbeRoute, signal?: AbortSignal): Promise<ProbeSignal> => {
        if (signal?.aborted) return Promise.resolve({ errorCode: 'network', detail: 'Cancelled' });
        return this.ipc.invoke<ProbeSignal>('ai_net_probe', { providerId, route });
      },
      remoteConfig: () => this.remote.config(),
      network: async () => {
        const s = await this.getSnapshot();
        return { config: s.config, hasProxy: proxyUsable(s) };
      },
    };
  }

  testDoctorProvider(providerId: string, signal?: AbortSignal): Promise<DoctorProviderResult> {
    return testProvider(this.deps(), providerId, signal);
  }

  /** Results arrive one provider at a time through `onResult`; `signal` stops the run before the next provider. */
  testDoctorAll(_requestId: string, onResult: (r: DoctorProviderResult) => void, signal: AbortSignal): Promise<void> {
    return testAll(this.deps(), onResult, signal);
  }
}
