import type { ProviderRegistry } from './registry';
import { AiError, type AiCapability, type AiChunk, type AiProvider, type AiTask, type FimRequest, type ChatRequest, type ProviderHealth } from './types';

/** Capabilities a provider must have to serve a task. Adding a task = adding a row. */
export const TASK_REQUIREMENTS: Readonly<Record<AiTask, readonly AiCapability[]>> = {
  inlineCompletion: ['fim'],
  fixError: ['chat'],
  chat: ['chat'],
  editFile: ['chat', 'tools'],
};

/**
 * Chooses the provider for a task. An explicit route (`setRoute`) must name a registered provider that has the capabilities;
 * without a route the first registered provider that qualifies is used. Routes are plain data, so settings can drive them.
 */
export class TaskRouter {
  private routes = new Map<AiTask, string>();
  constructor(private readonly registry: ProviderRegistry) {}

  setRoute(task: AiTask, providerId: string | null): void {
    if (providerId) this.routes.set(task, providerId);
    else this.routes.delete(task);
  }
  getRoute(task: AiTask): string | null { return this.routes.get(task) ?? null; }

  private qualifies(p: AiProvider, task: AiTask): boolean {
    return TASK_REQUIREMENTS[task].every((c) => p.capabilities.has(c));
  }

  /** The provider for `task`, or `null`. */
  tryResolve(task: AiTask): AiProvider | null {
    try { return this.resolve(task); } catch { return null; }
  }

  resolve(task: AiTask): AiProvider {
    const need = TASK_REQUIREMENTS[task].join(' + ');
    const routed = this.routes.get(task);
    if (routed) {
      const p = this.registry.get(routed);
      if (!p) throw new AiError('provider-missing', `The provider "${routed}" chosen for ${task} is not available`);
      if (!this.qualifies(p, task)) throw new AiError('missing-capability', `Provider "${p.label}" cannot do ${task} (needs ${need})`);
      return p;
    }
    const p = this.registry.list().find((x) => this.qualifies(x, task));
    if (!p) throw new AiError('no-provider', `No AI provider with ${need} is available for ${task}`);
    return p;
  }

  health(task: AiTask, signal: AbortSignal): Promise<ProviderHealth> {
    try { return this.resolve(task).health(signal); } catch (e) { return Promise.resolve({ ok: false, state: 'unavailable', message: (e as Error).message }); }
  }

  fim(task: AiTask, req: FimRequest, signal: AbortSignal): AsyncIterable<AiChunk> {
    const p = this.resolve(task);
    if (!p.fim) throw new AiError('missing-capability', `Provider "${p.label}" declares fim but does not implement it`);
    return p.fim(req, signal);
  }

  chat(task: AiTask, req: ChatRequest, signal: AbortSignal): AsyncIterable<AiChunk> {
    const p = this.resolve(task);
    if (!p.chat) throw new AiError('missing-capability', `Provider "${p.label}" declares chat but does not implement it`);
    return p.chat(req, signal);
  }
}
