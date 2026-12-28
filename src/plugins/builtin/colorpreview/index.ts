import type { PluginContext } from '@/plugins/api/types';

export async function activate(ctx: PluginContext): Promise<void> {
  const { activateInApp } = await import('./monaco');
  activateInApp(ctx);
}
