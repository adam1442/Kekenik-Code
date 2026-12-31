/**
 * Automatic routing: the best model that still has quota answers; a failure hands the request to the next one.
 * Ported from rayegan `router.js` (MIT, see THIRD-PARTY.md), extended to streaming, tools, cancel and a usage ledger.
 */
import { AiError, type AiChunk, type ChatMessage, type ChatRequest } from '../types';
import { networkRevision, planRoute } from './route';
import { candidatesOf, orderChain, parseModels } from './catalog';
import { emptyQuota, Quota, type FailureInfo, type QuotaState, type Ticket } from './quota';
import { Assembler, estimateTokens, toWireBody } from './stream';
import type { Candidate, ModelInfo, ProviderDef, RemoteBackend, RemoteConfig, TransportEvent, TransportRequest, UsageRecord } from './types';

const MODELS_TTL = 6 * 60 * 60 * 1000;
const STICKY_TTL = 2 * 60 * 60 * 1000;
const STICKY_MAX = 200;
const PROXY_TTL = 6 * 60 * 60 * 1000;

export interface RouterOptions {
  now?: () => number;
  maxAttempts?: number;
  /** No first byte of an answer within this time -> next model. */
  firstTokenMs?: number;
  /** Silence in the middle of a stream. */
  idleMs?: number;
  /** The local model may have to be loaded first. */
  localFirstTokenMs?: number;
  modelsMs?: number;
  /** A direct attempt with a proxy behind it gives up this early: blocked connections often just hang. */
  directMs?: number;
  /** The master switch: `false` = nothing is sent. */
  enabled?: () => boolean;
  /** Used when a request does not set them itself. */
  defaults?: () => { temperature?: number; maxTokens?: number };
  /** After each attempt was recorded (status bar). */
  onRequest?: (info: RequestInfo) => void;
}

export interface RequestInfo { candidate: Candidate; proxied: boolean; record: UsageRecord }

/** `until` = when a skipped model can be used again. */
export interface Attempt { id: string; reason: string; until?: number }

export class RouterError extends AiError {
  constructor(message: string, public readonly attempts: Attempt[]) {
    super('failed', message);
    this.name = 'RouterError';
  }
}

export interface ProviderStatus { state: 'ok' | 'needs-key' | 'bad-key' | 'blocked' | 'unreachable' | 'disabled'; models: number; detail?: string }

interface Saved {
  quota: QuotaState;
  models: Record<string, { at: number; url: string; list: ModelInfo[] }>;
  noTools: string[];
  sticky: Record<string, { id: string; at: number }>;
  proxied: Record<string, number>;
}

const fresh = (): Saved => ({ quota: emptyQuota(), models: {}, noTools: [], sticky: {}, proxied: {} });

/** FNV-1a; only used to recognise a conversation, the text itself is never stored. */
export function conversationKey(req: ChatRequest): string {
  const i = req.messages.findIndex((m) => m.role === 'user');
  const head = req.conversationId ?? JSON.stringify(req.messages.slice(0, i < 0 ? 1 : i + 1).map((m) => [m.role, m.content]));
  let h = 0x811c9dc5;
  for (let n = 0; n < head.length; n++) h = Math.imul(h ^ head.charCodeAt(n), 0x01000193);
  return (h >>> 0).toString(16);
}

/** Messages that ask the next model to finish an interrupted answer. Earlier tool results stay as history; nothing is run again. */
export function continuationMessages(messages: ChatMessage[], partial: string): ChatMessage[] {
  return [
    ...messages,
    { role: 'assistant', content: partial },
    { role: 'user', content: 'Your previous answer was cut off. Continue exactly where it stopped, without repeating it. Do not repeat tool calls that were already made.' },
  ];
}

const token = (s: string, max: number): string => s.replace(/[\s\u0000-\u001f]+/g, '_').slice(0, max) || '-';

interface Outcome { ok: boolean; reason: string; shown: boolean }

export class AutoRouter {
  private saved: Saved = fresh();
  private quota = new Quota(this.saved.quota);
  private loading: Promise<void> | null = null;
  private writes: Promise<void> = Promise.resolve();
  private config: RemoteConfig | null = null;
  private seq = 0;
  private revision = networkRevision();
  private closed = false;
  readonly status = new Map<string, ProviderStatus>();
  private readonly now: () => number;

  constructor(private readonly backend: RemoteBackend, private readonly opts: RouterOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  // ------------------------------------------------------------------------------------------ state

  private load(): Promise<void> {
    return (this.loading ??= (async () => {
      try {
        const s = (await this.backend.loadState()) as Partial<Saved> | null;
        if (s && typeof s === 'object') this.saved = { ...fresh(), ...s, quota: { ...emptyQuota(), ...s.quota } };
      } catch { /* a lost state file only costs today's counters */ }
      this.quota = new Quota(this.saved.quota, this.now);
    })());
  }

  private save(): Promise<void> {
    this.writes = this.writes.then(() => (this.closed ? undefined : this.backend.saveState(this.saved))).catch(() => undefined);
    return this.writes;
  }

  /** Nothing is written any more (all AI data is being deleted, or the AI was switched off and replaced). */
  close(): Promise<void> {
    this.closed = true;
    return this.writes;
  }

  /** The priority changed: open conversations follow it instead of staying on their model. */
  async forgetSticky(): Promise<void> {
    await this.load();
    this.saved.sticky = {};
    await this.save();
  }

  /** The counters and cooldowns as they are now. */
  async quotaState(): Promise<QuotaState> {
    await this.load();
    return this.saved.quota;
  }

  private assertOn(): void {
    if (this.opts.enabled?.() === false) throw new AiError('no-provider', 'AI is turned off (Settings ▸ AI ▸ General).');
  }

  /** Call after the configuration or a key changed. */
  async invalidate(providerId?: string): Promise<void> {
    await this.load();
    this.config = null;
    if (providerId) {
      this.quota.unpark(providerId);
      delete this.saved.models[providerId];
      this.status.delete(providerId);
      await this.save();
    }
  }

  async getConfig(): Promise<RemoteConfig> {
    await this.load();
    if (this.revision !== networkRevision()) {
      this.revision = networkRevision();
      this.config = null;
      this.saved.proxied = {};
    }
    return (this.config ??= await this.backend.config());
  }

  async usageOf(c: Candidate): Promise<ReturnType<Quota['usageOf']>> {
    await this.load();
    return this.quota.usageOf(c);
  }

  // ------------------------------------------------------------------------------------------ discovery

  private plan(cfg: RemoteConfig, def: ProviderDef) {
    return planRoute(cfg, def, (this.saved.proxied[def.id] ?? 0) > this.now());
  }

  private async getModels(providerId: string, route: 'system' | 'direct' | 'proxy', signal: AbortSignal, timeoutMs: number): Promise<{ status: number; body: string; error: string }> {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, timeoutMs);
    const out = { status: 0, body: '', error: '' };
    try {
      for await (const e of this.backend.request({ providerId, kind: 'models', route }, ctl.signal)) {
        if (e.kind === 'response') out.status = e.status;
        else if (e.kind === 'body') out.body += e.text;
        else if (e.kind === 'error') out.error = e.message;
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
    return out;
  }

  private async fetchModels(def: ProviderDef, cfg: RemoteConfig, signal: AbortSignal): Promise<ModelInfo[]> {
    let { route, fallback } = this.plan(cfg, def);
    const exclude = cfg.catalog.exclude;
    let r = await this.getModels(def.id, route, signal, this.opts.modelsMs ?? 20_000);
    if (fallback && (r.status === 403 || r.status === 0) && !signal.aborted) {
      route = 'proxy';
      r = await this.getModels(def.id, route, signal, this.opts.modelsMs ?? 20_000);
    }
    if (r.status !== 200 || r.error) {
      delete this.saved.proxied[def.id];
      const state = r.status === 401 ? 'bad-key' : r.status === 403 ? 'blocked' : 'unreachable';
      this.status.set(def.id, { state, models: 0, detail: r.error || (r.status ? `GET /models returned ${r.status}` : 'no answer') });
      throw new Error(state);
    }
    if (route === 'proxy') this.saved.proxied[def.id] = this.now() + PROXY_TTL;
    return parseModels(def, JSON.parse(r.body), exclude);
  }

  private async modelsOf(def: ProviderDef, cfg: RemoteConfig, signal: AbortSignal, force: boolean): Promise<ModelInfo[]> {
    const listed: ModelInfo[] = (def.models ?? []).map((id) => ({ id }));
    if (def.id === 'local') return def.modelFile ? [{ id: def.modelFile, tools: false }] : [];
    // A custom server with a typed model list does not need discovery.
    if (def.custom ? listed.length > 0 : !def.discover) {
      this.status.set(def.id, { state: 'ok', models: listed.length });
      return listed;
    }
    const cached = this.saved.models[def.id];
    const url = def.baseUrl ?? '';
    const usable = cached && cached.url === url;
    if (!force && usable && this.now() - cached.at < MODELS_TTL) return cached.list;
    try {
      const found = await this.fetchModels(def, cfg, signal);
      const list = [...new Map([...listed, ...found].map((m) => [m.id, m])).values()];
      this.saved.models[def.id] = { at: this.now(), url, list };
      this.status.set(def.id, { state: 'ok', models: list.length });
      await this.save();
      return list;
    } catch {
      return usable ? cached.list : listed; // stale beats nothing
    }
  }

  /** All candidates of the enabled providers, best first. Also fills `status`. */
  async chain(signal: AbortSignal, force = false): Promise<Candidate[]> {
    if (this.opts.enabled?.() === false) return [];
    const cfg = await this.getConfig();
    const defs = cfg.catalog.providers;
    const found = await Promise.all(
      defs.map(async (def) => {
        if (def.enabled !== true) { this.status.set(def.id, { state: 'disabled', models: 0 }); return []; }
        const secret = cfg.secrets[def.id] ?? 'none';
        const needsKey = !def.keyless && !def.custom && def.id !== 'local';
        if (secret === 'otherAddress' || secret === 'unreadable' || (secret === 'none' && needsKey)) {
          this.status.set(def.id, { state: 'needs-key', models: 0, detail: secret === 'none' ? undefined : 'the saved key cannot be used, enter it again' });
          return [];
        }
        const models = await this.modelsOf(def, cfg, signal, force);
        return candidatesOf(def, models, cfg.catalog);
      }),
    );
    const chain = orderChain(found.flat(), defs.map((d) => d.id), cfg.user?.order);
    for (const c of chain) if (this.saved.noTools.includes(`${c.provider}/${c.model}`)) c.tools = false;
    return chain;
  }

  // ------------------------------------------------------------------------------------------ chat

  async *chat(req: ChatRequest, signal: AbortSignal): AsyncIterable<AiChunk> {
    const cancelled = () => new AiError('cancelled', 'Cancelled');
    if (signal.aborted) throw cancelled();
    this.assertOn();
    const d = this.opts.defaults?.() ?? {};
    req = { ...req, temperature: req.temperature ?? d.temperature, maxTokens: req.maxTokens ?? d.maxTokens };
    let list = await this.chain(signal);
    if (signal.aborted) throw cancelled();
    const pinned = req.model && req.model !== 'auto' ? req.model : undefined;
    if (pinned) list = list.filter((c) => `${c.provider}/${c.model}` === pinned);
    if (!list.length) throw new AiError('no-provider', pinned ? `The model ${pinned} is not available.` : 'No chat model is available. Switch on a provider (and enter its key).');
    if (req.tools?.length) {
      list = list.filter((c) => c.tools !== false);
      if (!list.length) throw new AiError('missing-capability', 'None of the available models can call tools.');
    }
    const key = conversationKey(req);
    const sticky = this.saved.sticky[key];
    const previous = sticky && this.now() - sticky.at < STICKY_TTL ? sticky.id : undefined;
    const at = list.findIndex((c) => `${c.provider}/${c.model}` === previous);
    if (at > 0) list = [list[at]!, ...list.slice(0, at), ...list.slice(at + 1)];
    const first = previous ?? `${list[0]!.provider}/${list[0]!.model}`;

    const estimate = estimateTokens(JSON.stringify(req.messages) + (req.tools ? JSON.stringify(req.tools) : ''));
    const attempts: Attempt[] = [];
    let sent = 0;
    const unreached: Candidate[] = [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i]!;
      if (sent >= (this.opts.maxAttempts ?? 8)) break;
      if (signal.aborted) throw cancelled();
      const id = `${c.provider}/${c.model}`;
      const check = this.quota.check(c, estimate);
      if (!check.ok) { attempts.push({ id, reason: check.reason, until: check.until }); continue; }
      sent++;
      const changed = id !== first;
      const announce: AiChunk = {
        type: 'model', provider: c.provider, model: c.model, label: `${c.def.name ?? c.provider} · ${c.model}`, changed,
        previous: changed ? first : undefined, reason: changed ? (attempts.at(-1)?.reason ?? 'unavailable') : undefined,
      };
      const next = () => list.slice(i + 1).find((x) => this.quota.check(x, estimate).ok);
      const outcome = yield* this.attempt(c, req, key, estimate, announce, next, signal);
      if (outcome.ok || outcome.shown) return;
      attempts.push({ id, reason: outcome.reason });
      if (outcome.reason === 'network') unreached.push(c);
    }
    // Several different services that all cannot be reached means our connection is down: none of them is at fault,
    // so none stays parked (retrying while offline would otherwise back every model off for hours).
    if (unreached.length === sent && new Set(unreached.map((c) => c.provider)).size > 1) {
      for (const c of unreached) this.quota.release(c);
      await this.save();
      throw new RouterError('Cannot reach any AI provider. Check your internet connection or AI \u25b8 Network, then send again.', attempts);
    }
    const summary = attempts.slice(0, 8).map((a) => `${a.id}: ${a.reason}`).join('; ');
    throw new RouterError(`Every available model is out of quota or failing right now (${summary}).`, attempts);
  }

  private async *attempt(c: Candidate, req: ChatRequest, convKey: string, estimate: number, announce: AiChunk, next: () => Candidate | undefined, signal: AbortSignal): AsyncGenerator<AiChunk, Outcome> {
    const cfg = await this.getConfig();
    const id = `${c.provider}/${c.model}`;
    const started = this.now();
    const requestId = `c${started.toString(36)}-${(++this.seq).toString(36)}`;
    const isLocal = c.provider === 'local';
    const streamUsage = c.def.streamUsage ?? (!c.def.custom && !isLocal && c.provider !== 'mistral');
    const answer = new Assembler();
    let status: number | undefined;
    let headers: Record<string, string> = {};
    let body = '';
    let failureText = '';
    let timedOut = false;
    let ttft: number | undefined;
    let shown = false; // answer text reached the user
    let announced = false;
    let held = '';
    let ticket: Ticket | undefined;
    let recorded = false;

    const record = async (state: UsageRecord['status'], reason?: string): Promise<void> => {
      recorded = true;
      const answered = status === 200;
      const output = answer.usage.output ?? (answered ? estimateTokens(answer.text + answer.reasoning) : undefined);
      const input = answer.usage.input ?? (answered ? estimate : undefined);
      if (ticket && answered) this.quota.tokens(ticket, (input ?? 0) + (output ?? 0));
      const rate = Object.fromEntries(Object.entries(headers).filter(([k]) => k === 'retry-after' || k.startsWith('x-ratelimit-')).slice(0, 16));
      const rec: UsageRecord = {
        ts: started, provider: c.provider, model: token(c.model, 200), requestId, conversation: convKey, status: state, reason, httpStatus: status,
        inputTokens: input, outputTokens: output,
        inputEstimated: input !== undefined && answer.usage.input === undefined,
        outputEstimated: output !== undefined && answer.usage.output === undefined,
        ttftMs: ttft, durationMs: this.now() - started, rate,
      };
      if (this.closed) return;
      // Queued with the state writes, so that `close()` also waits for it.
      this.writes = this.writes.then(() => this.backend.appendUsage(rec)).catch(() => undefined);
      await this.save();
      this.opts.onRequest?.({ candidate: c, proxied: route === 'proxy', record: rec });
    };

    let { route, fallback } = this.plan(cfg, c.def);
    let ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; ctl.abort(); }, ms);
    };
    try {
      ticket = this.quota.sent(c);
      await this.save();
      for (;;) {
        const request: TransportRequest = {
          providerId: c.provider, kind: 'chat', route, body: toWireBody(req, c.model, streamUsage),
          ...(isLocal ? { local: { modelFile: c.def.modelFile ?? c.model, context: c.def.context } } : {}),
        };
        const firstMs = this.opts.firstTokenMs ?? 60_000;
        arm(isLocal ? (this.opts.localFirstTokenMs ?? 240_000) : fallback ? Math.min(firstMs, this.opts.directMs ?? 25_000) : firstMs);
        let networkError = '';
        const events: AsyncIterable<TransportEvent> = this.backend.request(request, ctl.signal);
        for await (const e of events) {
          if (signal.aborted || timedOut) break;
          if (e.kind === 'response') { status = e.status; headers = e.headers; }
          else if (e.kind === 'error') networkError = e.message;
          else if (e.kind === 'sse' || e.kind === 'body') {
            if (status !== 200) { if (e.kind === 'body') body += e.text; continue; }
            arm(this.opts.idleMs ?? 90_000);
            for (const payload of e.kind === 'sse' ? e.data : [e.text]) {
              const d = answer.feed(payload);
              if ((d.text || d.reasoning) && ttft === undefined) ttft = this.now() - started;
              if (d.reasoning) {
                if (!announced) { announced = true; yield announce; }
                yield { type: 'reasoning', text: d.reasoning };
              }
              if (d.text) {
                held += d.text;
                // Whitespace alone is not an answer: nothing is shown until there is something.
                if (shown || held.trim()) {
                  if (!announced) { announced = true; yield announce; }
                  shown = true;
                  yield { type: 'text', text: held };
                  held = '';
                }
              }
            }
          }
        }
        failureText = networkError;
        if (fallback && !signal.aborted && (status === 403 || status === undefined)) {
          route = 'proxy';
          fallback = false;
          this.saved.proxied[c.provider] = this.now() + PROXY_TTL;
          status = undefined; headers = {}; body = ''; failureText = ''; timedOut = false;
          ctl.abort(); // the direct attempt may still be running after a time-out
          ctl = new AbortController();
          continue;
        }
        break;
      }
      clearTimeout(timer);
      // Stay on the proxy only while it works.
      if (route === 'proxy' && status !== 200 && status !== 429) delete this.saved.proxied[c.provider];

      if (signal.aborted) {
        if (ticket && status === undefined) this.quota.refund(ticket);
        await record('cancelled');
        throw new AiError('cancelled', 'Cancelled');
      }

      const calls = answer.complete && !answer.error && !failureText && !timedOut ? answer.toolCalls() : null;
      let info: FailureInfo | undefined;
      if (status === undefined) info = timedOut ? { timeout: true } : { network: true };
      else if (status !== 200) info = { status, text: body, headers, hadTools: !!req.tools?.length };
      else if (answer.error) info = { status: answer.error.status, text: answer.error.message, headers };
      else if (timedOut) info = { timeout: true };
      else if (failureText || !answer.complete) info = { network: true };
      else if (calls === null) info = { text: 'bad tool call' };
      else if (!answer.text.trim() && !calls.length) info = { empty: true };

      if (!info && calls) {
        this.quota.success(c);
        this.quota.noteHeaders(c, headers);
        this.remember(convKey, id);
        await record('ok');
        if (!announced) { announced = true; yield announce; }
        for (const t of calls) yield { type: 'tool-call', id: t.id, name: t.name, input: t.input, arguments: t.arguments };
        yield {
          type: 'done',
          stats: {
            provider: c.provider, model: c.model, finishReason: answer.finishReason,
            tokensEvaluated: answer.usage.input ?? estimate, tokensPredicted: answer.usage.output ?? estimateTokens(answer.text + answer.reasoning),
            estimated: answer.usage.input === undefined || answer.usage.output === undefined, generateMs: this.now() - started,
          },
        };
        return { ok: true, reason: '', shown };
      }

      const verdict = this.quota.failure(c, info ?? {});
      // The provider did not count a request it never got or refused for rate.
      if (ticket && (status === undefined || status === 429)) this.quota.refund(ticket);
      if (status !== undefined) this.quota.noteHeaders(c, headers);
      if (verdict.kind === 'no-tools' && !this.saved.noTools.includes(id)) this.saved.noTools.push(id);
      if (shown) {
        await record('interrupted', verdict.kind);
        const n = next();
        yield { type: 'interrupted', message: `The answer from ${id} was cut off (${verdict.kind}).`, next: n && { provider: n.provider, model: n.model } };
      } else {
        await record('failed', verdict.kind);
      }
      return { ok: false, reason: verdict.kind, shown };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      ctl.abort();
      if (!recorded) await record('cancelled'); // the consumer stopped reading
    }
  }

  private remember(key: string, id: string): void {
    this.saved.sticky[key] = { id, at: this.now() };
    const keys = Object.keys(this.saved.sticky);
    if (keys.length > STICKY_MAX) delete this.saved.sticky[keys.sort((a, b) => this.saved.sticky[a]!.at - this.saved.sticky[b]!.at)[0]!];
  }

  /** `doctor`: asks one provider for its models now. */
  async check(providerId: string, signal: AbortSignal): Promise<ProviderStatus> {
    this.assertOn();
    await this.invalidate(providerId);
    const cfg = await this.getConfig();
    const def = cfg.catalog.providers.find((p) => p.id === providerId);
    if (!def) throw new AiError('provider-missing', `Unknown provider ${providerId}`);
    // A provider with a fixed list is still asked for /models so that the key and the network are really tested.
    try {
      const list = await this.fetchModels(def, cfg, signal);
      const usable = candidatesOf(def, def.discover || (def.custom && !def.models?.length) ? list : (def.models ?? []).map((m) => ({ id: m })), cfg.catalog);
      const s: ProviderStatus = { state: 'ok', models: usable.length };
      this.status.set(providerId, s);
      return s;
    } catch {
      const s = this.status.get(providerId) ?? { state: 'unreachable' as const, models: 0 };
      // Fixed-list providers need not implement GET /models (Cloudflare): that says nothing about the key.
      if (!def.discover && def.models?.length && /returned (404|405)$/.test(s.detail ?? '')) {
        const unverified: ProviderStatus = { state: 'ok', models: def.models.length, detail: 'This provider has no model list; the key is checked by the first message.' };
        this.status.set(providerId, unverified);
        return unverified;
      }
      return s;
    }
  }
}

