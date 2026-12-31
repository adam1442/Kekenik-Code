/**
 * Public surface of Smart Completion layer 1 for the other layers (ghost text, patterns, model).
 * Pure helpers are safe to import statically; everything that needs the running engine lives in `./bridge` — import that
 * with `await import('@/features/smartcomplete/bridge')` so it stays out of the main chunk.
 */
export { applyStyle, type StyleContext } from './style/apply';
export { analyzeCs, analyzeXaml, isGeneratedPath } from './style/analyze';
export { resolveStyle, fromEditorConfig, profileFromText, suggestControlName, DEFAULT_STYLE, type ResolvedStyle, type StyleSources, type StyleSource } from './style/resolve';
export { DIMS, DIM_KEYS, type DimKey, type StyleValues, type StyleProfile } from './style/model';
export { getSmartSettings, onSmartChanged, type SmartSettings } from './settings';
export { useSmartStatus } from './statusStore';
export { protectInsertedLines } from './hook';
