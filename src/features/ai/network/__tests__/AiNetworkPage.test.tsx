// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', () => ({ platformReady: Promise.resolve({ dialog: { pickFile: async () => 'C:/x/Xray-windows-64.zip' }, fs: { readBytes: async () => new Uint8Array() } }) }));

import AiNetworkPage, { classifyInput, type PageBackend } from '../AiNetworkPage';
import { defaultNetworkConfig } from '../routing';
import type { DoctorProviderResult, NetworkSnapshot, XrayStatus } from '../types';
import type { RemoteConfig } from '../../remote/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LINK = 'vless://11111111-2222-3333-4444-555555555555@example.com:443?security=tls&sni=example.com&type=ws&path=%2F#Test';

const snapshot = (over: Partial<NetworkSnapshot> = {}): NetworkSnapshot => ({
  config: defaultNetworkConfig(),
  hasManualAuth: false,
  systemProxy: { detected: false, source: 'none' },
  xrayBinary: { installed: true, tag: 'v26.12.31', missing: [], sizeBytes: 17_187_063, manual: false },
  xrayStatus: { state: 'stopped' },
  profiles: [{ id: 'p1', name: 'Berlin', protocol: 'vless', host: 'h.example.com', port: 443, transport: 'tcp', security: 'reality', source: 'link' }],
  platformSupported: true,
  allowed: true,
  ...over,
});

const remoteConfig: RemoteConfig = {
  catalog: { ranking: [], exclude: [], providers: [
    { id: 'groq', name: 'Groq', baseUrl: 'https://g.example/v1', enabled: true, discover: {} },
    { id: 'kilo', name: 'Kilo Gateway', baseUrl: 'https://k.example/v1', enabled: true, keyless: true, discover: {} },
  ] },
  user: {},
  secrets: { groq: 'set', kilo: 'none' },
};

function fake(over: Partial<NetworkSnapshot> = {}) {
  let snap = snapshot(over);
  let statusCb: ((s: XrayStatus) => void) | null = null;
  let offs = 0;
  const b = {
    getSnapshot: vi.fn(async () => snap),
    saveNetwork: vi.fn(async (i: { config: NetworkSnapshot['config'] }) => (snap = { ...snap, config: i.config })),
    detectSystemProxy: vi.fn(async () => snap.systemProxy),
    installXray: vi.fn(async () => undefined),
    cancelDownload: vi.fn(async () => undefined),
    importXrayZip: vi.fn(async () => undefined),
    importXrayLinks: vi.fn(async () => ({ profiles: [snap.profiles[0]!], errors: [] })),
    importXraySubscription: vi.fn(async () => ({ profiles: [], errors: ['The subscription returned HTTP 404.'] })),
    importXrayJson: vi.fn(async () => ({ profiles: [], errors: [] })),
    selectXrayProfile: vi.fn(async () => snap),
    deleteXrayProfile: vi.fn(async () => snap),
    renameXrayProfile: vi.fn(async () => snap),
    startXray: vi.fn(async (): Promise<XrayStatus> => ({ state: 'running', port: 40123, profileName: 'Berlin' })),
    stopXray: vi.fn(async (): Promise<XrayStatus> => ({ state: 'stopped' })),
    testXrayProfile: vi.fn(async () => ({ profileId: 'p1', ok: true, latencyMs: 240 })),
    getXrayLogs: vi.fn(async () => ['[Warning] connection to <host> failed']),
    clearXrayLogs: vi.fn(async () => undefined),
    testDoctorProvider: vi.fn(async (id: string): Promise<DoctorProviderResult> => ({
      providerId: id, providerName: id === 'groq' ? 'Groq' : 'Kilo Gateway', enabled: true, policy: 'auto', keyless: false, secretState: 'set',
      direct: { outcome: 'forbidden', httpStatus: 403, latencyMs: 90 }, proxy: { outcome: 'ok', httpStatus: 200, latencyMs: 410 },
      outcome: 'forbidden', recommendedRoute: 'proxy', fixHint: 'Blocked from this address: use the proxy for this provider.',
    })),
    testDoctorAll: vi.fn(async () => undefined),
    subscribeStatus: vi.fn(async (cb: (s: XrayStatus) => void) => { statusCb = cb; return () => { offs++; }; }),
    subscribeProgress: vi.fn(async () => () => { offs++; }),
  };
  return { b: b as unknown as PageBackend & typeof b, emit: (s: XrayStatus) => statusCb?.(s), offs: () => offs };
}

let root: Root | null = null;
let host: HTMLElement;
const flush = async (): Promise<void> => { await act(async () => { await new Promise((r) => setTimeout(r, 5)); }); };
async function mount(be: PageBackend): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root!.render(createElement(AiNetworkPage, { backend: be, remote: { config: async () => remoteConfig } })); });
  await flush();
}
afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  host?.remove();
});
beforeEach(() => { document.body.innerHTML = ''; });

const text = (): string => host.textContent ?? '';
const byLabel = <T extends Element>(label: string): T => {
  const el = host.querySelector<T>(`[aria-label="${label}"]`);
  if (!el) throw new Error(`no element labelled ${label} in: ${text().slice(0, 300)}`);
  return el;
};
const button = (label: string | RegExp): HTMLButtonElement => {
  const b = [...host.querySelectorAll('button')].find((x) => (typeof label === 'string' ? x.textContent?.trim() === label : label.test(x.textContent ?? '')) || x.getAttribute('aria-label') === label);
  if (!b) throw new Error(`no button ${String(label)} in: ${text().slice(0, 300)}`);
  return b;
};
const click = async (el: HTMLElement): Promise<void> => { await act(async () => { el.click(); }); await flush(); };
async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('AI ▸ Network page', () => {
  it('shows the four modes and the Doctor with every provider', async () => {
    await mount(fake().b);
    for (const m of ['Direct', 'System proxy', 'Manual proxy', 'Built-in Xray']) expect(byLabel(m)).toBeTruthy();
    expect(text()).toContain('Groq');
    expect(text()).toContain('Kilo Gateway');
    expect(text()).toContain('Connection Doctor');
    expect(button('Save').disabled).toBe(true); // nothing changed yet
  });

  it('manual proxy: v2rayN defaults (SOCKS5 127.0.0.1:10808), editable, saved as one configuration', async () => {
    const { b } = fake();
    await mount(b);
    await click(byLabel('Manual proxy'));
    expect(byLabel<HTMLInputElement>('Proxy host').value).toBe('127.0.0.1');
    expect(byLabel<HTMLInputElement>('Proxy port').value).toBe('10808');
    await type(byLabel<HTMLInputElement>('Proxy port'), '10809');
    await click(button('Save'));
    expect(b.saveNetwork).toHaveBeenCalledTimes(1);
    expect(b.saveNetwork.mock.calls[0]![0].config).toMatchObject({ mode: 'manual', manualKind: 'socks5', manualHost: '127.0.0.1', manualPort: 10809 });
  });

  it('an invalid manual proxy is refused before anything is saved', async () => {
    const { b } = fake();
    await mount(b);
    await click(byLabel('Manual proxy'));
    await type(byLabel<HTMLInputElement>('Proxy port'), '99999');
    await click(button('Save'));
    expect(b.saveNetwork).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toMatch(/port/i);
  });

  it('import: broken text is explained on the page, a link goes to the Rust side, an address is a subscription', async () => {
    const { b } = fake();
    await mount(b);
    const area = byLabel<HTMLTextAreaElement>('Link, subscription or JSON');
    await type(area, 'hello world');
    await click(button('Import'));
    expect(b.importXrayLinks).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBeTruthy();

    await type(area, LINK);
    await click(button('Import'));
    expect(b.importXrayLinks).toHaveBeenCalledWith(LINK);
    expect(text()).toContain('Imported 1 profile');

    await type(area, 'https://sub.example.com/s/abc');
    await click(button('Import'));
    expect(b.importXraySubscription).toHaveBeenCalledWith('https://sub.example.com/s/abc', false);
    expect(text()).toContain('HTTP 404');
  });

  it('Xray: Start needs a chosen config; Start / Stop; the log is sanitized text from Rust', async () => {
    const { b } = fake();
    await mount(b);
    expect(button('Start').disabled).toBe(true);
    await click(byLabel('Use Berlin'));
    expect(button('Start').disabled).toBe(false);
    await click(button('Start'));
    expect(b.startXray).toHaveBeenCalledWith('p1');
    expect(text()).toContain('127.0.0.1:40123');
    await click(button('Stop'));
    expect(b.stopXray).toHaveBeenCalled();
    await click(button('Show log'));
    expect(byLabel('Xray log').textContent).toContain('<host>');
  });

  it('without the binary the page offers Download and Import zip', async () => {
    const { b } = fake({ xrayBinary: { installed: false, tag: 'v26.12.31', missing: ['xray.exe'], sizeBytes: 17_187_063, manual: false } });
    await mount(b);
    expect(button('Download Xray')).toBeTruthy();
    expect(text()).toContain('Import zip');
    await click(button('Download Xray'));
    expect(b.installXray).toHaveBeenCalled();
    await click(button('Import zip…'));
    expect(b.importXrayZip).toHaveBeenCalledWith('C:/x/Xray-windows-64.zip');
  });

  it('Doctor: Test per provider shows both ways, the result and the fix', async () => {
    const { b } = fake();
    await mount(b);
    await click(button('Test Groq'));
    expect(b.testDoctorProvider).toHaveBeenCalledWith('groq');
    expect(text()).toContain('403 Forbidden');
    expect(text()).toContain('use the proxy for this provider');
  });

  it('listeners are removed when the page closes', async () => {
    const f = fake();
    await mount(f.b);
    expect(f.b.subscribeStatus).toHaveBeenCalled();
    await act(async () => { root!.unmount(); });
    root = null;
    expect(f.offs()).toBe(2);
  });

  it('input kinds', () => {
    expect(classifyInput('  ').kind).toBe('empty');
    expect(classifyInput('https://x.example/sub').kind).toBe('url');
    expect(classifyInput('{"outbounds":[]}').kind).toBe('json');
    expect(classifyInput(LINK).kind).toBe('links');
  });
});
