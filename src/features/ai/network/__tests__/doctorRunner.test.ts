// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { ProbeSignal } from '../doctor';
import { proxyUsable, testAll, testProvider, type DoctorDeps, type ProbeRoute } from '../doctorRunner';
import { defaultNetworkConfig } from '../routing';
import type { DoctorProviderResult, NetworkConfig, NetworkSnapshot } from '../types';
import type { ProviderDef, SecretState } from '../../remote/types';

const defs: ProviderDef[] = [
  { id: 'kilo', name: 'Kilo Gateway', baseUrl: 'https://k.example/v1', keyless: true, enabled: true, discover: { freeOnly: true } },
  { id: 'groq', name: 'Groq', baseUrl: 'https://g.example/v1', enabled: true, discover: {}, signup: 'https://console.groq.com/keys' },
  { id: 'ovh', name: 'OVH', baseUrl: 'https://o.example/v1', keyless: true, enabled: false, discover: {} },
  { id: 'cloudflare', name: 'Cloudflare', baseUrl: 'https://c.example/{account_id}', enabled: true, needs: ['account_id'], models: ['m'] },
  { id: 'local', name: 'Local model', enabled: true, baseUrl: 'http://127.0.0.1:1/v1' },
];

function make(opts: { probes?: Record<string, ProbeSignal | ((r: ProbeRoute) => ProbeSignal)>; secrets?: Record<string, SecretState>; config?: Partial<NetworkConfig>; hasProxy?: boolean; throwOn?: string } = {}) {
  const calls: string[] = [];
  const deps: DoctorDeps = {
    async probe(id, route) {
      calls.push(`${id}:${route}`);
      if (opts.throwOn === id) throw new Error('the proxy could not be started');
      const p = opts.probes?.[id] ?? { status: 200, latencyMs: 120 };
      return typeof p === 'function' ? p(route) : p;
    },
    remoteConfig: async () => ({ catalog: { ranking: [], exclude: [], providers: defs }, user: {}, secrets: { kilo: 'none', groq: 'set', ovh: 'none', cloudflare: 'none', ...opts.secrets } }),
    network: async () => ({ config: { ...defaultNetworkConfig(), mode: 'manual', ...opts.config }, hasProxy: opts.hasProxy ?? true }),
  };
  return { deps, calls };
}

describe('Doctor: what is probed', () => {
  it('a working provider is probed direct and through the proxy, and stays on the direct route', async () => {
    const { deps, calls } = make();
    const r = await testProvider(deps, 'kilo');
    expect(calls.sort()).toEqual(['kilo:direct', 'kilo:proxy']);
    expect(r).toMatchObject({ providerId: 'kilo', outcome: 'ok', recommendedRoute: 'direct' });
    expect(r.direct).toMatchObject({ outcome: 'ok', latencyMs: 120 });
    expect(r.proxy).toMatchObject({ outcome: 'ok' });
  });

  it('403 direct and OK through the proxy -> recommends the proxy', async () => {
    const { deps } = make({ probes: { groq: (route) => (route === 'direct' ? { status: 403, latencyMs: 90 } : { status: 200, latencyMs: 400 }) } });
    const r = await testProvider(deps, 'groq');
    expect(r.direct).toMatchObject({ outcome: 'forbidden', httpStatus: 403 });
    expect(r.proxy).toMatchObject({ outcome: 'ok', latencyMs: 400 });
    expect(r.recommendedRoute).toBe('proxy');
    expect(r.fixHint).toMatch(/proxy/i);
  });

  it('a wrong key (401 both ways) and a missing key', async () => {
    const bad = await testProvider(make({ probes: { groq: { status: 401 } } }).deps, 'groq');
    expect(bad.direct.outcome).toBe('bad-key');
    expect(bad.outcome).toBe('bad-key');
    const none = make({ secrets: { groq: 'none' } });
    const r = await testProvider(none.deps, 'groq');
    expect(r.outcome).toBe('needs-key');
    expect(none.calls).toEqual([]); // nothing is sent when the key is known to be missing
    const other = make({ secrets: { groq: 'otherAddress' } });
    expect((await testProvider(other.deps, 'groq')).outcome).toBe('bad-key');
    expect(other.calls).toEqual([]);
  });

  it('timeout and DNS failures', async () => {
    const t = await testProvider(make({ probes: { kilo: { errorCode: 'timeout', latencyMs: 20000 } } }).deps, 'kilo');
    expect(t.direct.outcome).toBe('timeout');
    const d = await testProvider(make({ probes: { kilo: { errorCode: 'dns' } } }).deps, 'kilo');
    expect(d.direct.outcome).toBe('dns');
    expect(d.proxy.outcome).toBe('dns');
  });

  it('a provider that is switched off, a missing parameter and the local model send nothing', async () => {
    const m = make();
    expect((await testProvider(m.deps, 'ovh')).outcome).toBe('disabled');
    expect((await testProvider(m.deps, 'cloudflare')).outcome).toBe('missing-config');
    const local = await testProvider(m.deps, 'local');
    expect(local.outcome).toBe('ok');
    expect(m.calls).toEqual([]);
    await expect(testProvider(m.deps, 'nope')).rejects.toThrow(/Unknown provider/);
  });

  it('policy never: no proxy leg. No proxy at all: the leg says so', async () => {
    const never = make({ config: { providerPolicies: { kilo: 'never' } } });
    const a = await testProvider(never.deps, 'kilo');
    expect(never.calls).toEqual(['kilo:direct']);
    expect(a.proxy.outcome).toBe('skipped');
    const none = make({ hasProxy: false });
    const b = await testProvider(none.deps, 'kilo');
    expect(none.calls).toEqual(['kilo:direct']);
    expect(b.proxy.outcome).toBe('not-configured');
  });

  it('a probe command that fails is shown as a connection error with its reason, not thrown', async () => {
    const r = await testProvider(make({ throwOn: 'kilo' }).deps, 'kilo');
    expect(r.direct.outcome).toBe('network');
    expect(r.direct.detail).toMatch(/could not be started/);
  });

  it('cancel: the answer is not reported as a result of the probes', async () => {
    const ctl = new AbortController();
    const m = make();
    const deps: DoctorDeps = { ...m.deps, probe: async (id, route, s) => { ctl.abort(); return m.deps.probe(id, route, s); } };
    const r = await testProvider(deps, 'kilo', ctl.signal);
    expect(r.direct.detail).toBe('Cancelled');
  });
});

describe('Doctor: test all', () => {
  it('goes through the providers one after another and stops when cancelled', async () => {
    const m = make();
    const seen: string[] = [];
    await testAll(m.deps, (r: DoctorProviderResult) => seen.push(r.providerId), new AbortController().signal);
    expect(seen).toEqual(['kilo', 'groq', 'ovh', 'cloudflare', 'local']);

    const ctl = new AbortController();
    const first: string[] = [];
    await testAll(m.deps, (r) => { first.push(r.providerId); ctl.abort(); }, ctl.signal);
    expect(first).toEqual(['kilo']);
  });
});

describe('proxyUsable', () => {
  const snap = (cfg: Partial<NetworkConfig>, extra: Partial<NetworkSnapshot> = {}): Pick<NetworkSnapshot, 'config' | 'systemProxy' | 'xrayStatus' | 'xrayBinary'> => ({
    config: { ...defaultNetworkConfig(), ...cfg },
    systemProxy: { detected: false, source: 'none' },
    xrayStatus: { state: 'stopped' },
    xrayBinary: { installed: false, tag: 't', missing: [], sizeBytes: 1, manual: false },
    ...extra,
  });
  it('by mode', () => {
    expect(proxyUsable(snap({ mode: 'direct' }))).toBe(false);
    expect(proxyUsable(snap({ mode: 'system' }))).toBe(false);
    expect(proxyUsable(snap({ mode: 'system' }, { systemProxy: { detected: true, source: 'windows' } }))).toBe(true);
    expect(proxyUsable(snap({ mode: 'manual' }))).toBe(true);
    expect(proxyUsable(snap({ mode: 'manual', manualHost: '' }))).toBe(false);
    expect(proxyUsable(snap({ mode: 'manual', manualPort: 70000 }))).toBe(false);
    expect(proxyUsable(snap({ mode: 'xray' }))).toBe(false);
    expect(proxyUsable(snap({ mode: 'xray' }, { xrayStatus: { state: 'running', port: 1234 } }))).toBe(true);
    // not running, but the first request would start it
    const lazy = snap({ mode: 'xray', xrayAutoStart: true, xrayActiveProfile: 'p1' }, { xrayBinary: { installed: true, tag: 't', missing: [], sizeBytes: 1, manual: false } });
    expect(proxyUsable(lazy)).toBe(true);
    expect(proxyUsable({ ...lazy, xrayBinary: { ...lazy.xrayBinary, installed: false } })).toBe(false);
  });
});
