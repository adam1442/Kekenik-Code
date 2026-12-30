import { registerAction } from '@/actions/registry';
import { platformReady } from '@/app/services';
import { setSetting } from '@/features/settings/api';
import { registerSettings, registerSettingsPage } from '@/features/settings/registry';
import { useSettingsDialog } from '@/features/settings/dialogStore';
import { statusBarWidgets } from '@/shell/statusBarWidgets';
import { getSmartSettings, onSmartChanged, SMART_DEFS } from './settings';
import { SmartStatusWidget } from './StatusWidget';
import '@/features/ai/register'; // layer 2 (local model): settings + one lazy subscription

/**
 * Smart Completion, layer 1 (Agent 1): settings page, toggle command, status indicator.
 * Everything heavy (`bridge.ts` → engine, storage, analyzers, ranking) is loaded with a dynamic import and only while
 * `smart.enabled` is on. The only thing that is always alive is one settings subscription.
 */
registerSettings(SMART_DEFS);
registerSettingsPage({ path: ['Editor', 'Smart Completion'], title: 'Smart Completion', keywords: ['ai', 'completion', 'ranking', 'style', 'learn', 'ghost text', 'habits', 'braces', 'naming', 'roslyn'], load: () => import('./SmartCompletionPage') });
statusBarWidgets.register({ id: 'smartcomplete', title: 'Smart Completion', align: 'right', priority: 8, component: SmartStatusWidget });

registerAction({
  id: 'smart.toggle', title: 'Toggle Smart Completion', category: 'Editor', aliases: ['smart completion', 'learn style', 'completion ranking'],
  checked: () => getSmartSettings().enabled,
  run: () => void setSetting('smart.enabled', !getSmartSettings().enabled),
});
registerAction({
  id: 'smart.openSettings', title: 'Smart Completion Settings…', category: 'Editor', aliases: ['view learned style', 'reset learned style'],
  run: () => useSettingsDialog.getState().show(['Editor', 'Smart Completion']),
});
registerAction({
  id: 'smart.resetBehavior', title: 'Reset Learned Ghost Text Behavior', category: 'Editor', aliases: ['forget accepted suggestions', 'reset ghost text statistics'],
  run: () => void import('./bridge').then((b) => b.resetGhostBehavior()),
});

let running = false;
const sync = (on: boolean): void => {
  if (on === running) return;
  running = on;
  void (on ? import('./bridge').then((b) => (running ? b.enableSmart() : undefined)) : import('./bridge').then((b) => b.disableSmart()));
};

// Start after the shell is up (never on the critical path); follow the master switch afterwards.
void platformReady.then(() => {
  setTimeout(() => {
    sync(getSmartSettings().enabled);
    onSmartChanged((s) => sync(s.enabled));
  }, 2500);
});
