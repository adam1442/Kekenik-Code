import { platformReady } from '@/app/services';
import { registerSettings } from '@/features/settings/registry';
import { useSettings } from '@/state/settings.store';
import { LOCAL_DEFS } from './providers/local/settings';

/**
 * Smart Completion, layer 2 (local model). Always loaded: the setting definitions and ONE settings subscription.
 * The runtime (registry, router, provider, Tauri events, model process) is a lazy chunk that exists only while
 * `smart.enabled && smart.ghostText && ai.local.enabled` — otherwise nothing runs and the model process is stopped.
 */
registerSettings(LOCAL_DEFS);

const wanted = (v: Record<string, unknown>): boolean => v['smart.enabled'] !== false && v['smart.ghostText'] !== false && v['ai.local.enabled'] === true;

let running = false;
let gen = 0;
function sync(on: boolean): void {
  if (on === running) return;
  running = on;
  const my = ++gen;
  void import('./runtime').then((rt) => {
    if (my !== gen) return; // superseded by a later change
    if (on) rt.startAi();
    else void rt.stopAi();
  });
}

void platformReady.then(() => {
  setTimeout(() => {
    sync(wanted(useSettings.getState().values));
    let prev = wanted(useSettings.getState().values);
    useSettings.subscribe((s) => {
      const now = wanted(s.values);
      if (now === prev) return;
      prev = now;
      sync(now);
    });
  }, 3000);
});
