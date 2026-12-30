/**
 * Monaco's inline-completions contribution is NOT part of the slim core (docs/DECISIONS.md D15), so without this import
 * `registerInlineCompletionsProvider` would accept our provider and never call it. Contributions are instantiated per editor
 * when the editor is created, hence `editor/monaco/loader.ts` imports this module right after the core — but only while
 * `smart.enabled` and `smart.ghostText` are on — and `GhostRuntime.start()` imports it again (idempotent) for the case where
 * the feature is switched on later (editors that already exist then need to be reopened; the runtime tells the user).
 * Relative node_modules path: same reason as in `monaco/core.ts` (package `exports`).
 */
import '../../../../node_modules/monaco-editor/esm/vs/editor/contrib/inlineCompletions/browser/inlineCompletions.contribution.js';

export const loaded = true;
