import type { LocalBackend } from './backend';
import { parseMeasured, withMeasured, withoutMeasured } from './measure';
import { startOptions } from './provider';
import { parseMap, type LocalSettings } from './settings';

/** What the panel actions need from the host; a test supplies fakes. */
export interface ActionEnv {
  backend: LocalBackend;
  settings(): LocalSettings;
  /** Writes an `ai.local.*` / any setting. */
  set(key: string, value: unknown): void;
  /** Raw value of a setting (for the JSON side tables). */
  raw(key: string): unknown;
  now(): number;
  /**
   * Central policy: may an *automatic* start happen right now (Smart Completion on && ghost text on && local provider on)? Asked again
   * after every await, because a setting can flip while a model is stopping or loading. The explicit Start button does not use it.
   * Absent = the old rule (`settings().enabled`).
   */
  autoStart?(): boolean;
}
const mayAutoStart = (env: ActionEnv): boolean => env.autoStart ? env.autoStart() : env.settings().enabled;

/**
 * Switches the model without restarting the application: the running process is stopped completely (and awaited) before the new
 * one is started. The new process is only started when the feature is on; with it off nothing is ever started.
 */
export async function switchModel(env: ActionEnv, file: string): Promise<{ started: boolean }> {
  const before = env.settings();
  if (before.model === file) return { started: false };
  const st = await env.backend.status();
  if (st.server.state !== 'stopped') await env.backend.stop();
  env.set('ai.local.model', file);
  // "Use" only changes the selection unless the runtime is wanted *now* (checked after the awaits above, not from the settings read before them)
  if (!mayAutoStart(env) || !st.allowed || !st.engine.installed || !file) return { started: false };
  await env.backend.start(startOptions({ ...before, model: file }));
  if (!mayAutoStart(env)) { await env.backend.stop(); return { started: false }; } // switched off while the model was loading
  return { started: true };
}

/** Deletes a model file: stops it first when it is the running model, clears the selection and the remembered measurement. */
export async function deleteModelFile(env: ActionEnv, file: string): Promise<void> {
  const st = await env.backend.status();
  if (st.server.state !== 'stopped' && st.server.modelFile === file) await env.backend.stop();
  if (env.settings().model === file) env.set('ai.local.model', '');
  await env.backend.deleteModel(file);
  env.set('ai.local.measured', JSON.stringify(withoutMeasured(parseMeasured(env.raw('ai.local.measured')), file)));
  const fim = parseMap(env.raw('ai.local.customFim'));
  if (file in fim) { delete fim[file]; env.set('ai.local.customFim', JSON.stringify(fim)); }
}

export const SAMPLE_PREFIX = 'public static int Add(int a, int b)\n{\n    return ';
export const SAMPLE_SUFFIX = '\n}\n';

export interface TestStep { name: 'check' | 'start' | 'health' | 'infill'; ok: boolean; ms: number | null; detail: string }
export interface TestReport {
  ok: boolean;
  model: string;
  steps: TestStep[];
  /** null = the process was already running, start-up was not measured */
  startupMs: number | null;
  firstTokenMs: number | null;
  totalMs: number | null;
  rssBytes: number | null;
  tokens: number | null;
  text: string;
  endpoint: string | null;
  error: string | null;
}

/**
 * "Test connection": start (if needed) → health → one sample infill, measuring start-up, time to the first token, total time and
 * the memory of the model process. A successful run is remembered per model (`ai.local.measured`). When the feature is off the
 * process is stopped again afterwards, so a test never leaves something running.
 */
export async function runConnectionTest(env: ActionEnv, onStep: (s: TestStep) => void = () => undefined, signal: AbortSignal = new AbortController().signal): Promise<TestReport> {
  const s = env.settings();
  const rep: TestReport = { ok: false, model: s.model, steps: [], startupMs: null, firstTokenMs: null, totalMs: null, rssBytes: null, tokens: null, text: '', endpoint: null, error: null };
  const step = (name: TestStep['name'], ok: boolean, ms: number | null, detail: string): void => { const t = { name, ok, ms, detail }; rep.steps.push(t); onStep(t); };
  const fail = (e: unknown, name: TestStep['name'], ms: number | null): TestReport => { rep.error = e instanceof Error ? e.message : String(e); step(name, false, ms, rep.error); return rep; };
  let startedHere = false;
  const cancelled = (name: TestStep['name'], ms: number | null = null): TestReport => fail('Cancelled', name, ms);
  try {
    if (signal.aborted) return cancelled('check');
    const st = await env.backend.status();
    if (signal.aborted) return cancelled('check');
    if (!st.allowed) return fail(st.reason ?? 'Local AI is not available on this system', 'check', null);
    if (!st.engine.installed) return fail('The model engine is not installed. Install it first.', 'check', null);
    if (!s.model) return fail('No model selected. Choose one with “Use”.', 'check', null);
    step('check', true, null, `${st.engine.manual ? 'manual llama-server' : `llama.cpp ${st.engine.tag}`}, model ${s.model}`);

    const wasRunning = st.server.state === 'ready' && st.server.modelFile === s.model;
    const t0 = env.now();
    try { await env.backend.start(startOptions(s)); } catch (e) { return fail(e, 'start', env.now() - t0); }
    startedHere = !wasRunning;
    // Cancel during the (long) model load: the answer of `start` arrives after the abort event, so the state is read here, not awaited as an event.
    if (signal.aborted) return cancelled('start', env.now() - t0);
    if (!wasRunning) rep.startupMs = Math.round(env.now() - t0);
    step('start', true, rep.startupMs, wasRunning ? 'already running (start-up time not measured)' : 'process started and loaded the model');

    const sv = (await env.backend.status()).server;
    if (signal.aborted) return cancelled('health');
    if (sv.state !== 'ready') return fail(sv.error ?? `The model server is “${sv.state}”, not ready`, 'health', null);
    step('health', true, null, 'the server answers');

    const t1 = env.now();
    let raw = '';
    const params = { prefix: SAMPLE_PREFIX, suffix: SAMPLE_SUFFIX, maxTokens: 24, temperature: 0 };
    const ac = new AbortController();
    const onAbort = (): void => ac.abort();
    // the child signal starts in the caller's state: an abort that already happened is never re-dispatched
    if (signal.aborted) return cancelled('infill', 0);
    signal.addEventListener('abort', onAbort, { once: true });
    const guard = setTimeout(() => ac.abort(), 90_000);
    try {
      for await (const e of env.backend.infill(startOptions(s), params, ac.signal)) {
        if (e.kind === 'delta' && e.text) { if (rep.firstTokenMs === null) rep.firstTokenMs = Math.round(env.now() - t1); raw += e.text; }
        else if (e.kind === 'done') { rep.tokens = e.tokensPredicted ?? null; rep.endpoint = e.endpoint ?? null; }
        else if (e.kind === 'error') return fail(e.message ?? 'The model reported an error', 'infill', Math.round(env.now() - t1));
        else if (e.kind === 'cancelled') return fail(signal.aborted ? 'Cancelled' : 'No answer within 90 s', 'infill', Math.round(env.now() - t1));
      }
    } finally { clearTimeout(guard); signal.removeEventListener('abort', onAbort); }
    if (signal.aborted) return cancelled('infill', Math.round(env.now() - t1));
    rep.totalMs = Math.round(env.now() - t1);
    rep.text = raw.trim();
    if (!rep.text) return fail('The model started but produced an empty completion.', 'infill', rep.totalMs);
    step('infill', true, rep.totalMs, `first token after ${rep.firstTokenMs ?? '?'} ms`);

    try { rep.rssBytes = (await env.backend.processInfo()).rssBytes; } catch { rep.rssBytes = null; }
    if (signal.aborted) return cancelled('infill', rep.totalMs); // a cancel that raced with the answer: nothing is reported or remembered
    rep.ok = true;
    const map = parseMeasured(env.raw('ai.local.measured'));
    env.set('ai.local.measured', JSON.stringify(withMeasured(map, s.model, {
      at: Date.now(), startupMs: rep.startupMs ?? map[s.model]?.startupMs ?? 0, firstTokenMs: rep.firstTokenMs, totalMs: rep.totalMs, rssBytes: rep.rssBytes, tokens: rep.tokens, context: s.context, threads: s.threads,
    })));
    return rep;
  } catch (e) {
    return fail(e, rep.steps.length ? 'infill' : 'check', null);
  } finally {
    // a test never leaves behind a process the runtime contract does not want (policy asked now, not read before the test)
    if (!mayAutoStart(env) && startedHere) { try { await env.backend.stop(); } catch { /* already gone */ } }
  }
}
