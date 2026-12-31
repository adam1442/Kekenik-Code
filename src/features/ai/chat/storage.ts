/** Transcript storage: the Rust `ai_chat_*` commands (atomic files under data/ai/chats/), or memory in the web preview. */
import { tauriIpc, type Ipc } from '../providers/local/tauriBackend';
import type { ChatDoc, ChatStorage, ChatSummary } from './types';

export class TauriChatStorage implements ChatStorage {
  constructor(private readonly ipc: Ipc = tauriIpc()) {}
  list(workspace: string): Promise<ChatSummary[]> { return this.ipc.invoke('ai_chat_list', { workspace }); }
  load(workspace: string, id: string): Promise<ChatDoc | null> { return this.ipc.invoke('ai_chat_load', { workspace, id }); }
  save(workspace: string, doc: ChatDoc): Promise<void> { return this.ipc.invoke('ai_chat_save', { workspace, id: doc.id, chat: doc }); }
  remove(workspace: string, id: string): Promise<void> { return this.ipc.invoke('ai_chat_delete', { workspace, id }); }
}

export class MemoryChatStorage implements ChatStorage {
  readonly files = new Map<string, string>();
  async list(workspace: string): Promise<ChatSummary[]> {
    return [...this.files].filter(([k]) => k.startsWith(`${workspace}/`)).map(([, v]) => {
      const d = JSON.parse(v) as ChatDoc;
      return { id: d.id, title: d.title, updatedAt: d.updatedAt, text: d.messages.map((m) => m.content).join('\n') };
    });
  }
  async load(workspace: string, id: string): Promise<ChatDoc | null> {
    const v = this.files.get(`${workspace}/${id}`);
    return v ? (JSON.parse(v) as ChatDoc) : null;
  }
  async save(workspace: string, doc: ChatDoc): Promise<void> { this.files.set(`${workspace}/${doc.id}`, JSON.stringify(doc)); }
  async remove(workspace: string, id: string): Promise<void> { this.files.delete(`${workspace}/${id}`); }
}

/** Folder name of a workspace: a hash, so no path of the user's machine appears in data/. */
export function workspaceKey(root: string | undefined): string {
  if (!root) return 'no-workspace';
  const text = root.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x85ebca6b);
  }
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0');
  return `w-${hex(a)}${hex(b)}`;
}

/** "Keep chat history": old chats are deleted when listed; `off` writes nothing (chats live in memory). */
export function withRetention(inner: ChatStorage, mode: () => string, now: () => number = Date.now): ChatStorage {
  return {
    async list(workspace) {
      const all = await inner.list(workspace);
      const days = Number(mode());
      if (!(days > 0)) return all;
      const cutoff = now() - days * 86_400_000;
      for (const c of all) if (c.updatedAt < cutoff) await inner.remove(workspace, c.id);
      return all.filter((c) => c.updatedAt >= cutoff);
    },
    load: (workspace, id) => inner.load(workspace, id),
    save: (workspace, doc) => (mode() === 'off' ? Promise.resolve() : inner.save(workspace, doc)),
    remove: (workspace, id) => inner.remove(workspace, id),
  };
}
