/** The Rust side (`ai_remote_*`, `ai_http_*`, `ai_usage_*`, `ai_secret_*`). No listener exists while no request is running. */
import { proxyUsable } from '../network/doctorRunner';
import type { NetworkSnapshot } from '../network/types';
import { tauriIpc, type Ipc } from '../providers/local/tauriBackend';
import type { RemoteBackend, RemoteConfig, TransportEvent, TransportRequest, UsageRecord, UserConfig } from './types';

type Wire = { requestId: string; kind: string; status?: number | null; headers?: Record<string, string> | null; data?: string[] | null; text?: string | null; message?: string | null };

let seq = 0;

export class TauriRemoteBackend implements RemoteBackend {
  private proxyCache: { at: number; value: boolean } | null = null;

  constructor(private readonly ipc: Ipc = tauriIpc()) {}

  /** Can a request use a proxy right now (AI ▸ Network)? Cached for 15 s: the answer is asked before every request. */
  async hasActiveProxy(): Promise<boolean> {
    if (this.proxyCache && Date.now() - this.proxyCache.at < 15_000) return this.proxyCache.value;
    const value = proxyUsable(await this.ipc.invoke<NetworkSnapshot>('ai_net_snapshot'));
    this.proxyCache = { at: Date.now(), value };
    return value;
  }

  config(): Promise<RemoteConfig> { return this.ipc.invoke('ai_remote_config'); }
  saveConfig(config: UserConfig): Promise<void> { return this.ipc.invoke('ai_remote_save_config', { config }); }
  setSecret(providerId: string, key: string): Promise<void> { return this.ipc.invoke('ai_secret_set', { providerId, key }); }
  deleteSecret(providerId: string): Promise<void> { return this.ipc.invoke('ai_secret_delete', { providerId }); }
  appendUsage(record: UsageRecord): Promise<void> { return this.ipc.invoke('ai_usage_append', { record }); }
  readUsage(sinceMs: number): Promise<UsageRecord[]> { return this.ipc.invoke('ai_usage_read', { sinceMs }); }
  clearUsage(): Promise<void> { return this.ipc.invoke('ai_usage_clear'); }
  loadState(): Promise<unknown> { return this.ipc.invoke('ai_usage_state_load'); }
  saveState(value: unknown): Promise<void> { return this.ipc.invoke('ai_usage_state_save', { value }); }

  async *request(req: TransportRequest, signal: AbortSignal): AsyncIterable<TransportEvent> {
    if (signal.aborted) return;
    const requestId = `h${Date.now().toString(36)}-${(++seq).toString(36)}`;
    const queue: Wire[] = [];
    let wake: (() => void) | null = null;
    const unlisten = await this.ipc.listen<Wire>('ai://remote', (e) => {
      if (e.requestId === requestId) { queue.push(e); wake?.(); }
    });
    const cancel = (): void => void this.ipc.invoke('ai_http_cancel', { requestId }).catch(() => undefined);
    const onAbort = (): void => { cancel(); wake?.(); };
    signal.addEventListener('abort', onAbort, { once: true });
    let finished = false;
    try {
      if (signal.aborted) return;
      await this.ipc.invoke('ai_http_start', {
        request: { requestId, providerId: req.providerId, kind: req.kind, body: req.body, route: req.route, local: req.local },
      });
      if (signal.aborted) cancel(); // the abort may have raced the start
      for (;;) {
        while (queue.length && !signal.aborted) {
          const e = queue.shift()!;
          if (e.kind === 'response') yield { kind: 'response', status: e.status ?? 0, headers: e.headers ?? {} };
          else if (e.kind === 'sse') yield { kind: 'sse', data: e.data ?? [] };
          else if (e.kind === 'body') yield { kind: 'body', text: e.text ?? '' };
          else {
            finished = true;
            if (e.kind === 'error') yield { kind: 'error', message: e.message ?? 'error' };
            else if (e.kind === 'end') yield { kind: 'end' };
            return;
          }
        }
        if (signal.aborted) return;
        await new Promise<void>((resolve) => { wake = resolve; if (queue.length || signal.aborted) resolve(); });
        wake = null;
      }
    } finally {
      if (!finished && !signal.aborted) cancel(); // the consumer stopped early
      signal.removeEventListener('abort', onAbort);
      unlisten();
    }
  }
}
