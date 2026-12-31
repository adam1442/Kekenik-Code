// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { Ipc } from '../../providers/local/tauriBackend';
import type { Catalog, RemoteBackend, RemoteConfig, UserConfig } from '../../remote/types';
import { syncProviderPolicies, TauriNetworkBackend } from '../tauriNetworkBackend';
import { defaultNetworkConfig } from '../routing';

function fakeIpc(answers: Record<string, unknown> = {}) {
  const calls: { cmd: string; args?: Record<string, unknown> }[] = [];
  const listeners = new Map<string, (p: never) => void>();
  const ipc: Ipc = {
    async invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
      calls.push({ cmd, args });
      return answers[cmd] as T;
    },
    async listen<T>(event: string, cb: (payload: T) => void) {
      listeners.set(event, cb as never);
      return () => { listeners.delete(event); };
    },
  };
  return { ipc, calls, listeners };
}

const catalog = (providers: Catalog['providers']): Catalog => ({ ranking: [], exclude: [], providers });
function fakeRemote(providers: Catalog['providers'], user: UserConfig = {}) {
  const saved: UserConfig[] = [];
  const remote: Pick<RemoteBackend, 'config' | 'saveConfig'> = {
    async config(): Promise<RemoteConfig> { return { catalog: catalog(providers), user, secrets: {} }; },
    async saveConfig(u: UserConfig) { saved.push(u); },
  };
  return { remote, saved };
}

describe('TauriNetworkBackend', () => {
  it('maps every method to its command with the documented arguments', async () => {
    const { ipc, calls } = fakeIpc({ ai_net_snapshot: { config: defaultNetworkConfig() } });
    const { remote } = fakeRemote([]);
    const b = new TauriNetworkBackend(ipc, remote as RemoteBackend);
    await b.getSnapshot();
    await b.detectSystemProxy();
    await b.installXray();
    await b.cancelDownload('xray');
    await b.importXrayZip('C:/x/Xray-windows-64.zip');
    await b.importXrayLinks('vless://x');
    await b.importXraySubscription('https://sub.example/x', true);
    await b.importXrayJson('n', '{}');
    await b.selectXrayProfile('p1');
    await b.deleteXrayProfile('p1');
    await b.renameXrayProfile('p1', 'New');
    await b.startXray('p1');
    await b.stopXray();
    await b.testXrayProfile('p1');
    await b.getXrayLogs();
    await b.clearXrayLogs();
    expect(calls.map((c) => c.cmd)).toEqual([
      'ai_net_snapshot', 'ai_net_detect_system_proxy', 'ai_xray_install', 'ai_xray_cancel', 'ai_xray_import_zip', 'ai_xray_import_links',
      'ai_xray_import_subscription', 'ai_xray_import_json', 'ai_xray_select', 'ai_xray_delete', 'ai_xray_rename', 'ai_xray_start', 'ai_xray_stop',
      'ai_xray_test', 'ai_xray_logs', 'ai_xray_clear_logs',
    ]);
    expect(calls[3]!.args).toEqual({ target: 'xray' });
    expect(calls[6]!.args).toEqual({ url: 'https://sub.example/x', useProxy: true });
    expect(calls[10]!.args).toEqual({ profileId: 'p1', name: 'New' });
  });

  it('listeners exist only between subscribe and unsubscribe; progress of other downloads is ignored', async () => {
    const { ipc, listeners } = fakeIpc();
    const b = new TauriNetworkBackend(ipc, fakeRemote([]).remote as RemoteBackend);
    expect(listeners.size).toBe(0);
    const got: string[] = [];
    const off = await b.subscribeProgress((p) => got.push(p.state));
    const offStatus = await b.subscribeStatus(() => undefined);
    expect([...listeners.keys()].sort()).toEqual(['ai://xray-progress', 'ai://xray-status']);
    listeners.get('ai://xray-progress')!({ target: 'engine', state: 'downloading' } as never);
    listeners.get('ai://xray-progress')!({ target: 'xray', state: 'verifying' } as never);
    expect(got).toEqual(['verifying']);
    off();
    offStatus();
    expect(listeners.size).toBe(0);
  });

  it('the Doctor asks the Rust side for one probe per leg and never sends a key or an address', async () => {
    const providers = [{ id: 'kilo', name: 'Kilo', baseUrl: 'https://k.example/v1', keyless: true, enabled: true, discover: {} }];
    const { ipc, calls } = fakeIpc({
      ai_net_snapshot: { config: { ...defaultNetworkConfig(), mode: 'manual' }, systemProxy: { detected: false, source: 'none' }, xrayStatus: { state: 'stopped' }, xrayBinary: { installed: false } },
      ai_net_probe: { status: 200, latencyMs: 80 },
    });
    const b = new TauriNetworkBackend(ipc, fakeRemote(providers).remote as RemoteBackend);
    const r = await b.testDoctorProvider('kilo');
    expect(r.outcome).toBe('ok');
    const probes = calls.filter((c) => c.cmd === 'ai_net_probe').map((c) => c.args);
    expect(probes).toEqual(expect.arrayContaining([{ providerId: 'kilo', route: 'direct' }, { providerId: 'kilo', route: 'proxy' }]));
    expect(probes).toHaveLength(2);
  });

  it('saving the network also writes changed provider policies to providers.json (what the router reads)', async () => {
    const providers = [{ id: 'groq', name: 'Groq', baseUrl: 'https://g/v1' }, { id: 'kilo', name: 'Kilo', baseUrl: 'https://k/v1', proxyPolicy: 'always' as const }];
    const { ipc, calls } = fakeIpc({ ai_net_save: { config: defaultNetworkConfig() } });
    const { remote, saved } = fakeRemote(providers, { providers: [{ id: 'kilo', enabled: true }] });
    const b = new TauriNetworkBackend(ipc, remote as RemoteBackend);
    await b.saveNetwork({ config: { ...defaultNetworkConfig(), providerPolicies: { groq: 'never', kilo: 'auto' } } });
    expect(calls[0]!.cmd).toBe('ai_net_save');
    expect(saved).toHaveLength(1);
    expect(saved[0]!.providers).toEqual([{ id: 'kilo', enabled: true, proxyPolicy: 'auto' }, { id: 'groq', proxyPolicy: 'never' }]);
  });

  it('nothing is written when the policies already match', async () => {
    const { remote, saved } = fakeRemote([{ id: 'groq', baseUrl: 'https://g/v1', proxyPolicy: 'never' }]);
    expect(await syncProviderPolicies(remote, { groq: 'never' })).toBe(false);
    expect(await syncProviderPolicies(remote, {})).toBe(true); // back to auto
    expect(saved).toHaveLength(1);
  });
});
