/** What the status bar shows. Filled by the chat services after each request; nothing here runs by itself. */
import { create } from 'zustand';

export interface AiStatus {
  model: string;
  /** e.g. `42 left (requests / day, local count)` or `quota unknown`. */
  quota: string;
  near: boolean;
  route: 'Direct' | 'Proxy' | 'Local';
  at: number;
}

export const useAiStatus = create<{ status: AiStatus | null }>(() => ({ status: null }));
