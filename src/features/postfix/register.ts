import { startOnFirstLanguage } from '@/features/editor/service/startOnFirstLanguage';
import { registerSettings, registerSettingsPage } from '@/features/settings/registry';
import { POSTFIX_DEFINITIONS } from './settings';

/**
 * Registers this feature. Called by the built-in plugin `kekenik.postfix` (src/plugins/builtin) inside a registration scope,
 * so everything registered here is undone when the plugin is disabled.
 */
export function register(): void {
  /**
   * Postfix templates (`expr.if`). Nothing is loaded until the first C# model opens; then Monaco's provider is registered once.
   */
  registerSettings(POSTFIX_DEFINITIONS);
  registerSettingsPage({ path: ['Editor', 'Postfix Templates'], title: 'Postfix Templates', keywords: ['postfix', 'surround', 'snippet', 'foreach', 'var', 'if', 'template', 'expr'], load: () => import('./PostfixSettings'), showForm: true });

  // Monaco's provider is registered lazily, when the first C# document opens.
  startOnFirstLanguage('csharp', async () => {
    const [loader, provider] = await Promise.all([import('@/features/editor/monaco/loader'), import('./provider')]);
    return provider.registerPostfixProvider(await loader.loadMonaco());
  }, 'postfix');
}
