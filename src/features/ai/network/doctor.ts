/** Connection Doctor: probes each provider directly and through the proxy, names the result and says what to do. */
import type { ProviderDef } from '../remote/types';
import type { NetworkConfig, NetworkBackend, ProbePath, ProbeResult, RoutePolicy } from './types';

export type Verdict =
  | 'ok' | 'needs-key' | 'bad-key' | 'forbidden' | 'rate-limited'
  | 'timeout' | 'dns' | 'tls' | 'connect' | 'proxy-down' | 'server' | 'setup';

export interface PathResult {
  verdict: Verdict;
  latencyMs?: number;
  /** HTTP status or the text of a set-up problem. */
  detail: string;
}

export interface DoctorRow {
  direct?: PathResult;
  proxy?: PathResult;
}

export const VERDICT_LABEL: Record<Verdict, string> = {
  ok: 'OK',
  'needs-key': 'Needs key',
  'bad-key': 'Wrong key',
  forbidden: '403 Forbidden',
  'rate-limited': 'Over quota',
  timeout: 'Timeout',
  dns: 'DNS failure',
  tls: 'TLS failure',
  connect: 'No connection',
  'proxy-down': 'Proxy failed',
  server: 'Server error',
  setup: 'Not set up',
};

/** The provider answered, so the network path works. */
export const reachable = (v: Verdict): boolean => v === 'ok' || v === 'needs-key' || v === 'bad-key' || v === 'rate-limited';

const KEY_PROBLEM = /api[ _-]?key|unauthenticated|invalid[ _-](token|credential|authentication)/i;

export function classify(p: ProbeResult, def: ProviderDef): PathResult {
  const latencyMs = p.error ? undefined : p.latencyMs;
  const r = (verdict: Verdict, detail = p.status ? `HTTP ${p.status}` : ''): PathResult => ({ verdict, latencyMs, detail });
  if (p.error) return r(p.error === 'proxy' ? 'proxy-down' : p.error, p.detail);
  const status = p.status ?? 0;
  const needsKey = !def.keyless && !def.custom;
  const badKey = (): PathResult => r(p.keySent ? 'bad-key' : 'needs-key');
  // Some model lists are public: a 200 without a key does not mean the provider is usable.
  if (status >= 200 && status < 300) return r(needsKey && !p.keySent ? 'needs-key' : 'ok');
  if (status === 401) return badKey();
  if ((status === 400 || status === 403) && KEY_PROBLEM.test(p.detail)) return badKey();
  if (status === 403) return r('forbidden');
  if (status === 429) return r('rate-limited');
  if (status === 404 || status === 405) return r(needsKey && !p.keySent ? 'needs-key' : 'ok', `HTTP ${status} (no model list)`);
  return r('server');
}

export interface DoctorContext {
  config: NetworkConfig;
  def: ProviderDef;
  /** `false` = the "System proxy" mode has no proxy to try. */
  systemProxy?: boolean;
}

export function policyOf(config: NetworkConfig, id: string): RoutePolicy {
  return config.providers[id] ?? 'auto';
}

/** Which ways may be tried. "Always proxy" is never tested directly, "Never" never through a proxy. */
export function pathsFor({ config, def, systemProxy }: DoctorContext): ProbePath[] {
  if (def.baseUrl?.startsWith('http://') || config.mode === 'direct') return ['direct'];
  const policy = policyOf(config, def.id);
  if (policy === 'proxy') return ['proxy'];
  return policy === 'direct' || (config.mode === 'system' && systemProxy === false) ? ['direct'] : ['direct', 'proxy'];
}

function proxyHelp(config: NetworkConfig): string {
  if (config.mode === 'manual') return `Start your proxy client (v2rayN) and check ${config.manual.host}:${config.manual.port} and the type (${config.manual.kind.toUpperCase()}).`;
  if (config.mode === 'xray') return 'Check that Xray is installed and a server is selected; use the latency test to find a working one.';
  return 'Check the Windows proxy settings, or choose another network mode.';
}

export function advice(row: DoctorRow, ctx: DoctorContext): string {
  const { direct, proxy } = row;
  const { config, def } = ctx;
  const all = [direct, proxy].filter((x): x is PathResult => !!x);
  if (!all.length) return '';
  const setup = all.find((x) => x.verdict === 'setup');
  if (setup && !all.some((x) => reachable(x.verdict))) return setup.detail;
  const good = all.find((x) => reachable(x.verdict));
  if (good) {
    const blocked = direct && !reachable(direct.verdict);
    const route = blocked && proxy && reachable(proxy.verdict)
      ? (policyOf(config, def.id) === 'auto' ? 'Blocked directly; Auto routing uses the proxy. ' : '')
      : proxy && !reachable(proxy.verdict) ? `The proxy does not work here. ${proxyHelp(config)} ` : '';
    if (good.verdict === 'needs-key') return `${route}Add an API key for this provider${def.signup ? ` (get one at ${def.signup})` : ''}.`;
    if (good.verdict === 'bad-key') return `${route}The key was refused: delete it and enter a new one.`;
    if (good.verdict === 'rate-limited') return `${route}Reachable; the free quota is used up for now.`;
    return route.trim() || 'Working.';
  }
  if (proxy?.verdict === 'proxy-down') return proxyHelp(config);
  if (proxy) {
    if (proxy.verdict === 'forbidden') return 'Refused through the proxy too: its exit country may be blocked. Try another server or location.';
    return `Not reachable through the proxy either. ${proxyHelp(config)}`;
  }
  const d = direct!;
  if (d.verdict === 'server') return 'The provider reports a problem of its own; try again later.';
  if (policyOf(config, def.id) === 'direct' && config.mode !== 'direct') return 'Not reachable directly and this provider is set to "Never": set it to Auto.';
  if (d.verdict === 'dns') return 'The name cannot be resolved here. Use SOCKS5 or the built-in Xray: they resolve it on the server side.';
  if (d.verdict === 'forbidden') return 'Usually a region block: choose a proxy mode (v2rayN or Built-in Xray).';
  return 'Blocked, or no internet: choose a proxy mode (v2rayN or Built-in Xray).';
}

/** One provider, both ways at once. A failed command becomes a row result, never an exception. */
export async function diagnose(backend: NetworkBackend, ctx: DoctorContext): Promise<DoctorRow> {
  const row: DoctorRow = {};
  await Promise.all(
    pathsFor(ctx).map(async (path) => {
      try {
        row[path] = classify(await backend.probe(ctx.def.id, path), ctx.def);
      } catch (e) {
        row[path] = { verdict: 'setup', detail: String(e instanceof Error ? e.message : e) };
      }
    }),
  );
  return row;
}

/** All providers, a few at a time (weak PCs, and the proxy need not be flooded). */
export async function diagnoseAll(backend: NetworkBackend, ctx: Omit<DoctorContext, 'def'>, defs: ProviderDef[], onRow: (id: string, row: DoctorRow) => void, signal?: AbortSignal, parallel = 3): Promise<void> {
  const queue = [...defs];
  await Promise.all(
    Array.from({ length: Math.min(parallel, queue.length) }, async () => {
      for (let def = queue.shift(); def && !signal?.aborted; def = queue.shift()) {
        const row = await diagnose(backend, { ...ctx, def });
        if (!signal?.aborted) onRow(def.id, row);
      }
    }),
  );
}
