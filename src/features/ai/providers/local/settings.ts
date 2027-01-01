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
  /** Upper bound of the code sent per request (tokens); shrunk further when this PC is too slow for the time limit. */
  promptTokens: number;
  /** Share of `promptTokens` taken from after the caret (never more than an eighth of it). */
  suffixTokens: number;
  idleMinutes: number;
  maxTokens: number;
  maxLines: number;
  timeoutMs: number;
  relatedCode: boolean;
  /** Ask for suggestions in C# / XAML files. */
  langCs: boolean;
  langXaml: boolean;
  /** false = only the rest of the current line is ever suggested. */
  multiline: boolean;
  /** Extra wait (after ghost-text's own delay) before the model is asked, so fast typing never reaches it. */
  debounceMs: number;
  /** pause = no new requests (the process still unloads on idle); stop = also stop the process; allow = ignore power save. */
  powerSave: 'pause' | 'stop' | 'allow';
  /** file → id of the catalog family whose FIM tokens a custom model uses (absent = the GGUF has its own). */
  customFim: Record<string, string>;
}

export const LOCAL_DEFAULTS: LocalSettings = {
  enabled: false, model: '', threads: 0, context: 4096, promptTokens: 512, suffixTokens: 64, idleMinutes: 10, maxTokens: 24, maxLines: 6, timeoutMs: 10000, relatedCode: false,
  langCs: true, langXaml: false, multiline: false, debounceMs: 250, powerSave: 'pause', customFim: {},
};

const PAGE = ['Editor', 'Smart Completion'];
let order = 100;
const visible = (g: (k: string) => unknown): boolean => g('smart.enabled') === true && g('smart.ghostText') === true;
const mk = (key: string, type: SettingDefinition['type'], dflt: unknown, title: string, description: string, extra: Partial<SettingDefinition> = {}): SettingDefinition => ({
  key: `ai.local.${key}`, type, default: dflt, title, description, category: PAGE, scope: 'app', group: 'Local model (offline)', order: order++, ...extra,
});

export const LOCAL_DEFS: SettingDefinition[] = [
  mk('enabled', 'boolean', false, 'Use a local AI model for inline completion', 'Adds model-written suggestions to ghost text when the pattern suggestions have nothing. The model runs on this PC only (no network), starts when needed and stops when idle or when this is switched off. Needs the engine and a model (see above).', { visibleWhen: visible }),
  mk('model', 'string', '', 'Model file', 'The model in data/models used for completion. Choose it with the “Use” buttons above.', { visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('threads', 'number', 0, 'CPU threads', '0 = automatic (at most 2, one core stays free for the editor). Fewer threads keep the PC responsive while typing.', { min: 0, max: 64, step: 1, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('context', 'number', 4096, 'Context size (tokens)', 'Context window of the model server (memory use). How much code is sent is set by “Code sent to the model”.', { min: 512, max: 32768, step: 512, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('promptTokens', 'number', 512, 'Code sent to the model (tokens)', 'Upper bound of the code around the caret. Smaller is faster; it is reduced automatically when this PC cannot read it in time.', { min: 192, max: 8192, step: 64, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('suffixTokens', 'number', 64, 'Code after the caret (tokens)', 'Part of the code sent to the model that comes from after the caret.', { min: 0, max: 2048, step: 16, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('idleMinutes', 'number', 10, 'Stop the model after being idle', '0 = keep it running. The model unloads and its memory is freed after this many minutes without a request.', { min: 0, max: 240, step: 1, unit: 'min', visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('maxTokens', 'number', 24, 'Maximum suggestion length', 'Upper bound of generated tokens per suggestion (about 3 characters each). Short suggestions are much faster.', { min: 8, max: 256, step: 8, unit: 'tokens', visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('maxLines', 'number', 6, 'Maximum suggestion lines', 'Longer model output is cut after this many lines.', { min: 1, max: 30, step: 1, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('relatedCode', 'boolean', false, 'Send related declarations', 'Adds short outlines (declarations only, no bodies) of project types mentioned near the caret, so the model can call them correctly. They stay on this PC. Uses a part of the context size; switch off for the fastest answers on a weak PC.', { visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('langCs', 'boolean', true, 'Suggest in C# files', 'Model suggestions in .cs files.', { visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  // Not offered: the editor registers the inline provider for C# only, so this switch could not do anything (see XAML_INLINE_SUPPORTED).
  mk('langXaml', 'boolean', false, 'Suggest in XAML files', 'Not available in this version: model suggestions are made in C# files only.', { visibleWhen: () => false }),
  mk('multiline', 'boolean', false, 'Allow multi-line suggestions', 'Off = the model only completes the current line (faster, less intrusive).', { visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('debounceMs', 'number', 250, 'Wait before asking the model', 'Extra pause after you stop typing before the model is asked. Longer = fewer wasted requests on a slow PC.', { min: 0, max: 3000, step: 50, unit: 'ms', visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('powerSave', 'enum', 'pause', 'In Power Save Mode', 'Pause: no new model requests (the model still unloads after the idle time). Stop: also stop the model process at once. Keep working: ignore Power Save Mode.', { enum: ['pause', 'stop', 'allow'], enumLabels: { pause: 'Pause suggestions', stop: 'Pause and stop the model', allow: 'Keep working' }, visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
  mk('customFim', 'string', '{}', 'Prompt format of custom models', 'Internal: which FIM token set each custom model uses (chosen in the model table).', { visibleWhen: () => false }),
  mk('measured', 'string', '{}', 'Measured speed', 'Internal: the last connection test per model on this PC.', { visibleWhen: () => false }),
  mk('timeoutMs', 'number', 10000, 'Give up after', 'A model that has not answered in this time is skipped for that keystroke (it keeps loading in the background).', { min: 500, max: 30000, step: 500, unit: 'ms', visibleWhen: (g) => visible(g) && g('ai.local.enabled') === true }),
];

/** `{ "file.gguf": "qwen2.5-coder-0.5b-q8_0" }` — tolerant: anything else is an empty map. */
export function parseMap(v: unknown): Record<string, string> {
  if (typeof v !== 'string') return {};
  try {
    const o: unknown = JSON.parse(v);
    if (!o || typeof o !== 'object' || Array.isArray(o)) return {};
    return Object.fromEntries(Object.entries(o as Record<string, unknown>).filter(([, x]) => typeof x === 'string')) as Record<string, string>;
  } catch { return {}; }
}

/** Model suggestions inside .xaml files need their own provider, parser and post-processing; until that exists the setting is hidden and always resolves to off. */
export const XAML_INLINE_SUPPORTED = false;

const DEF = new Map(LOCAL_DEFS.map((d) => [d.key, d]));
export function resolveLocal(values: Record<string, unknown>): LocalSettings {
  const get = <T,>(k: keyof LocalSettings): T => coerce(DEF.get(`ai.local.${k}`) as SettingDefinition, values[`ai.local.${k}`]) as T;
  return {
    enabled: get<boolean>('enabled'), model: String(get<string>('model') ?? '').trim(), threads: get<number>('threads'), context: get<number>('context'), promptTokens: get<number>('promptTokens'), suffixTokens: get<number>('suffixTokens'),
    idleMinutes: get<number>('idleMinutes'), maxTokens: get<number>('maxTokens'), maxLines: get<number>('maxLines'), timeoutMs: get<number>('timeoutMs'), relatedCode: get<boolean>('relatedCode'),
    langCs: get<boolean>('langCs'), langXaml: XAML_INLINE_SUPPORTED && get<boolean>('langXaml'), multiline: get<boolean>('multiline'), debounceMs: get<number>('debounceMs'),
    powerSave: ((v) => (v === 'stop' || v === 'allow' ? v : 'pause'))(get<string>('powerSave')), customFim: parseMap(values['ai.local.customFim']),
  };
}
export const getLocalSettings = (): LocalSettings => resolveLocal(useSettings.getState().values);
