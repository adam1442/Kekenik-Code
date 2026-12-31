import { describe, expect, it } from 'vitest';
import { advice, classify, diagnose, diagnoseAll, pathsFor, type DoctorRow, type Verdict } from '../doctor';
import { config, FakeNetwork, probe, provider } from './fakes';

const def = provider('groq', { signup: 'https://signup.example' });

describe('classify', () => {
  const cases: [string, Parameters<typeof probe>, Verdict][] = [
    ['200 with key', [200], 'ok'],
    ['200 public list without a key', [200, { keySent: false }], 'needs-key'],
    ['401 without key', [401, { keySent: false }], 'needs-key'],
    ['401 with key', [401], 'bad-key'],
    ['Gemini style 400', [400, { detail: 'API key not valid. Please pass a valid API key.' }], 'bad-key'],
    ['403 region', [403, { detail: 'unsupported_country_region_territory' }], 'forbidden'],
    ['403 key', [403, { detail: 'Invalid API Key' }], 'bad-key'],
    ['404 no list', [404], 'ok'],
    ['429', [429], 'rate-limited'],
    ['500', [500], 'server'],
    ['302', [302], 'server'],
    ['timeout', [null, { error: 'timeout' }], 'timeout'],
    ['dns', [null, { error: 'dns' }], 'dns'],
    ['tls', [null, { error: 'tls' }], 'tls'],
    ['refused', [null, { error: 'connect' }], 'connect'],
    ['proxy down', [null, { error: 'proxy' }], 'proxy-down'],
    ['not set up', [null, { error: 'setup', detail: 'needs account_id' }], 'setup'],
  ];
  it.each(cases)('%s', (_name, args, verdict) => expect(classify(probe(...args), def).verdict).toBe(verdict));
  it('keyless providers need no key', () => expect(classify(probe(200, { keySent: false }), provider('kilo', { keyless: true })).verdict).toBe('ok'));
  it('has a latency only when a server answered', () => {
    expect(classify(probe(200), def).latencyMs).toBe(120);
    expect(classify(probe(null, { error: 'timeout' }), def).latencyMs).toBeUndefined();
  });
});

describe('paths and advice', () => {
  const ctx = { config: config(), def };
  const row = (direct?: Verdict, proxy?: Verdict): DoctorRow => ({
    direct: direct && { verdict: direct, detail: '' },
    proxy: proxy && { verdict: proxy, detail: '' },
  });

  it('tests only what the policy allows', () => {
    expect(pathsFor(ctx)).toEqual(['direct', 'proxy']);
    expect(pathsFor({ ...ctx, config: config({ providers: { groq: 'proxy' } }) })).toEqual(['proxy']);
    expect(pathsFor({ ...ctx, config: config({ providers: { groq: 'direct' } }) })).toEqual(['direct']);
    expect(pathsFor({ ...ctx, config: config({ mode: 'direct' }) })).toEqual(['direct']);
    expect(pathsFor({ ...ctx, config: config({ mode: 'system' }), systemProxy: false })).toEqual(['direct']);
    expect(pathsFor({ ...ctx, config: config({ mode: 'system' }), systemProxy: true })).toEqual(['direct', 'proxy']);
  });

  it.each([
    [row('forbidden', 'ok'), 'Auto routing uses the proxy'],
    [row('ok', 'ok'), 'Working'],
    [row('ok', 'proxy-down'), 'proxy does not work'],
    [row('needs-key', 'needs-key'), 'https://signup.example'],
    [row('bad-key'), 'refused'],
    [row('forbidden', 'forbidden'), 'another server'],
    [row('timeout', 'timeout'), '127.0.0.1:10808'],
    [row('connect', 'proxy-down'), 'v2rayN'],
    [row('rate-limited'), 'quota'],
  ])('%j', (r, text) => expect(advice(r, ctx)).toContain(text));

  it('explains failures without a proxy', () => {
    const direct = { ...ctx, config: config({ mode: 'direct' }) };
    expect(advice(row('dns'), direct)).toContain('SOCKS5');
    expect(advice(row('forbidden'), direct)).toContain('region');
    expect(advice(row('timeout'), direct)).toContain('proxy mode');
    expect(advice(row('server'), direct)).toContain('later');
    expect(advice(row('connect'), { ...ctx, config: config({ providers: { groq: 'direct' } }) })).toContain('set it to Auto');
    expect(advice({ proxy: { verdict: 'proxy-down', detail: '' } }, { ...ctx, config: config({ mode: 'xray' }) })).toContain('Xray');
  });

  it('turns a failing command into a row, not an exception', async () => {
    const backend = new FakeNetwork();
    backend.answers = () => { throw new Error('boom'); };
    const r = await diagnose(backend, ctx);
    expect(r.direct).toEqual({ verdict: 'setup', detail: 'boom' });
    expect(advice(r, ctx)).toBe('boom');
  });

  it('tests all providers and stops when aborted', async () => {
    const backend = new FakeNetwork();
    const defs = ['a', 'b', 'c', 'd', 'e'].map((id) => provider(id));
    const got: string[] = [];
    await diagnoseAll(backend, { config: config() }, defs, (id) => got.push(id));
    expect(got.sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
    const ctl = new AbortController();
    const late: string[] = [];
    backend.calls = [];
    const run = diagnoseAll(backend, { config: config() }, defs, (id) => late.push(id), ctl.signal, 2);
    ctl.abort();
    await run;
    expect(late).toEqual([]);
    expect(backend.calls.length).toBe(4); // two providers were already running
  });
});
