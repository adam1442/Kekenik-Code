import { coerce } from '@/features/settings/coerce';
import type { SettingDefinition } from '@/features/settings/types';
import { useSettings } from '@/state/settings.store';

/** Editor ▸ Smart Completion ▸ Local model. Keys live under `ai.local.*`. */
export interface LocalSettings {
  enabled: boolean;
  /** `name.gguf` or `imported/name.gguf` inside data/models. */
  model: string;
  threads: number;
  context: number;
  idleMinutes: number;
  maxTokens: number;
  maxLines: number;
  timeoutMs: number;
  relatedCode: boolean;
}

const PAGE = ['Editor', 'Smart Completion'];
let order = 100;
const visible = (g: (k: string) => unknown): boolean => g('smart.enabled') === true && g('smart.ghostText') === true;
const mk = (key: string, type: SettingDefinition['type'], dflt: unknown, title: string, description: string, extra: Partial<SettingDefinition> = {}): SettingDefinition => ({
  key: `ai.local.${key}`, type, default: dflt, title, description, category: PAGE, scope: 'app', group: 'Local model (offline)', order: order++, ...extra,
});

export const LOCAL_DEFS: SettingDefinition[] = [
  mk('enabled', 'boolean', false, 'Use a local AI model for inline completion', 'Adds model-written suggestions to ghost text when the pattern suggestions have nothing. The model runs on this PC only (no network), starts when needed and stops when idle or when this is switched off. Needs the engine and a model (see above).', { visibleWhen: visible }),
  mk('model', 'string', '', 'Model file', 'The model in data/models used for completion. Choose it with the “Use” buttons above.', { visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('threads', 'number', 0, 'CPU threads', '0 = automatic (half of the logical cores). Fewer threads keep the PC responsive while typing.', { min: 0, max: 64, step: 1, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('context', 'number', 4096, 'Context size (tokens)', 'How much code around the caret the model sees. Larger values need more memory and are slower.', { min: 512, max: 32768, step: 512, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('idleMinutes', 'number', 10, 'Stop the model after being idle', '0 = keep it running. The model unloads and its memory is freed after this many minutes without a request.', { min: 0, max: 240, step: 1, unit: 'min', visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('maxTokens', 'number', 48, 'Maximum suggestion length', 'Upper bound of generated tokens per suggestion (about 3 characters each). Short suggestions are much faster.', { min: 8, max: 256, step: 8, unit: 'tokens', visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('maxLines', 'number', 6, 'Maximum suggestion lines', 'Longer model output is cut after this many lines.', { min: 1, max: 30, step: 1, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('relatedCode', 'boolean', true, 'Send related declarations', 'Adds short outlines (declarations only, no bodies) of project types mentioned near the caret, so the model can call them correctly. They stay on this PC. Uses a part of the context size; switch off for the fastest answers on a weak PC.', { visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('timeoutMs', 'number', 6000, 'Give up after', 'A model that has not answered in this time is skipped for that keystroke (it keeps loading in the background).', { min: 500, max: 30000, step: 500, unit: 'ms', visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
];

const DEF = new Map(LOCAL_DEFS.map((d) => [d.key, d]));
export function resolveLocal(values: Record<string, unknown>): LocalSettings {
  const get = <T,>(k: keyof LocalSettings): T => coerce(DEF.get(`ai.local.${k}`) as SettingDefinition, values[`ai.local.${k}`]) as T;
  return {
    enabled: get<boolean>('enabled'), model: String(get<string>('model') ?? '').trim(), threads: get<number>('threads'), context: get<number>('context'),
    idleMinutes: get<number>('idleMinutes'), maxTokens: get<number>('maxTokens'), maxLines: get<number>('maxLines'), timeoutMs: get<number>('timeoutMs'), relatedCode: get<boolean>('relatedCode'),
  };
}
export const getLocalSettings = (): LocalSettings => resolveLocal(useSettings.getState().values);
