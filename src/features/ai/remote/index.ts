/**
 * Entry point of the chat providers. Import it lazily (`await import('@/features/ai/remote')`) when the chat is first used:
 * nothing here starts a process, timer or listener by itself.
 */
import { AutoRouter, type ProviderStatus, type RouterOptions } from './router';
import { RemoteChatProvider } from './provider';
import { TauriRemoteBackend } from './tauriBackend';
import type { ProviderDef, RemoteBackend, UsageRecord, UserConfig } from './types';

export * from './types';
export { AutoRouter, RouterError, continuationMessages, type ProviderStatus } from './router';
export { RemoteChatProvider } from './provider';
export { networkChanged, planRoute } from './route';
export { TauriRemoteBackend } from './tauriBackend';

export function createRemoteAi(backend: RemoteBackend = new TauriRemoteBackend(), options?: RouterOptions) {
  const router = new AutoRouter(backend, options);
  const provider = new RemoteChatProvider(router);
  return {
    router,
    provider,
    config: () => router.getConfig(),
    /** Adds or changes one provider entry of data/ai/providers.json (enable, custom server, limits ...). */
    async setProvider(patch: ProviderDef): Promise<void> {
      await router.invalidate();
      const { user } = await router.getConfig();
      const providers = [...(user.providers ?? [])];
      const i = providers.findIndex((p) => p.id === patch.id);
      if (i < 0) providers.push(patch);
      else providers[i] = { ...providers[i], ...patch };
      await backend.saveConfig({ ...user, providers });
      await router.invalidate(patch.id);
    },
    /** Removes the user's entry: a custom provider disappears (with its key), a built-in one returns to its defaults. */
    async removeProvider(id: string): Promise<void> {
      await router.invalidate();
      const { user } = await router.getConfig();
      await backend.deleteSecret(id);
      await backend.saveConfig({ ...user, providers: (user.providers ?? []).filter((p) => p.id !== id) });
      await router.invalidate(id);
    },
    async setKey(id: string, key: string): Promise<void> {
      await backend.setSecret(id, key);
      await router.invalidate(id);
    },
    async deleteKey(id: string): Promise<void> {
      await backend.deleteSecret(id);
      await router.invalidate(id);
    },
    check: (id: string, signal: AbortSignal): Promise<ProviderStatus> => router.check(id, signal),
    usage: (sinceMs: number): Promise<UsageRecord[]> => backend.readUsage(sinceMs),
    clearUsage: () => backend.clearUsage(),
    /** Replaces the user's file (provider order, import). */
    async saveUser(change: (user: UserConfig) => UserConfig): Promise<void> {
      await router.invalidate();
      const { user } = await router.getConfig();
      await backend.saveConfig(change(user));
      await router.invalidate();
      await router.forgetSticky();
    },
    dispose: () => provider.dispose(),
  };
}

export type RemoteAi = ReturnType<typeof createRemoteAi>;
