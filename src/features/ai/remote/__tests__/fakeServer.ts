/** A real HTTP server that plays the providers, and a backend that does what the Rust side does (fetch + SSE lines + files). */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import builtin from '../../../../../src-tauri/src/ai/remote/providers.json';
import type { Catalog, ProviderDef, RemoteBackend, RemoteConfig, SecretState, TransportEvent, TransportRequest, UsageRecord, UserConfig } from '../types';

export type Handler = (req: IncomingMessage, res: ServerResponse, body: Record<string, unknown> | null) => void;

export const chunk = (delta: Record<string, unknown>, finish: string | null = null) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

export const sse = (res: ServerResponse, ...parts: string[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const p of parts) res.write(p);
  res.end();
};
export const ok = (text: string): Handler => (_q, res) => sse(res, chunk({ content: text }), chunk({}, 'stop'), 'data: [DONE]\n\n');
export const fail = (status: number, headers: Record<string, string> = {}, body = '{"error":{"message":"no"}}'): Handler => (_q, res) => {
  res.writeHead(status, headers);
  res.end(body);
};

/** `handlers[providerId]` answers chat requests of that provider; `models[providerId]` is its /models list. */
export async function fakeProviders() {
  const handlers: Record<string, Handler> = {};
  const models: Record<string, unknown[]> = {};
  const hits: { provider: string; path: string; body: Record<string, unknown> | null }[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const [, provider = '', ...rest] = (req.url ?? '').split('/');
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
      hits.push({ provider, path: rest.join('/'), body });
      if (rest.join('/').endsWith('models')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: models[provider] ?? [] }));
      } else (handlers[provider] ?? fail(500))(req, res, body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, handlers, models, hits, close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); } };
}

export class FetchBackend implements RemoteBackend {
  user: UserConfig;
  secrets: Record<string, SecretState> = {};
  requests = 0;
  constructor(private readonly url: string, private readonly dir: string, providers: ProviderDef[]) {
    const file = path.join(dir, 'providers.json');
    if (existsSync(file)) this.user = JSON.parse(readFileSync(file, 'utf8')) as UserConfig;
    else this.user = { providers };
  }
  private base(id: string) { return `${this.url}/${id}`; }
  async config(): Promise<RemoteConfig> {
    const catalog = builtin as unknown as Catalog;
    const providers = (this.user.providers ?? []).map((u) => ({ ...catalog.providers.find((p) => p.id === u.id), ...u, baseUrl: this.base(u.id), custom: !catalog.providers.some((p) => p.id === u.id) }));
    return { catalog: { ...catalog, providers, proxy: this.user.proxy }, user: this.user, secrets: this.secrets };
  }
  async saveConfig(u: UserConfig) { this.user = u; writeFileSync(path.join(this.dir, 'providers.json'), JSON.stringify(u)); }
  async setSecret(id: string) { this.secrets[id] = 'set'; }
  async deleteSecret(id: string) { delete this.secrets[id]; }
  async *request(req: TransportRequest, signal: AbortSignal): AsyncIterable<TransportEvent> {
    this.requests++;
    try {
      const res = await fetch(`${this.base(req.providerId)}/${req.kind === 'chat' ? 'chat/completions' : 'models'}`, { method: req.body ? 'POST' : 'GET', headers: req.body ? { 'content-type': 'application/json' } : {}, body: req.body && JSON.stringify(req.body), signal });
      yield { kind: 'response', status: res.status, headers: Object.fromEntries(res.headers) };
      if (res.status !== 200 || !res.headers.get('content-type')?.startsWith('text/event-stream')) {
        yield { kind: 'body', text: await res.text() };
      } else {
        const decoder = new TextDecoder();
        let buffer = '';
        for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
          buffer += decoder.decode(part, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim());
          if (data.length) yield { kind: 'sse', data };
        }
      }
      yield { kind: 'end' };
    } catch (e) {
      if (!signal.aborted) yield { kind: 'error', message: String(e) };
    }
  }
  async appendUsage(r: UsageRecord) { appendFileSync(path.join(this.dir, 'ledger.jsonl'), `${JSON.stringify(r)}\n`); }
  async readUsage(since: number): Promise<UsageRecord[]> {
    const f = path.join(this.dir, 'ledger.jsonl');
    return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as UsageRecord).filter((r) => r.ts >= since) : [];
  }
  async clearUsage() { writeFileSync(path.join(this.dir, 'ledger.jsonl'), ''); }
  async loadState(): Promise<unknown> {
    const f = path.join(this.dir, 'state.json');
    return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
  }
  async saveState(s: unknown) { writeFileSync(path.join(this.dir, 'state.json'), JSON.stringify(s)); }
}
