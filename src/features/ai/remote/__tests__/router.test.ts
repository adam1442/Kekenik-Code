// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AiError, type AiChunk, type ChatRequest } from '../../types';
import { AutoRouter, continuationMessages, RouterError, type RouterOptions } from '../router';
import { createRemoteAi } from '../index';
import type { ProviderDef } from '../types';
import { chunk, fail, FetchBackend, fakeProviders, ok, sse } from './fakeServer';

let server: Awaited<ReturnType<typeof fakeProviders>>;
let dir: string;
let clock: number;

beforeEach(async () => {
  server = await fakeProviders();
  dir = mkdtempSync(path.join(tmpdir(), 'kk-router-'));
  clock = Date.UTC(2026, 11, 31, 12, 0, 0);
});
afterEach(async () => {
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Two custom providers `a` (preferred) and `b`, each with one model. */
const two = (a: Partial<ProviderDef> = {}, b: Partial<ProviderDef> = {}): ProviderDef[] => [
  { id: 'a', enabled: true, models: ['m1'], ...a },
  { id: 'b', enabled: true, models: ['m2'], ...b },
];

function setup(providers = two(), opts: RouterOptions = {}) {
  const backend = new FetchBackend(server.url, dir, providers);
  return { backend, router: new AutoRouter(backend, { now: () => clock, ...opts }) };
}

const ask = (text = 'سلام', extra: Partial<ChatRequest> = {}): ChatRequest => ({ messages: [{ role: 'user', content: text }], conversationId: text, ...extra });

async function collect(router: AutoRouter, req = ask(), signal = new AbortController().signal) {
  const chunks: AiChunk[] = [];
  for await (const c of router.chat(req, signal)) chunks.push(c);
  return chunks;
}
const textOf = (c: AiChunk[]) => c.map((x) => (x.type === 'text' ? x.text : '')).join('');
const modelOf = (c: AiChunk[]) => c.find((x) => x.type === 'model') as Extract<AiChunk, { type: 'model' }>;
const chats = (p: string) => server.hits.filter((h) => h.provider === p && h.path.endsWith('completions')).length;

describe('auto routing against a fake server', () => {
  it('streams from the best model and records real usage', async () => {
    server.handlers.a = (_q, res) => sse(res, chunk({ content: 'سلام ' }), chunk({ content: 'دنیا' }, 'stop'), `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } })}\n\n`, 'data: [DONE]\n\n');
    const { router, backend } = setup();
    const out = await collect(router, ask('راز من'));
    expect(textOf(out)).toBe('سلام دنیا');
    expect(modelOf(out)).toMatchObject({ provider: 'a', model: 'm1', changed: false });
    expect(out.at(-1)).toMatchObject({ type: 'done', stats: { tokensEvaluated: 11, tokensPredicted: 7, estimated: false } });
    const [rec] = await backend.readUsage(0);
    expect(rec).toMatchObject({ provider: 'a', model: 'm1', status: 'ok', inputTokens: 11, outputTokens: 7, inputEstimated: false });
    expect(rec!.ttftMs).toBeDefined();
    // no conversation text in the ledger or the state
    for (const f of ['ledger.jsonl', 'state.json']) expect(readFileSync(path.join(dir, f), 'utf8')).not.toMatch(/راز|دنیا/);
  });

  it('labels token counts as estimates when the API reports none', async () => {
    server.handlers.a = ok('hello');
    const { router, backend } = setup();
    await collect(router);
    expect((await backend.readUsage(0))[0]).toMatchObject({ inputEstimated: true, outputEstimated: true });
  });

  it('429 with Retry-After: next model, announced, and parked for exactly that long', async () => {
    server.handlers.a = fail(429, { 'retry-after': '120' });
    server.handlers.b = ok('from b');
    const { router, backend } = setup();
    const out = await collect(router);
    expect(textOf(out)).toBe('from b');
    expect(modelOf(out)).toMatchObject({ provider: 'b', changed: true, previous: 'a/m1', reason: 'rate-limited' });
    expect((await backend.readUsage(0))[0]).toMatchObject({ status: 'failed', reason: 'rate-limited', httpStatus: 429, rate: { 'retry-after': '120' } });
    server.handlers.a = ok('a again');
    clock += 119_000;
    expect(textOf(await collect(router, ask('two')))).toBe('from b');
    expect(chats('a')).toBe(1);
    clock += 2_000;
    expect(textOf(await collect(router, ask('three')))).toBe('a again');
  });

  it.each([
    ['server error', fail(503), 'error'],
    ['removed model', fail(404, {}, 'model does not exist'), 'gone'],
    ['empty answer', (_q: never, res: never) => sse(res, chunk({ content: '  \n' }, 'stop'), 'data: [DONE]\n\n'), 'empty'],
    ['dropped connection', (_q: never, res: import('node:http').ServerResponse) => res.destroy(), 'network'],
    ['cut before any text', (_q: never, res: never) => sse(res, chunk({ role: 'assistant' })), 'network'],
    ['error inside a 200 stream', (_q: never, res: never) => sse(res, 'data: {"error":{"code":429,"message":"busy"}}\n\n'), 'rate-limited'],
  ])('%s fails over silently to the next model', async (_name, handler, reason) => {
    server.handlers.a = handler as never;
    server.handlers.b = ok('rescued');
    const { router } = setup();
    const out = await collect(router);
    expect(textOf(out)).toBe('rescued');
    expect(modelOf(out)).toMatchObject({ provider: 'b', changed: true, reason });
  });

  it('a stream cut after text keeps the text, offers the next model and does not call it by itself', async () => {
    server.handlers.a = (_q, res) => sse(res, chunk({ content: 'half an ans' }), chunk({ tool_calls: [{ index: 0, id: 't', function: { name: 'run', arguments: '{"x":' } }] }));
    server.handlers.b = ok('wer');
    const { router, backend } = setup();
    const out = await collect(router);
    expect(textOf(out)).toBe('half an ans');
    expect(out.at(-1)).toMatchObject({ type: 'interrupted', next: { provider: 'b', model: 'm2' } });
    expect(out.some((c) => c.type === 'tool-call' || c.type === 'done')).toBe(false);
    expect(chats('b')).toBe(0);
    expect((await backend.readUsage(0))[0]).toMatchObject({ status: 'interrupted', reason: 'network' });
    const cont = await collect(router, ask('go on', { messages: continuationMessages(ask().messages, textOf(out)) }));
    expect(textOf(cont)).toBe('wer');
  });

  it('cancel stops at once, parks nothing and is recorded', async () => {
    server.handlers.a = (_q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(chunk({ content: 'first' }));
    };
    const { router, backend } = setup();
    const ctl = new AbortController();
    const seen: AiChunk[] = [];
    await expect((async () => {
      for await (const c of router.chat(ask(), ctl.signal)) { seen.push(c); if (c.type === 'text') ctl.abort(); }
    })()).rejects.toMatchObject({ code: 'cancelled' });
    expect(textOf(seen)).toBe('first');
    expect(chats('b')).toBe(0);
    expect((await backend.readUsage(0))[0]).toMatchObject({ status: 'cancelled' });
    server.handlers.a = ok('still first');
    expect(textOf(await collect(router, ask('next')))).toBe('still first');
  });

  it('a consumer that stops reading records the request as cancelled', async () => {
    server.handlers.a = ok('x');
    const { router, backend } = setup();
    for await (const c of router.chat(ask(), new AbortController().signal)) if (c.type === 'text') break;
    expect((await backend.readUsage(0))[0]).toMatchObject({ status: 'cancelled' });
  });

  it('a silent provider times out and the next one answers', async () => {
    server.handlers.a = () => undefined;
    server.handlers.b = ok('b');
    const { router } = setup(two(), { firstTokenMs: 150 });
    const out = await collect(router);
    expect(modelOf(out)).toMatchObject({ provider: 'b', reason: 'timeout' });
  });

  it('per-minute cap: skipped without a request, survives a restart, frees after a minute', async () => {
    server.handlers.a = ok('a');
    server.handlers.b = ok('b');
    const providers = two({ limits: { rpm: 2 } });
    const first = setup(providers).router;
    await collect(first, ask('1'));
    await collect(first, ask('2'));
    const restarted = setup(providers).router;
    const out = await collect(restarted, ask('3'));
    expect(textOf(out)).toBe('b');
    expect(modelOf(out)).toMatchObject({ reason: 'minute-limit' });
    expect(chats('a')).toBe(2);
    clock += 61_000;
    expect(textOf(await collect(restarted, ask('4')))).toBe('a');
  });

  it('daily cap survives a restart and resets the next UTC day; Pacific providers reset later', async () => {
    server.handlers.a = ok('a');
    server.handlers.b = ok('b');
    for (const [reset, after12h] of [['utc', 'a'], ['pacific', 'b']] as const) {
      rmSync(path.join(dir, 'state.json'), { force: true });
      clock = Date.UTC(2026, 11, 31, 12);
      const providers = two({ limits: { rpd: 1 }, reset });
      await collect(setup(providers).router, ask('1'));
      clock += 3_600_000;
      expect(textOf(await collect(setup(providers).router, ask('2')))).toBe('b');
      clock = Date.UTC(2027, 0, 1, 0, 30); // new UTC day, still 31 December in California
      expect(textOf(await collect(setup(providers).router, ask('3')))).toBe(after12h);
    }
  });

  it('daily token cap', async () => {
    server.handlers.a = (_q, res) => sse(res, chunk({ content: 'a' }, 'stop'), 'data: {"choices":[],"usage":{"prompt_tokens":90,"completion_tokens":20}}\n\n', 'data: [DONE]\n\n');
    server.handlers.b = ok('b');
    const { router } = setup(two({ limits: { tpd: 100 } }));
    await collect(router, ask('1'));
    expect(modelOf(await collect(router, ask('2')))).toMatchObject({ provider: 'b', reason: 'daily-tokens' });
  });

  it('remaining-requests: 0 in the headers parks the model until the reset', async () => {
    server.handlers.a = (_q, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '2m0.5s' });
      res.end(chunk({ content: 'last one' }, 'stop'));
    };
    server.handlers.b = ok('b');
    const { router } = setup();
    expect(textOf(await collect(router, ask('1')))).toBe('last one');
    expect(textOf(await collect(router, ask('2')))).toBe('b');
  });

  it('a conversation stays on its model; a new one gets the best again', async () => {
    server.handlers.a = fail(429, { 'retry-after': '1' });
    server.handlers.b = ok('b');
    const { router } = setup();
    await collect(router, ask('chat'));
    server.handlers.a = ok('a');
    clock += 5_000;
    const again = await collect(router, ask('chat'));
    expect(modelOf(again)).toMatchObject({ provider: 'b', changed: false });
    expect(modelOf(await collect(router, ask('other')))).toMatchObject({ provider: 'a' });
  });

  it('tool calls are assembled across chunks; a model that refuses tools is remembered', async () => {
    server.handlers.a = fail(400, {}, '{"error":{"message":"tools are not supported by this model"}}');
    server.handlers.b = (_q, res) => sse(res,
      chunk({ tool_calls: [{ index: 0, id: 'call_9', function: { name: 'read_file', arguments: '{"pa' } }] }),
      chunk({ tool_calls: [{ index: 0, function: { arguments: 'th":"A.cs"}' } }] }, 'tool_calls'), 'data: [DONE]\n\n');
    const { router } = setup();
    const req = ask('t', { tools: [{ name: 'read_file', description: 'r', inputSchema: { type: 'object' } }] });
    const out = await collect(router, req);
    expect(out.find((c) => c.type === 'tool-call')).toMatchObject({ id: 'call_9', name: 'read_file', input: { path: 'A.cs' } });
    await collect(router, { ...req, conversationId: 'other' });
    expect(chats('a')).toBe(1);
    expect((server.hits.at(-1)!.body!.tools as unknown[]).length).toBe(1);
  });

  it('a bad key parks the whole provider', async () => {
    server.handlers.a = fail(401);
    server.handlers.b = ok('b');
    const { router } = setup(two({ models: ['m1', 'm1b'] }));
    await collect(router, ask('1'));
    await collect(router, ask('2'));
    expect(chats('a')).toBe(1);
  });

  it('when everything fails the error lists the reasons', async () => {
    const { router } = setup();
    const err = await collect(router).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RouterError);
    expect((err as RouterError).attempts.map((a) => a.reason)).toEqual(['error', 'error']);
  });

  it('nothing is sent to a provider that is off or has no key', async () => {
    const { router } = setup([{ id: 'a', enabled: false, models: ['m1'] }, { id: 'groq', enabled: true }]);
    await expect(collect(router)).rejects.toBeInstanceOf(AiError);
    expect(server.hits).toHaveLength(0);
    expect(router.status.get('groq')?.state).toBe('needs-key');
  });

  it('discovers, filters free models, ranks, caches and drops non-tool models for tool requests', async () => {
    server.models.kilo = [
      { id: 'openai/gpt-oss-20b:free', supported_parameters: ['tools'] },
      { id: 'moonshotai/kimi-k3:free', supported_parameters: ['max_tokens'] },
      { id: 'openai/gpt-oss-120b', pricing: { prompt: '0.1', completion: '0.2' } },
      { id: 'kilo-auto/free' }, { id: 'toy/unranked-1b:free' },
    ];
    const { router } = setup([{ id: 'kilo', enabled: true }]);
    const signal = new AbortController().signal;
    expect((await router.chain(signal)).map((c) => c.model)).toEqual(['moonshotai/kimi-k3:free', 'openai/gpt-oss-20b:free']);
    await router.chain(signal);
    expect(server.hits.filter((h) => h.path === 'models')).toHaveLength(1);
    server.handlers.kilo = ok('x');
    expect(modelOf(await collect(router, ask('t', { tools: [{ name: 'f', description: '', inputSchema: {} }] })))).toMatchObject({ model: 'openai/gpt-oss-20b:free' });
    expect(await router.check('kilo', signal)).toMatchObject({ state: 'ok', models: 2 });
  });

  it('offline: no service reachable parks nothing, so the next message goes through at once', async () => {
    const drop = (_q: unknown, res: import('node:http').ServerResponse) => { res.destroy(); };
    server.handlers.a = drop;
    server.handlers.b = drop;
    const { router } = setup();
    for (let i = 0; i < 3; i++) await expect(collect(router)).rejects.toThrow(/internet connection/);
    server.handlers.a = ok('back');
    expect(textOf(await collect(router))).toBe('back');
  });

  it('the circuit breaker backs off longer every time and resets after a success', async () => {
    server.handlers.a = fail(500);
    server.handlers.b = ok('b');
    const { router } = setup();
    let n = 0;
    const tryNow = () => collect(router, ask(`q${n++}`));
    await tryNow(); // parked 30 s
    clock += 31_000;
    await tryNow(); // fails again: 2 min
    clock += 31_000;
    await tryNow();
    expect(chats('a')).toBe(2);
    clock += 90_000;
    server.handlers.a = ok('a');
    expect(textOf(await tryNow())).toBe('a');
    server.handlers.a = fail(500);
    await tryNow();
    clock += 31_000;
    await tryNow();
    expect(chats('a')).toBe(5);
  });

  it('accepts a server that answers without streaming', async () => {
    server.handlers.a = (_q, res) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"choices":[{"message":{"content":"whole"}}]}'); };
    expect(textOf(await collect(setup().router))).toBe('whole');
  });

  it('a key saved for another address is not used', async () => {
    const { router, backend } = setup();
    backend.secrets.a = 'otherAddress';
    server.handlers.b = ok('b');
    expect(textOf(await collect(router))).toBe('b');
    expect(chats('a')).toBe(0);
  });

  it('adding and removing a custom provider, and the local model as the last resort', async () => {
    const backend = new FetchBackend(server.url, dir, []);
    const ai = createRemoteAi(backend, { now: () => clock });
    await ai.setProvider({ id: 'local', enabled: true, modelFile: 'qwen-instruct.gguf' });
    await ai.setProvider({ id: 'mine', enabled: true, models: ['anything-at-all'] });
    const signal = new AbortController().signal;
    expect((await ai.router.chain(signal)).map((c) => `${c.provider}/${c.model}`)).toEqual(['mine/anything-at-all', 'local/qwen-instruct.gguf']);
    await ai.removeProvider('mine');
    server.handlers.local = ok('offline');
    const out: AiChunk[] = [];
    for await (const c of ai.provider.chat(ask(), signal)) out.push(c);
    expect(textOf(out)).toBe('offline');
    await ai.dispose();
  });
});
