import { platformReady } from '@/app/services';
import { registerSettings, registerSettingsPage } from '@/features/settings/registry';
import { useSettings } from '@/state/settings.store';
import { statusBarWidgets } from '@/shell/statusBarWidgets';
import { GENERAL_DEFS } from './general';
import { AiStatusWidget } from './usage/StatusWidget';
import { localAiWanted } from './providers/local/policy';
import { LOCAL_DEFS } from './providers/local/settings';
import { boundedWait } from './timeout';

/**
 * Smart Completion, layer 2 (local model). Always loaded: the setting definitions and ONE settings subscription.
 * The runtime (registry, router, provider, Tauri events, model process) is a lazy chunk that exists only while
 * `smart.enabled && smart.ghostText && ai.local.enabled` — otherwise nothing runs and the model process is stopped.
 */
registerSettings(LOCAL_DEFS);
registerSettings(GENERAL_DEFS);
// Renders nothing until the AI has been used.
statusBarWidgets.register({ id: 'ai-status', title: 'AI Model and Quota', align: 'right', priority: 10, component: AiStatusWidget });
registerSettingsPage({ path: ['AI', 'General'], title: 'General', keywords: ['ai', 'enable', 'temperature', 'tokens', 'history', 'delete', 'privacy'], load: () => import('./settings/GeneralPage') });
registerSettingsPage({ path: ['AI', 'Providers'], title: 'Providers', keywords: ['ai', 'api key', 'models', 'groq', 'openrouter', 'gemini', 'priority', 'limits', 'import', 'export'], load: () => import('./settings/ProvidersPage'), showForm: false });
registerSettingsPage({ path: ['AI', 'Usage'], title: 'Usage', keywords: ['ai', 'quota', 'tokens', 'requests', 'limit', '429', 'csv'], load: () => import('./settings/UsagePage'), showForm: false });
// The page (and everything behind it) is a lazy chunk; nothing runs until it is opened.
registerSettingsPage({ path: ['AI', 'Network'], title: 'Network', keywords: ['ai', 'proxy', 'socks5', 'v2ray', 'v2rayn', 'xray', 'vless', 'vmess', 'trojan', 'doctor', 'connection'], load: () => import('./network/NetworkPage') });

const wanted = localAiWanted;

let running = false;
let gen = 0;
// Changes are applied strictly one after another: a quick off → on must not start the new runtime while the old one is still
// stopping its model process (`ai_stop` would kill the process the new runtime has just asked for).
let chain: Promise<void> = Promise.resolve();
function sync(on: boolean): void {
  if (on === running) return;
  running = on;
  const my = ++gen;
  chain = chain.then(async () => {
    const rt = await import('./runtime');
    if (my !== gen) return; // superseded by a later change
    if (on) rt.startAi();
    else await boundedWait(rt.stopAi(), 15_000); // a native `ai_stop` that never returns must not block every later start
  }).catch(() => undefined);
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
