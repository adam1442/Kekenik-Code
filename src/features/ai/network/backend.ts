/** Tauri adapter. A listener exists only while a download runs. */
import { platformReady } from '@/app/services';
import { tauriIpc, type Ipc } from '../providers/local/tauriBackend';
import type { RemoteConfig } from '../remote/types';
import type { ImportResult, NetStatus, NetworkBackend, NetworkConfig, ProbePath, ProbeResult } from './types';

export class TauriNetworkBackend implements NetworkBackend {
  constructor(private readonly ipc: Ipc = tauriIpc()) {}

  state(): Promise<NetStatus> { return this.ipc.invoke('ai_net_state'); }
  providers(): Promise<RemoteConfig> { return this.ipc.invoke('ai_remote_config'); }
  saveConfig(config: NetworkConfig): Promise<void> { return this.ipc.invoke('ai_net_save_config', { config }); }
  probe(providerId: string, path: ProbePath): Promise<ProbeResult> { return this.ipc.invoke('ai_net_probe', { providerId, path }); }
  importText(text: string): Promise<ImportResult> { return this.ipc.invoke('ai_xray_import', { text }); }
  importFile(path: string): Promise<ImportResult> { return this.ipc.invoke('ai_xray_import_file', { path }); }
  subscription(req: { id?: string; name?: string; url?: string }): Promise<ImportResult> { return this.ipc.invoke('ai_xray_subscription', req); }
  remove(kind: 'server' | 'subscription', id: string): Promise<void> { return this.ipc.invoke('ai_xray_remove', { kind, id }); }
  select(id: string): Promise<void> { return this.ipc.invoke('ai_xray_select', { id }); }
  start(): Promise<void> { return this.ipc.invoke('ai_xray_start'); }
  stop(): Promise<void> { return this.ipc.invoke('ai_xray_stop'); }
  log(): Promise<string[]> { return this.ipc.invoke('ai_xray_log'); }
  latency(id: string): Promise<number> { return this.ipc.invoke('ai_xray_latency', { id }); }
  cancelInstall(): Promise<void> { return this.ipc.invoke('ai_xray_cancel'); }

  async install(zipPath: string | null, onProgress: (received: number, total: number) => void): Promise<void> {
    const unlisten = await this.ipc.listen<{ received: number; total: number }>('ai://xray', (p) => onProgress(p.received, p.total));
    try {
      await this.ipc.invoke('ai_xray_install', { zipPath });
    } finally {
      unlisten();
    }
  }

  async pickFile(title: string, name: string, extensions: string[]): Promise<string | null> {
    const platform = await platformReady;
    return platform.dialog.pickFile({ title, filters: [{ name, extensions }] });
  }
}
