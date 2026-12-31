/** "Ask AI about this" from anywhere in the IDE. Tiny and safe to import statically: the chat is loaded on the first use. */
import { useLayout } from '@/state/layout.store';
import { notify } from '@/state/notifications.store';
import { requestFocus } from './register';

export type AskMode = 'add' | 'fix' | 'explain';

export interface AskRequest {
  mode: AskMode;
  /** What is wrong (message, stack trace, binding details). Absent for plain code. */
  details?: string;
  /** Short name of the details chip. */
  label?: string;
  /** Absolute or workspace-relative. */
  path?: string;
  line?: number;
  endLine?: number;
  /** The selected text, when the request comes from a selection. */
  code?: string;
}

export function askAi(request: AskRequest): void {
  requestFocus();
  useLayout.getState().showToolWindow('ai-chat');
  void import('./askRun')
    .then((m) => m.runAsk(request))
    .catch((e: unknown) => notify({ kind: 'error', title: 'AI Chat', message: e instanceof Error ? e.message : String(e) }));
}
