import type { SuggestionSource } from '@/features/smartcomplete/ghost/types';

/**
 * Zero-cost connection point between ghost text (layer 1) and the AI layer: `smartcomplete/bridge.ts` reads `aiExtraSources()`
 * for every request; `ai/runtime.ts` fills it while a model is in use. Empty (and nothing else loaded) when the feature is off.
 */
let sources: SuggestionSource[] = [];
export const aiExtraSources = (): SuggestionSource[] => sources;
export const setAiExtraSources = (s: SuggestionSource[]): void => { sources = s; };
