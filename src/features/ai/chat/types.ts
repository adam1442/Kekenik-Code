/** Data of the chat panel. `ChatDoc` is what `data/ai/chats/<workspace>/<id>.json` contains. */

export interface ChatAttachment {
  id: string;
  kind: 'file' | 'selection' | 'folder' | 'symbol' | 'errors' | 'solution' | 'git-diff' | 'terminal' | 'error';
  /** Shown on the chip and told to the model, e.g. `src/App.cs:10-20`. */
  label: string;
  language?: string;
  text: string;
  /** Added by the panel (active file, related files), not picked by the user. */
  auto?: boolean;
  /** Secret values already replaced in `text`. */
  redactions?: number;
}

export type MessageStatus = 'streaming' | 'done' | 'cancelled' | 'error' | 'interrupted';

import type { ChangeSet } from '../agent/changes';
import type { AgentStep } from '../agent/loop';

export interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  at: number;
  attachments?: ChatAttachment[];
  reasoning?: string;
  model?: { provider: string; model: string; label: string };
  /** Failover warning. */
  notice?: string;
  stats?: { inputTokens?: number; outputTokens?: number; estimated?: boolean; ms: number };
  status?: MessageStatus;
  error?: string;
  /** Edit / Agent turns: what was done and what is proposed (also the turn's checkpoint). */
  mode?: 'edit' | 'agent';
  steps?: AgentStep[];
  changes?: ChangeSet;
}

export interface ChatDoc {
  version: 1;
  id: string;
  title: string;
  /** Renamed by the user: never retitled automatically. */
  titleEdited?: boolean;
  createdAt: number;
  updatedAt: number;
  /** `auto` or `provider/model`. */
  model: string;
  messages: ChatMsg[];
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
  /** Message text, for searching. */
  text: string;
}

export interface ChatStorage {
  list(workspace: string): Promise<ChatSummary[]>;
  load(workspace: string, id: string): Promise<ChatDoc | null>;
  save(workspace: string, doc: ChatDoc): Promise<void>;
  remove(workspace: string, id: string): Promise<void>;
  /** Drops what is only held in memory. */
  forget?(): void;
}

export type ChatMode = 'ask' | 'edit' | 'agent';
