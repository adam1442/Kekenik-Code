import { platformReady } from '@/app/services';
import { registerAction } from '@/actions/registry';
import { useSettingsDialog } from '@/features/settings/dialogStore';
import { registerSettings, registerSettingsPage } from '@/features/settings/registry';
import { useSettings } from '@/state/settings.store';
import { localAiWanted } from './providers/local/policy';
import { LOCAL_DEFS } from './providers/local/settings';
import { boundedWait } from './timeout';

/**
 * Smart Completion, layer 2 (local model). Always loaded: the setting definitions and ONE settings subscription.
 * The runtime (registry, router, provider, Tauri events, model process) is a lazy chunk that exists only while
 * `smart.enabled && smart.ghostText && ai.local.enabled` — otherwise nothing runs and the model process is stopped.
 */
registerSettings(LOCAL_DEFS);

/** AI ▸ Network: the page is a lazy chunk; registering it costs nothing at start-up (no process, timer or listener). */
registerSettingsPage({
  path: ['AI', 'Network'],
  title: 'Network',
  keywords: ['ai', 'proxy', 'socks5', 'http', 'v2ray', 'v2rayn', 'xray', 'vless', 'vmess', 'trojan', 'shadowsocks', 'subscription', 'doctor', 'connection', '403', 'vpn', 'reality'],
  load: () => import('./network/AiNetworkPage'),
});
registerAction({
  id: 'ai.network.open', title: 'AI Network Settings…', category: 'Tools', aliases: ['proxy', 'v2ray', 'xray', 'connection doctor', 'ai proxy'],
  run: () => useSettingsDialog.getState().show(['AI', 'Network']),
});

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
