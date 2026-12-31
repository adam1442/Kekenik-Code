import { describe, expect, it } from 'vitest';
import { AutoRouter } from '../../remote/router';
import { networkChanged, planRoute } from '../../remote/route';
import type { NetworkRouting, ProviderDef, RemoteBackend, RemoteConfig, Route, TransportEvent, TransportRequest } from '../../remote/types';
import { provider } from './fakes';

const net = (patch: Partial<NetworkRouting> = {}): NetworkRouting => ({ mode: 'manual', proxyReady: true, providers: {}, ...patch });
const cfg = (network?: NetworkRouting, proxy?: string): RemoteConfig => ({ catalog: { ranking: [], exclude: [], providers: [], proxy }, user: {}, secrets: {}, network });

describe('planRoute', () => {
  const p = provider('groq');
  it('Auto goes direct first and keeps the proxy while it is remembered', () => {
    expect(planRoute(cfg(net()), p, false)).toEqual({ route: 'direct', fallback: true });
    expect(planRoute(cfg(net()), p, true)).toEqual({ route: 'proxy', fallback: false });
  });
  it('honours the per-provider policy', () => {
    expect(planRoute(cfg(net({ providers: { groq: 'proxy' } })), p, false)).toEqual({ route: 'proxy', fallback: false });
    expect(planRoute(cfg(net({ providers: { groq: 'direct' } })), p, true)).toEqual({ route: 'direct', fallback: false });
  });
  it('"Always proxy" stays on the proxy even when none is ready (never leaks a direct request)', () => {
    expect(planRoute(cfg(net({ proxyReady: false, providers: { groq: 'proxy' } })), p, false).route).toBe('proxy');
  });
  it('never uses a proxy in Direct mode, for local servers, or without a ready proxy', () => {
    const direct = { route: 'direct', fallback: false };
    expect(planRoute(cfg(net({ mode: 'direct', providers: { groq: 'proxy' } })), p, true)).toEqual(direct);
    expect(planRoute(cfg(net({ providers: { lan: 'proxy' } })), provider('lan', { baseUrl: 'http://192.168.1.2/v1' }), false)).toEqual(direct);
    expect(planRoute(cfg(net()), provider('local'), false)).toEqual(direct);
    expect(planRoute(cfg(net({ proxyReady: false })), p, true)).toEqual(direct);
    expect(planRoute(cfg(), p, false)).toEqual(direct);
  });
  it('still understands the legacy "proxy" entry of providers.json', () => {
    expect(planRoute(cfg(undefined, 'http://127.0.0.1:10809'), p, false)).toEqual({ route: 'direct', fallback: true });
  });
});

type Answer = 'ok' | 'forbidden' | 'unreachable' | 'hang';

/** A backend whose answer depends on the route, like a filtered connection. */
function setup(answers: { direct: Answer; proxy: Answer }, network = net(), defs: ProviderDef[] = [provider('a', { custom: true, models: ['m'] })]) {
  const routes: (Route | undefined)[] = [];
  let state: unknown = null;
  const current = { network };
  const backend: RemoteBackend = {
    config: async () => ({ ...cfg(current.network), catalog: { ranking: [], exclude: [], providers: defs } }),
    saveConfig: async () => undefined,
    setSecret: async () => undefined,
    deleteSecret: async () => undefined,
    appendUsage: async () => undefined,
    readUsage: async () => [],
    clearUsage: async () => undefined,
    loadState: async () => state,
    saveState: async (s) => void (state = structuredClone(s)),
    async *request(req: TransportRequest, signal: AbortSignal): AsyncIterable<TransportEvent> {
      routes.push(req.route);
      const a = answers[req.route === 'proxy' ? 'proxy' : 'direct'];
      if (a === 'hang') {
        await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
        return;
      }
      if (a === 'unreachable') { yield { kind: 'error', message: 'network error' }; return; }
      yield { kind: 'response', status: a === 'ok' ? 200 : 403, headers: {} };
      if (a === 'ok') yield { kind: 'sse', data: [JSON.stringify({ choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] }), '[DONE]'] };
      yield { kind: 'end' };
    },
  };
  const router = new AutoRouter(backend, { directMs: 40, firstTokenMs: 500 });
  const ask = async (): Promise<string> => {
    let text = '';
    for await (const c of router.chat({ messages: [{ role: 'user', content: 'x' }] }, new AbortController().signal)) if (c.type === 'text') text += c.text;
    return text;
  };
  return { routes, ask, current };
}

describe('router: direct first, then the proxy', () => {
  for (const direct of ['forbidden', 'unreachable', 'hang'] as const) {
    it(`falls back when the direct way is ${direct}, and remembers it`, async () => {
      const t = setup({ direct, proxy: 'ok' });
      expect(await t.ask()).toBe('hi');
      expect(await t.ask()).toBe('hi');
      expect(t.routes).toEqual(['direct', 'proxy', 'proxy']);
    });
  }
  it('stays direct when direct works', async () => {
    const t = setup({ direct: 'ok', proxy: 'ok' });
    await t.ask();
    expect(t.routes).toEqual(['direct']);
  });
  it('"Never" does not retry through the proxy', async () => {
    const t = setup({ direct: 'forbidden', proxy: 'ok' }, net({ providers: { a: 'direct' } }));
    await expect(t.ask()).rejects.toThrow();
    expect(t.routes).toEqual(['direct']);
  });
  it('"Always proxy" never tries directly, even when the proxy fails', async () => {
    const t = setup({ direct: 'ok', proxy: 'unreachable' }, net({ providers: { a: 'proxy' } }));
    await expect(t.ask()).rejects.toThrow();
    expect(t.routes).toEqual(['proxy']);
  });
  it('a change of the network settings is picked up by a running router', async () => {
    const t = setup({ direct: 'forbidden', proxy: 'ok' });
    await t.ask();
    t.current.network = net({ mode: 'direct', proxyReady: false });
    networkChanged();
    await expect(t.ask()).rejects.toThrow();
    expect(t.routes.at(-1)).toBe('direct');
  });
});
