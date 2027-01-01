import { AiError, type AiCapability, type AiChunk, type AiProvider, type FimRequest, type ProviderHealth } from '../../types';
import { toStats, type LocalBackend, type StartOptions } from './backend';
import type { LocalSettings } from './settings';

export const LOCAL_PROVIDER_ID = 'local-llama';

export const startOptions = (s: LocalSettings): StartOptions => ({ modelFile: s.model, threads: s.threads, context: s.context, idleMinutes: s.idleMinutes, fimFrom: s.customFim[s.model] ?? null });

/**
 * The offline provider: a pinned llama.cpp server driven by the Rust side (`src-tauri/src/ai`). FIM only. The model server is started
 * by the first request and stopped by idle timeout, by `dispose()` or when the application closes.
 */
export class LocalProvider implements AiProvider {
  readonly id = LOCAL_PROVIDER_ID;
  readonly label = 'Local model (llama.cpp, offline)';
  readonly capabilities: ReadonlySet<AiCapability> = new Set<AiCapability>(['fim']);

  constructor(private readonly backend: LocalBackend, private readonly settings: () => LocalSettings) {}

  async health(signal: AbortSignal): Promise<ProviderHealth> {
    try {
      const st = await this.backend.status();
      if (signal.aborted) return { ok: false, state: 'unavailable', message: 'cancelled' };
      if (!st.allowed) return { ok: false, state: 'unavailable', message: st.reason ?? 'Local AI is not available on this system' };
      if (!st.engine.installed) return { ok: false, state: 'unavailable', message: 'The model engine is not installed' };
      const model = this.settings().model;
      if (!model) return { ok: false, state: 'unavailable', message: 'No model selected' };
      const sv = st.server;
      if (sv.state === 'failed') return { ok: false, state: 'error', message: sv.error ?? 'The model engine failed' };
      if (sv.state === 'ready') return { ok: true, state: 'ready' };
      if (sv.state === 'starting' || sv.state === 'restarting') return { ok: false, state: 'starting', message: sv.message ?? undefined };
      return { ok: true, state: 'stopped', message: 'Starts when needed' };
    } catch (e) {
      return { ok: false, state: 'unavailable', message: e instanceof Error ? e.message : String(e) };
    }
  }

  async *fim(req: FimRequest, signal: AbortSignal): AsyncIterable<AiChunk> {
    const s = this.settings();
    if (!s.model) throw new AiError('not-ready', 'No local model is selected');
    const params = { prefix: req.prefix, suffix: req.suffix, maxTokens: req.maxTokens ?? s.maxTokens, temperature: req.temperature ?? 0, stop: req.stop, extra: req.extra };
    for await (const e of this.backend.infill(startOptions(s), params, signal)) {
      if (e.kind === 'delta') {
        const timing = e.promptTokens != null && e.promptMs != null ? { promptTokens: e.promptTokens, promptMs: e.promptMs } : undefined;
        if (e.text) yield { type: 'text', text: e.text, ...(timing ? { timing } : {}) };
        continue;
      }
      if (e.kind === 'done') { yield { type: 'done', stats: toStats(e) }; return; }
      if (e.kind === 'cancelled') return;
      throw new AiError('failed', e.message ?? 'The local model failed');
    }
  }

  async dispose(): Promise<void> {
    try { await this.backend.stop(); } catch { /* the process may already be gone */ }
    this.backend.dispose();
  }
}
