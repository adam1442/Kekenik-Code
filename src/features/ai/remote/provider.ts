/** The automatic router as an ordinary `AiProvider`, so `TaskRouter` finds it by capability. */
import type { AiCapability, AiChunk, AiProvider, ChatRequest, ProviderHealth } from '../types';
import type { AutoRouter } from './router';

export class RemoteChatProvider implements AiProvider {
  readonly id = 'remote-auto';
  readonly label = 'Auto (chat providers)';
  readonly capabilities: ReadonlySet<AiCapability> = new Set<AiCapability>(['chat', 'tools']);
  private live = new Set<AbortController>();

  constructor(readonly router: AutoRouter) {}

  async health(signal: AbortSignal): Promise<ProviderHealth> {
    try {
      const chain = await this.router.chain(signal);
      return chain.length ? { ok: true, state: 'ready' } : { ok: false, state: 'unavailable', message: 'No chat provider is switched on.' };
    } catch (e) {
      return { ok: false, state: 'error', message: e instanceof Error ? e.message : String(e) };
    }
  }

  async *chat(req: ChatRequest, signal: AbortSignal): AsyncIterable<AiChunk> {
    const ctl = new AbortController();
    const abort = () => ctl.abort();
    if (signal.aborted) abort();
    signal.addEventListener('abort', abort, { once: true });
    this.live.add(ctl);
    try {
      yield* this.router.chat(req, ctl.signal);
    } finally {
      this.live.delete(ctl);
      signal.removeEventListener('abort', abort);
    }
  }

  async dispose(): Promise<void> {
    for (const c of this.live) c.abort();
    this.live.clear();
  }
}
