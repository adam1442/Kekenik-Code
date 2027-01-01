import { setListSink } from '@/features/smartcomplete/hook';
import { useSmartStatus } from '@/features/smartcomplete/statusStore';
import { useSettings } from '@/state/settings.store';
import { ContextBuilder } from './context';
import { ModelSource } from './ghostSource';
import { ProjectTypesSource } from './sources/projectTypes';
import { RoslynMembers } from './sources/members';
import { SimilarMethodSource, ViewModelSource } from './sources/related';
import { caretOf, SignatureSource } from './sources/signature';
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
  /** Removes the power-save subscription. */
  detach(): void;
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
  // Order of importance (priority): signature 0.95, used types 0.8, view-model 0.7, a similar method 0.6. The code around the caret
  // itself is the prompt and always comes first.
  contextSources.register(new SignatureSource());
  contextSources.register(new ProjectTypesSource());
  contextSources.register(new ViewModelSource());
  contextSources.register(new SimilarMethodSource());
  // Members Roslyn listed after `x.` (already fetched for the completion list) let the model source drop a member that does not exist.
  const members = new RoslynMembers();
  setListSink((l) => members.record(l));
  const modelSource = new ModelSource({
    router,
    roslynMembersAtCaret: (ctx) => members.at(ctx),
    settings: getLocalSettings,
    note: (modelNote) => { if (useSmartStatus.getState().modelNote !== modelNote) useSmartStatus.setState({ modelNote }); },
    isLoading: async () => (await local.health(new AbortController().signal)).state === 'starting',
    extra: async (ctx, signal, budgetTokens, windowStart) => (await context.build({ task: 'inlineCompletion', path: ctx.path, text: ctx.text, offset: ctx.offset, workspace: ctx.project, budgetTokens, caret: caretOf({ text: ctx.text, type: ctx.type, member: ctx.member }, windowStart) }, signal)).items,
    powerSave: () => useSettings.getState().values['system.powerSave'] === true,
    engineAllowed: () => useSmartStatus.getState().engineAllowed,
  });
  // Power Save Mode with the policy “stop”: the model process goes away at once (it starts again on the first request afterwards).
  let wasSaving = useSettings.getState().values['system.powerSave'] === true;
  const unsub = useSettings.subscribe((st) => {
    const now = st.values['system.powerSave'] === true;
    if (now === wasSaving) return;
    wasSaving = now;
    if (now && getLocalSettings().powerSave === 'stop') void backend.stop().catch(() => undefined);
  });
  current = { providers, contextSources, tools, router, context, local, backend, modelSource, detach: () => { unsub(); setListSink(null); members.clear(); } };
  setAiExtraSources([modelSource]);
  return current;
}

/** Off means off: ghost text loses the source, the model process is stopped, listeners are removed. */
export async function stopAi(): Promise<void> {
  const rt = current;
  current = null;
  setAiExtraSources([]);
  useSmartStatus.setState({ modelNote: null });
  if (rt) { rt.detach(); await rt.providers.disposeAll(); }
}
