import type * as Monaco from 'monaco-editor';
import defaultSnippets from './snippets.json';
import { inLineCommentOrString, isMemberAccessPrefix } from '../intelligence/memberAccess';
import { lex } from '@/features/postfix/csLex';

/**
 * Live templates (Rider terminology). Stored as plain JSON so the Settings dialog (agent 8) can edit them:
 * the defaults ship in `snippets.json`; user overrides/additions are kept in the KeyValueStore under
 * `editor.liveTemplates` and merged by `prefix` (a user entry with the same prefix wins).
 */
export interface LiveTemplate {
  prefix: string;
  name: string;
  description: string;
  /** Lines of Monaco snippet syntax (`${1:name}`, `$0`, `${TM_FILENAME_BASE}`). */
  body: string[];
}

export const LIVE_TEMPLATES_STORE_KEY = 'editor.liveTemplates';

let user: LiveTemplate[] = [];

export function getDefaultLiveTemplates(): LiveTemplate[] {
  return defaultSnippets as LiveTemplate[];
}

/** Merged defaults + user list, rebuilt only when the user list changes (the provider runs on every keystroke). */
let merged: LiveTemplate[] | null = null;

export function setUserLiveTemplates(list: LiveTemplate[]): void {
  user = list.filter((t) => t && typeof t.prefix === 'string' && Array.isArray(t.body));
  merged = null;
}

export function getLiveTemplates(): LiveTemplate[] {
  if (merged) return merged;
  const map = new Map(getDefaultLiveTemplates().map((t) => [t.prefix, t]));
  for (const t of user) map.set(t.prefix, t);
  return (merged = Array.from(map.values()));
}

/** Registers the snippet completion provider for the given languages. Returns a disposer. */
export function registerSnippetProvider(monaco: typeof Monaco, languageIds: string[]): Monaco.IDisposable {
  const disposables = languageIds.map((id) =>
    monaco.languages.registerCompletionItemProvider(id, {
      provideCompletionItems(model, position) {
        const word = model.getWordUntilPosition(position);
        // Live templates are statement/member level constructs: never offer them after `.` (`Console.` must list Console's members only),
        // inside comments or inside string literals.
        const before = model.getLineContent(position.lineNumber).slice(0, word.startColumn - 1);
        if (isMemberAccessPrefix(before)) return { suggestions: [] };
        if (inLineCommentOrString(before)) return { suggestions: [] };
        if (id === 'csharp' && model.getValueLength() < 300_000) {
          // Multi-line block comments / verbatim and raw strings.
          const head = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: position.lineNumber, endColumn: word.startColumn });
          if (lex(head, head.length, false).state !== 'code') return { suggestions: [] };
        }
        const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
        return {
          suggestions: getLiveTemplates().map((t) => ({
            label: { label: t.prefix, description: t.name },
            kind: monaco.languages.CompletionItemKind.Snippet,
            insertText: t.body.join('\n'),
            insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
            documentation: t.description,
            detail: t.name,
            sortText: `~${t.prefix}`,
            range,
          })),
        };
      },
    }),
  );
  return { dispose: () => disposables.forEach((d) => d.dispose()) };
}
