/**
 * The "Apply" contract (implemented by the edit feature). The chat only shows the button; whoever registers a handler
 * turns the code block into a previewed, undoable edit (`AiWorkspaceEdit`). The chat never changes files for it.
 */
import { create } from 'zustand';
import { toDisposable } from '@/core/disposable';
import type { Disposable } from '@/platform/types';

export interface ApplyRequest {
  code: string;
  /** Fence language (`csharp`, `xaml` ...), may be empty. */
  language: string;
  /** Second word of the fence line, when the model gave one (```` ```csharp src/Foo.cs ````). Unverified model output. */
  pathHint?: string;
  chatId: string;
  messageId: string;
}

export type ApplyHandler = (request: ApplyRequest) => Promise<void>;

export const useChatApply = create<{ handler: ApplyHandler | null }>(() => ({ handler: null }));

export function registerApplyHandler(handler: ApplyHandler): Disposable {
  useChatApply.setState({ handler });
  return toDisposable(() => {
    if (useChatApply.getState().handler === handler) useChatApply.setState({ handler: null });
  });
}
