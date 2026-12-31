/**
 * The one definition of "the local model runtime is wanted": Smart Completion on, ghost text on and the local provider on.
 * `register.ts` (lazy runtime on/off) and the panel actions (`switchModel`'s automatic start) both use it, so choosing a model
 * can never start a process the runtime contract says must not run. An explicit "Start" button is a separate user action.
 */
export const localAiWanted = (values: Record<string, unknown>): boolean => values['ai.enabled'] !== false && values['smart.enabled'] !== false && values['smart.ghostText'] !== false && values['ai.local.enabled'] === true;
