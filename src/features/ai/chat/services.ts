/**
 * The real dependencies of the panel, created on first use. Nothing here starts a process, timer or listener:
 * `createRemoteAi` only listens while a request runs. Tests replace them with `setChatServices` before mounting.
 */
import { platform, platformReady } from '@/app/services';
import { useSettings } from '@/state/settings.store';
import { createRemoteAi, type RemoteAi } from '../remote';
import { aiEnabled, autoContext, chatDefaults, defaultMode, dotnetKnowledge, historyMode } from '../general';
import { publishStatus } from '../usage/publish';
import { tauriIpc } from '../providers/local/tauriBackend';
import { networkChanged } from '../remote/route';
import { useAiStatus } from '../usage/status';
import { appAgent } from '../agent/appHost';
import { planApply } from '../agent/applyBlock';
import type { AgentDeps } from '../agent/deps';
import { registerApplyHandler } from './apply';
import { appHost } from '../refs/host';
import { collect, type RefHost } from '../refs/resolve';
import { composePlan } from './compose';
import { MemoryChatStorage, TauriChatStorage, withRetention } from './storage';
import { createChatStore } from './store';
import type { ChatStorage } from './types';

const CONSENT_KEY = 'ai.chat.consent';
export const PROMPT_KEY = 'ai.chat.systemPrompt';

export interface ChatServices {
  ai(): RemoteAi;
  /** Drops the providers: running requests are aborted; `close` = nothing is written any more. */
  release?(close: boolean): Promise<void>;
  /** Deletes every file of AI data (keys, chats, usage, provider and network settings). */
  deleteData?(): Promise<void>;
  storage: ChatStorage;
  /** Providers the user agreed to send code to. */
  consent(): Promise<string[]>;
  setConsent(providers: string[]): Promise<void>;
  openExternal(url: string): Promise<void>;
  /** The editor; absent = nothing is collected. */
  host?: RefHost;
  /** Edit / Agent modes; absent = Ask only. */
  agent?: AgentDeps;
  /** `{version, text}` of an edited system prompt; `null` restores the default. */
  savedPrompt?(): Promise<unknown>;
  savePrompt?(value: { version: number; text: string } | null): Promise<void>;
}

/** Providers that are switched on and get data off this PC, but were not accepted yet. */
export async function missingConsent(s: ChatServices): Promise<string[]> {
  const [cfg, accepted] = await Promise.all([s.ai().config(), s.consent()]);
  return cfg.catalog.providers.filter((p) => p.enabled && p.id !== 'local' && !accepted.includes(p.id)).map((p) => p.id);
}

function realServices(): ChatServices {
  let ai: RemoteAi | null = null;
  // Listens to the master switch only while the providers exist.
  let unwatch: (() => void) | null = null;
  const values = (): Record<string, unknown> => useSettings.getState().values;
  const release = async (close: boolean): Promise<void> => {
    const old = ai;
    ai = null;
    unwatch?.();
    unwatch = null;
    useAiStatus.setState({ status: null });
    if (!old) return;
    if (close) await old.router.close();
    await old.dispose();
  };
  const native = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  return {
    ai() {
      if (ai) return ai;
      const created: RemoteAi = createRemoteAi(undefined, {
        enabled: () => aiEnabled(values()),
        defaults: () => chatDefaults(values()),
        onRequest: (info) => publishStatus(created.router, info),
      });
      ai = created;
      unwatch = useSettings.subscribe((s) => {
        if (aiEnabled(s.values)) return;
        chatStore().getState().stop();
        void release(false);
        // Off means no process: the chat's local model and the built-in proxy stop now, not after their idle time.
        if (native) for (const command of ['ai_stop', 'ai_xray_stop']) void tauriIpc().invoke(command).catch(() => undefined);
      });
      return created;
    },
    release,
    async deleteData() {
      if (native) await tauriIpc().invoke('ai_data_delete');
    },
    storage: withRetention(native ? new TauriChatStorage() : new MemoryChatStorage(), () => historyMode(values())),
    async consent() {
      await platformReady;
      const saved = await platform().store.get<{ providers?: unknown }>(CONSENT_KEY);
      return Array.isArray(saved?.providers) ? saved.providers.filter((x): x is string => typeof x === 'string') : [];
    },
    async setConsent(providers) {
      await platformReady;
      await platform().store.set(CONSENT_KEY, { version: 1, providers });
    },
    openExternal: (url) => platform().system.openExternal(url),
    host: appHost,
    agent: appAgent,
    async savedPrompt() {
      await platformReady;
      return platform().store.get(PROMPT_KEY);
    },
    async savePrompt(value) {
      await platformReady;
      await (value ? platform().store.set(PROMPT_KEY, value) : platform().store.delete(PROMPT_KEY));
    },
  };
}

let services: ChatServices | null = null;
let store: ReturnType<typeof createChatStore> | null = null;

export function chatServices(): ChatServices {
  return (services ??= realServices());
}

export function chatStore(): ReturnType<typeof createChatStore> {
  return (store ??= createChatStore({
    ai: async () => chatServices().ai().provider,
    get storage() {
      return chatServices().storage;
    },
    allowed: async () => (await missingConsent(chatServices())).length === 0,
    collect: async (text, picked, includeActive) => {
      const host = chatServices().host;
      return host ? collect(host, text, { picked, includeActive }) : { attachments: [], notes: [] };
    },
    get agent() {
      return chatServices().agent;
    },
    defaultMode: () => defaultMode(useSettings.getState().values),
    autoContext: () => autoContext(useSettings.getState().values),
    plan: (history, model) => {
      const s = chatServices();
      return composePlan({ host: s.host, knowledge: () => dotnetKnowledge(useSettings.getState().values), savedPrompt: async () => s.savedPrompt?.(), chain: async () => s.ai().router.chain(new AbortController().signal) }, history, model);
    },
  }));
}

/** Stops everything first, so that nothing is written again after the files are gone. */
export async function deleteAllAiData(): Promise<void> {
  const s = chatServices();
  await chatStore().getState().reset();
  s.storage.forget?.();
  await s.release?.(true);
  await s.deleteData?.();
  await s.setConsent([]);
  await s.savePrompt?.(null);
  networkChanged();
}

export function setChatServices(next: ChatServices | null): void {
  chatStore().getState().stop();
  services = next;
  store = null;
}

// "Apply" on a code block: a reviewable change, never a direct write.
registerApplyHandler(async (request) => {
  const agent = chatServices().agent;
  if (!agent) throw new Error('Editing is not available here.');
  const plan = await planApply(agent, request);
  const chat = chatStore().getState();
  if (chat.doc.id !== request.chatId) return;
  if (plan.kind === 'changes') return chat.propose('Review the change below before it is applied.', plan.changes);
  for (const a of plan.attachments) chat.attach(a);
  chat.setMode('edit');
  if (!(await chatStore().getState().send(plan.prompt))) throw new Error('Wait for the running answer, then press Apply again.');
});
