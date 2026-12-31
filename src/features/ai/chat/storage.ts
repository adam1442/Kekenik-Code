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

/** "Keep chat history": old chats are deleted when listed; `off` keeps new and changed chats in memory only. */
export function withRetention(inner: ChatStorage, mode: () => string, now: () => number = Date.now): ChatStorage {
  const memory = new Map<string, { workspace: string; doc: ChatDoc }>();
  const key = (workspace: string, id: string): string => `${workspace}/${id}`;
  return {
    async list(workspace) {
      const days = Number(mode());
      const cutoff = days > 0 ? now() - days * 86_400_000 : 0;
      const kept: ChatSummary[] = [];
      for (const c of await inner.list(workspace)) {
        if (c.updatedAt < cutoff) await inner.remove(workspace, c.id);
        else if (!memory.has(key(workspace, c.id))) kept.push(c);
      }
      for (const m of memory.values()) {
        if (m.workspace === workspace) kept.push({ id: m.doc.id, title: m.doc.title, updatedAt: m.doc.updatedAt, text: m.doc.messages.map((x) => x.content).join('\n').slice(0, 20_000) });
      }
      return kept.sort((a, b) => b.updatedAt - a.updatedAt);
    },
    load: async (workspace, id) => memory.get(key(workspace, id))?.doc ?? inner.load(workspace, id),
    async save(workspace, doc) {
      if (mode() === 'off') return void memory.set(key(workspace, doc.id), { workspace, doc });
      memory.delete(key(workspace, doc.id));
      await inner.save(workspace, doc);
    },
    async remove(workspace, id) {
      memory.delete(key(workspace, id));
      await inner.remove(workspace, id);
    },
    forget: () => memory.clear(),
  };
}
