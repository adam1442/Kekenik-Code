import { describe, expect, it } from 'vitest';
import { deleteModelFile, runConnectionTest, switchModel, type ActionEnv } from '../providers/local/actions';
import type { AiLocalStatus, AiProgress, AiServerStatus } from '../providers/local/backend';
import { formatEta, formatMs, SpeedMeter } from '../providers/local/format';
import { parseMeasured, tokensPerSecond, withMeasured } from '../providers/local/measure';
import { estimateFor, estimateRamBytes } from '../providers/local/modelInfo';
import { LOCAL_DEFAULTS, parseMap, resolveLocal, type LocalSettings } from '../providers/local/settings';
import { overallState } from '../providers/local/status';
import { FakeBackend } from './fakes';

function envFor(be: FakeBackend, init: Partial<LocalSettings> = {}) {
  const values: Record<string, unknown> = {};
  let s: LocalSettings = { ...LOCAL_DEFAULTS, enabled: true, model: 'a.gguf', ...init };
  let clock = 0;
  const env: ActionEnv = {
    backend: be, settings: () => s, raw: (k) => values[k], now: () => (clock += 10),
    set: (k, v) => { values[k] = v; if (k === 'ai.local.model') s = { ...s, model: String(v) }; },
  };
  return { env, values, get s() { return s; } };
}

describe('settings', () => {
  it('new keys resolve with safe defaults and tolerate garbage', () => {
    const r = resolveLocal({ 'ai.local.powerSave': 'banana', 'ai.local.customFim': '[1]', 'ai.local.debounceMs': 999999 });
    expect(r).toMatchObject({ enabled: false, langCs: true, langXaml: false, multiline: false, powerSave: 'pause', customFim: {} });
    expect(r.debounceMs).toBeLessThanOrEqual(3000);
    expect(parseMap('{"a.gguf":"qwen","b":3}')).toEqual({ 'a.gguf': 'qwen' });
    expect(parseMap('nonsense')).toEqual({});
  });
});

describe('overall state', () => {
  const st = (o: Partial<AiLocalStatus> = {}): AiLocalStatus => ({ allowed: true, reason: null, platformSupported: true, dataDir: 'd', engine: { installed: true, tag: 't', dir: 'x', missing: [], sizeBytes: 1 }, models: [], server: sv('stopped'), downloads: [], freeDiskBytes: null, freeRamBytes: null, ...o });
  const sv = (state: AiServerStatus['state']): AiServerStatus => ({ state, modelFile: 'a.gguf', restarts: 0, message: null, error: 'boom', errorKind: null, logPath: null });
  const dl: AiProgress = { target: 'model:x', state: 'downloading', receivedBytes: 1, totalBytes: 2, message: '', error: null };
  const base = { progress: {}, server: null, selected: 'a.gguf', presentFiles: ['a.gguf'] };
  it('covers every state of the page', () => {
    expect(overallState({ ...base, status: null }).state).toBe('unavailable');
    expect(overallState({ ...base, status: st({ allowed: false }) }).state).toBe('unavailable');
    expect(overallState({ ...base, status: st({ engine: { installed: false, tag: 't', dir: null, missing: ['x'], sizeBytes: 1 } }) }).state).toBe('not-installed');
    expect(overallState({ ...base, status: st(), selected: '' }).state).toBe('not-installed');
    expect(overallState({ ...base, status: st(), presentFiles: [] }).label).toBe('Model file missing');
    expect(overallState({ ...base, status: st(), progress: { 'model:x': dl } }).state).toBe('downloading');
    expect(overallState({ ...base, status: st() }).state).toBe('ready');
    expect(overallState({ ...base, status: st(), server: sv('starting') }).state).toBe('starting');
    expect(overallState({ ...base, status: st(), server: sv('ready') }).state).toBe('running');
    expect(overallState({ ...base, status: st(), server: sv('failed') }).state).toBe('error');
  });
});

describe('download numbers', () => {
  it('speed over a sliding window, reset when the counter restarts', () => {
    const m = new SpeedMeter(5000);
    expect(m.push(0, 0)).toBe(0);
    expect(m.push(1_000_000, 1000)).toBe(1_000_000);
    expect(m.push(3_000_000, 2000)).toBe(1_500_000);
    expect(m.push(10_000_000, 9000)).toBeGreaterThan(0);
    m.push(100, 9500); // went backwards (restart)
    expect(m.rate()).toBe(0);
    expect(formatEta(6_000_000, 1_000_000)).toBe('6 s left');
    expect(formatEta(1, 0)).toBe('');
    expect(formatMs(1234)).toBe('1.2 s');
  });
  it('estimates are guesses from the file size; measured values override them', () => {
    expect(estimateFor('qwen2.5-coder-0.5b-q8_0', 1).speed).toBe(5);
    expect(estimateFor(null, 3_000_000_000).speed).toBe(1);
    expect(estimateRamBytes(1 << 30, 8192)).toBeGreaterThan(estimateRamBytes(1 << 30, 2048));
    const m = withMeasured({}, 'a.gguf', { at: 1, startupMs: 900, firstTokenMs: 300, totalMs: 1300, rssBytes: 5e8, tokens: 11, context: 4096, threads: 0 });
    expect(tokensPerSecond(m['a.gguf'])).toBe(10);
    expect(parseMeasured(JSON.stringify(m))['a.gguf'].rssBytes).toBe(5e8);
    expect(parseMeasured('{"x":{"at":"no"}}')).toEqual({});
    const many = Array.from({ length: 20 }).reduce<ReturnType<typeof withMeasured>>((acc, _, i) => withMeasured(acc, `m${i}.gguf`, { ...m['a.gguf'], at: i }), {});
    expect(Object.keys(many)).toHaveLength(12);
  });
});

describe('switching models', () => {
  it('stops the old model completely, then starts the new one — no restart of the app', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'a.gguf';
    const t = envFor(be);
    expect(await switchModel(t.env, 'b.gguf')).toEqual({ started: true });
    expect(be.calls).toEqual(['stop', 'start:b.gguf']);
    expect(t.values['ai.local.model']).toBe('b.gguf');
    expect(be.starts[0]).toMatchObject({ modelFile: 'b.gguf', context: 4096 });
  });
  it('with the feature off the old model is stopped and nothing is started', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready';
    const t = envFor(be, { enabled: false });
    expect(await switchModel(t.env, 'b.gguf')).toEqual({ started: false });
    expect(be.calls).toEqual(['stop']);
  });
  it('the same model is a no-op; an engine that is missing or a start error never half-applies silently', async () => {
    const be = new FakeBackend();
    const t = envFor(be);
    expect(await switchModel(t.env, 'a.gguf')).toEqual({ started: false });
    expect(be.calls).toEqual([]);
    be.statusOverride = { engine: { installed: false, tag: 't', dir: null, missing: ['x'], sizeBytes: 1 } };
    expect(await switchModel(t.env, 'b.gguf')).toEqual({ started: false });
    expect(be.calls).not.toContain('start:b.gguf');
    be.statusOverride = {};
    be.startError = 'out of memory';
    await expect(switchModel(t.env, 'c.gguf')).rejects.toThrow('out of memory');
  });
  it('deleting the running model stops it first and forgets the selection and measurements', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'a.gguf';
    be.local = [{ file: 'a.gguf', path: 'p', size: 1, catalogId: null, verified: false, imported: false }];
    const t = envFor(be);
    t.values['ai.local.measured'] = JSON.stringify({ 'a.gguf': { at: 1, startupMs: 1, totalMs: 1 } });
    t.values['ai.local.customFim'] = JSON.stringify({ 'a.gguf': 'q', 'b.gguf': 'q' });
    await deleteModelFile(t.env, 'a.gguf');
    expect(be.calls).toEqual(['stop', 'delete:a.gguf']);
    expect(t.values['ai.local.model']).toBe('');
    expect(JSON.parse(t.values['ai.local.measured'] as string)).toEqual({});
    expect(JSON.parse(t.values['ai.local.customFim'] as string)).toEqual({ 'b.gguf': 'q' });
  });
});

describe('connection test', () => {
  it('start → health → infill, with timings, memory and output; the result is remembered', async () => {
    const be = new FakeBackend();
    const t = envFor(be);
    const names: string[] = [];
    const r = await runConnectionTest(t.env, (s) => names.push(s.name));
    expect(names).toEqual(['check', 'start', 'health', 'infill']);
    expect(r).toMatchObject({ ok: true, text: 'a + b;', endpoint: '/infill', tokens: 4, rssBytes: 300 * 1024 * 1024, error: null });
    expect(r.startupMs).toBeGreaterThan(0);
    expect(r.firstTokenMs).not.toBeNull();
    expect(r.totalMs).toBeGreaterThanOrEqual(r.firstTokenMs ?? 0);
    expect(parseMeasured(t.values['ai.local.measured'])['a.gguf']).toMatchObject({ rssBytes: 300 * 1024 * 1024, startupMs: r.startupMs });
    expect(be.calls).toEqual(['start:a.gguf']); // feature on: the model stays loaded
  });
  it('with the feature off the test stops what it started', async () => {
    const be = new FakeBackend();
    const r = await runConnectionTest(envFor(be, { enabled: false }).env);
    expect(r.ok).toBe(true);
    expect(be.calls).toEqual(['start:a.gguf', 'stop']);
  });
  it('an already running model: start-up is reported as not measured and the old value is kept', async () => {
    const be = new FakeBackend();
    be.serverState = 'ready'; be.currentModel = 'a.gguf';
    const t = envFor(be);
    t.values['ai.local.measured'] = JSON.stringify({ 'a.gguf': { at: 1, startupMs: 777, totalMs: 5 } });
    const r = await runConnectionTest(t.env);
    expect(r.startupMs).toBeNull();
    expect(parseMeasured(t.values['ai.local.measured'])['a.gguf'].startupMs).toBe(777);
  });
  it('reports the exact error of each stage and records nothing', async () => {
    const be = new FakeBackend();
    be.startError = 'Not enough free memory: 600 MB free';
    const t = envFor(be);
    const r = await runConnectionTest(t.env);
    expect(r).toMatchObject({ ok: false, error: 'Not enough free memory: 600 MB free' });
    expect(r.steps.at(-1)).toMatchObject({ name: 'start', ok: false });
    const be2 = new FakeBackend();
    be2.events = [{ requestId: 'r', kind: 'error', message: 'model rejected the request' }];
    expect((await runConnectionTest(envFor(be2).env)).error).toBe('model rejected the request');
    const be3 = new FakeBackend();
    be3.events = [{ requestId: 'r', kind: 'done' }];
    expect((await runConnectionTest(envFor(be3).env)).error).toMatch(/empty/);
    expect(t.values['ai.local.measured']).toBeUndefined();
    const be4 = new FakeBackend();
    expect((await runConnectionTest(envFor(be4, { model: '' }).env)).error).toMatch(/No model/);
    be4.statusOverride = { allowed: false, reason: 'Local AI is disabled because the application folder is not writable' };
    expect((await runConnectionTest(envFor(be4).env)).error).toMatch(/not writable/);
    expect(be4.calls).toEqual([]);
  });
  it('can be cancelled', async () => {
    const be = new FakeBackend();
    be.hang = true;
    const ac = new AbortController();
    const p = runConnectionTest(envFor(be).env, () => undefined, ac.signal);
    await new Promise((r) => setTimeout(r, 20));
    ac.abort();
    expect((await p).error).toBe('Cancelled');
    expect(be.cancelled).toBe(1);
  });
});
