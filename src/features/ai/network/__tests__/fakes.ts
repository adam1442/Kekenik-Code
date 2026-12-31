import type { NetStatus, NetworkBackend, NetworkConfig, ProbePath, ProbeResult } from '../types';
import type { ProviderDef, RemoteConfig } from '../../remote/types';

export const config = (patch: Partial<NetworkConfig> = {}): NetworkConfig => ({ mode: 'manual', manual: { kind: 'socks5', host: '127.0.0.1', port: 10808 }, providers: {}, ...patch });

export const probe = (status: number | null, extra: Partial<ProbeResult> = {}): ProbeResult => ({ status, error: null, detail: '', latencyMs: 120, keySent: true, ...extra });

export const provider = (id: string, extra: Partial<ProviderDef> = {}): ProviderDef => ({ id, name: id.toUpperCase(), baseUrl: `https://${id}.example/v1`, enabled: true, ...extra });

export class FakeNetwork implements NetworkBackend {
  calls: unknown[][] = [];
  status: NetStatus = {
    config: config(),
    systemProxy: false,
    xray: { installed: true, tag: 'v26.12.31', asset: 'Xray-windows-64.zip', status: { running: false, port: null, profileId: null, error: null } },
    profiles: [{ id: 'p1', name: 'سرور من', protocol: 'vless', address: 'a.example', port: 443, network: 'raw', security: 'reality', warnings: [], subscription: null }],
    subscriptions: [],
    active: 'p1',
    storeError: null,
  };
  defs: ProviderDef[] = [provider('groq'), provider('gemini', { enabled: false }), provider('local')];
  answers: (id: string, path: ProbePath) => ProbeResult = () => probe(200);

  async state() { return structuredClone(this.status); }
  async providers(): Promise<RemoteConfig> { return { catalog: { ranking: [], exclude: [], providers: this.defs }, user: {}, secrets: {} }; }
  async saveConfig(c: NetworkConfig) { this.calls.push(['save', c]); this.status.config = c; }
  async probe(id: string, path: ProbePath) { this.calls.push(['probe', id, path]); return this.answers(id, path); }
  async importText(text: string) { this.calls.push(['import', text]); return { added: 1, errors: ['line 2: ShadowsocksR (ssr://) is not supported'] }; }
  async importFile(path: string) { this.calls.push(['file', path]); return { added: 1, errors: [] }; }
  async subscription(req: object) { this.calls.push(['subscription', req]); return { added: 3, errors: [] }; }
  async remove(kind: string, id: string) { this.calls.push(['remove', kind, id]); }
  async select(id: string) { this.calls.push(['select', id]); }
  async start() { this.calls.push(['start']); this.status.xray.status = { running: true, port: 5555, profileId: 'p1', error: null }; }
  async stop() { this.calls.push(['stop']); }
  async log() { return ['[Warning] ***']; }
  async latency(id: string) { this.calls.push(['latency', id]); return 321; }
  async install(zip: string | null) { this.calls.push(['install', zip]); }
  async cancelInstall() { this.calls.push(['cancel']); }
  async pickFile() { return 'C:/Downloads/Xray-windows-64.zip'; }
}
