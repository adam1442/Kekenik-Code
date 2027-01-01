import { coerce } from '@/features/settings/coerce';
import type { SettingDefinition } from '@/features/settings/types';
import { useSettings } from '@/state/settings.store';

/** Editor ▸ Smart Completion. All values live under `smart.*`. */
export interface SmartSettings {
  enabled: boolean;
  ranking: boolean;
  styleLearning: boolean;
  ghostText: boolean;
  ghostDelayMs: number;
  behaviorLearning: boolean;
  patterns: boolean;
  projectIndex: boolean;
  indexMemoryMb: number;
  ghostDebug: boolean;
}

const PAGE = ['Editor', 'Smart Completion'];
let order = 0;
const mk = (key: string, type: SettingDefinition['type'], dflt: unknown, title: string, group: string, description?: string, extra: Partial<SettingDefinition> = {}): SettingDefinition => ({
  key: `smart.${key}`, type, default: dflt, title, description, category: PAGE, scope: 'app', group, order: order++, ...extra,
});
const on = (g: (k: string) => unknown): boolean => g('smart.enabled') === true;

export const SMART_DEFS: SettingDefinition[] = [
  mk('enabled', 'boolean', true, 'Enable Smart Completion', 'General', 'Master switch. When off nothing runs: no listeners, no index, no timers, no worker processes, and learned data is released from memory (files on disk are kept).'),
  mk('ranking', 'boolean', true, 'Rank suggestions by your habits', 'Features', 'Re-orders (never removes) Roslyn suggestions using what you accept most often in this kind of position, and how recently.', { visibleWhen: on }),
  mk('styleLearning', 'boolean', true, 'Learn my coding style', 'Features', 'Learns brace placement, spacing, naming and other habits from the code you write (counters only — no code is stored) so generated code looks like yours. .editorconfig rules always win.', { visibleWhen: on }),
  mk('ghostText', 'boolean', true, 'Inline (ghost text) suggestions', 'Features', 'Shows multi-line grey suggestions inside C# methods and class bodies. Tab accepts, Ctrl+Right accepts one word, Alt+] / Alt+[ cycle, Esc dismisses. Never shown in comments or strings.', { visibleWhen: on }),
  mk('ghostDelayMs', 'number', 180, 'Ghost text delay', 'Features', 'How long to wait after you stop typing before suggesting. Typing cancels pending suggestions.', { min: 0, max: 1500, step: 10, unit: 'ms', visibleWhen: (g) => on(g) && g('smart.ghostText') === true }),
  mk('patterns', 'boolean', true, 'Pattern-based suggestions', 'Features', 'Guard clauses, bodies of similar methods, repeated patterns (constructor assignments, mappings, switch over enums, Dispose), WPF/MVVM members and short token continuations — all from your own code, no model.', { visibleWhen: (g) => on(g) && g('smart.ghostText') === true }),
  mk('behaviorLearning', 'boolean', true, 'Learn from accepted / rejected suggestions', 'Features', 'Counts (never code) how often each kind of suggestion is accepted, partly accepted, rejected or edited right after accepting, and favours what you accept more often. Local only.', { visibleWhen: (g) => on(g) && g('smart.ghostText') === true }),
  mk('ghostDebug', 'boolean', false, 'Record why suggestions are not shown', 'Features', 'For troubleshooting: counts a short reason per suggestion source (never code, in memory only) and lists them on this page.', { visibleWhen: (g) => on(g) && g('smart.ghostText') === true }),
  mk('projectIndex', 'boolean', false, 'Index the project for suggestions', 'Features', 'Scans the C# and XAML files of the workspace in the background (after the project has loaded, paused while typing and in Power Save) so suggestions can learn from other files. It turns itself off if the app stopped during a scan. Off: only the file you are editing is analysed. Off by default on weak machines.', { visibleWhen: on }),
  mk('indexMemoryMb', 'number', 64, 'Project index memory limit (MB)', 'Features', 'Upper bound for the in-memory index. The index is rebuilt smaller / skipped when the limit would be exceeded.', { min: 16, max: 1024, step: 16, unit: 'MB', visibleWhen: (g) => on(g) && g('smart.projectIndex') === true }),
];

const DEF = new Map(SMART_DEFS.map((d) => [d.key, d]));
export function resolveSmart(values: Record<string, unknown>): SmartSettings {
  const get = <T,>(k: keyof SmartSettings): T => coerce(DEF.get(`smart.${k}`) as SettingDefinition, values[`smart.${k}`]) as T;
  return {
    enabled: get<boolean>('enabled'), ranking: get<boolean>('ranking'), styleLearning: get<boolean>('styleLearning'), ghostText: get<boolean>('ghostText'), ghostDelayMs: get<number>('ghostDelayMs'), behaviorLearning: get<boolean>('behaviorLearning'),
    patterns: get<boolean>('patterns'), projectIndex: get<boolean>('projectIndex'), indexMemoryMb: get<number>('indexMemoryMb'), ghostDebug: get<boolean>('ghostDebug'),
  };
}
export const getSmartSettings = (): SmartSettings => resolveSmart(useSettings.getState().values);

/** Calls `cb` (once per change) when any smart.* value or the power-save flag changes. */
export function onSmartChanged(cb: (next: SmartSettings) => void): () => void {
  const sig = (v: Record<string, unknown>): string => JSON.stringify([resolveSmart(v), v['system.powerSave']]);
  let prev = sig(useSettings.getState().values);
  return useSettings.subscribe((s) => {
    const now = sig(s.values);
    if (now === prev) return;
    prev = now;
    cb(resolveSmart(s.values));
  });
}
