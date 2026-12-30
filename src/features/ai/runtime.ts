import { useSmartStatus } from '@/features/smartcomplete/statusStore';
import { useSettings } from '@/state/settings.store';
import { ContextBuilder } from './context';
import { ModelSource } from './ghostSource';
import { ProjectTypesSource } from './sources/projectTypes';
import { setAiExtraSources } from './hook';
import type { LocalBackend } from './providers/local/backend';
import { LocalProvider } from './providers/local/provider';
import { getLocalSettings } from './providers/local/settings';
import { TauriLocalBackend } from './providers/local/tauriBackend';
import { ContextSourceRegistry, ProviderRegistry, ToolRegistry } from './registry';
import { TaskRouter } from './router';

/** Everything the AI layer owns while it is on. Created lazily by `startAi`, released completely by `stopAi`. */
export interface AiRuntime {
  providers: ProviderRegistry;
  contextSources: ContextSourceRegistry;
  tools: ToolRegistry;
  router: TaskRouter;
  context: ContextBuilder;
  local: LocalProvider;
  backend: LocalBackend;
  modelSource: ModelSource;
}

let current: AiRuntime | null = null;
export const getAi = (): AiRuntime | null => current;

/** Wires the local provider into the registry/router and into ghost text. Today only `inlineCompletion` is served. */
export function startAi(backend: LocalBackend = new TauriLocalBackend()): AiRuntime {
  if (current) return current;
  const providers = new ProviderRegistry();
  const contextSources = new ContextSourceRegistry();
  const tools = new ToolRegistry();
  const router = new TaskRouter(providers);
  const local = new LocalProvider(backend, getLocalSettings);
  providers.register(local);
  const context = new ContextBuilder(contextSources);
  contextSources.register(new ProjectTypesSource());
  const modelSource = new ModelSource({
    router,
    settings: getLocalSettings,
    extra: async (ctx, signal, budgetTokens) => (await context.build({ task: 'inlineCompletion', path: ctx.path, text: ctx.text, offset: ctx.offset, workspace: ctx.project, budgetTokens }, signal)).items,
    powerSave: () => useSettings.getState().values['system.powerSave'] === true,
    engineAllowed: () => useSmartStatus.getState().engineAllowed,
  });
  current = { providers, contextSources, tools, router, context, local, backend, modelSource };
  setAiExtraSources([modelSource]);
  return current;
}

/** Off means off: ghost text loses the source, the model process is stopped, listeners are removed. */
export async function stopAi(): Promise<void> {
  const rt = current;
  current = null;
  setAiExtraSources([]);
  if (rt) await rt.providers.disposeAll();
}
