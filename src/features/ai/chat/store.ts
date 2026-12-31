/**
 * State of the chat panel. No React, Monaco or Tauri here: the AI, the storage and the consent gate are injected.
 * One answer streams at a time; text is buffered and published at most every `FLUSH_MS`. The only timer is that flush.
 */
import { createStore, type StoreApi } from 'zustand/vanilla';
import { continuationMessages } from '../remote/router';
import { estimateTokens } from '../context';
import { isAbort, type AiChunk, type ChatMessage, type ChatRequest } from '../types';
import type { Plan } from '../project/budget';
import type { Collected } from '../refs/resolve';
import type { ChatAttachment, ChatDoc, ChatMsg, ChatStorage, ChatSummary } from './types';

export const FLUSH_MS = 60;
const HISTORY_BUDGET = 12_000;

export const SYSTEM_PROMPT =
  'You are the coding assistant inside Kekenik Code, an editor for C#, WPF and XAML. Answer in the language of the user ' +
  '(Persian questions get Persian answers). Use Markdown. Put code in fenced blocks with a language tag. Keep identifiers, ' +
  'paths and code in English.';

export interface ChatAi {
  chat(req: ChatRequest, signal: AbortSignal): AsyncIterable<AiChunk>;
}

export interface ChatDeps {
  ai(): Promise<ChatAi>;
  storage: ChatStorage;
  /** `false` = the user has not accepted sending code to the enabled providers. */
  allowed(): Promise<boolean>;
  now?(): number;
  /** Resolves `#…` references and the active file. */
  collect?(text: string, picked: ChatAttachment[], includeActive: boolean): Promise<Collected>;
  /** Builds the request (prompt, project facts, budget). Without it: `requestMessages`. */
  plan?(history: ChatMsg[], model: string): Promise<Plan>;
}

export interface ChatState {
  workspace: string;
  /** The open conversation. A new one is not on disk until its first message. */
  doc: ChatDoc;
  chats: ChatSummary[];
  streaming: { chatId: string; messageId: string } | null;
  attachments: ChatAttachment[];
  /** Unsent text of the composer (kept while the panel is hidden). */
  draft: string;
  needsConsent: boolean;
  error: string | null;
  /** The removable "active file" chip. */
  includeActive: boolean;
  /** Why something was left out of the last message. */
  notes: string[];
  /** Text put into the composer from outside (a request that could not be sent). */
  injected: { text: string; id: number } | null;

  setIncludeActive(on: boolean): void;
  /** Exactly what `send(text)` would send now. */
  preview(text: string): Promise<Plan | null>;
  setWorkspace(key: string): Promise<void>;
  refresh(): Promise<void>;
  newChat(): void;
  open(id: string): Promise<void>;
  rename(id: string, title: string): Promise<void>;
  remove(id: string): Promise<void>;
  setModel(model: string): void;
  attach(a: ChatAttachment): void;
  detach(id: string): void;
  /** `false` = not sent (busy, empty, or consent missing): the composer keeps its text. */
  send(text: string): Promise<boolean>;
  stop(): void;
  regenerate(messageId: string, model?: string): Promise<void>;
  editAndResend(messageId: string, text: string): Promise<void>;
  continueAnswer(messageId: string): Promise<void>;
}

let ids = 0;
export const newId = (prefix: string): string => `${prefix}-${Date.now().toString(36)}-${(++ids).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

export function titleOf(text: string): string {
  const line = text.replace(/```[\s\S]*?(```|$)/g, ' ').split('\n').map((l) => l.replace(/^[#>\-*\s]+/, '').trim()).find(Boolean) ?? '';
  const chars = Array.from(line);
  return chars.length > 48 ? `${chars.slice(0, 48).join('').trimEnd()}…` : line || 'New chat';
}

export function withAttachments(m: ChatMsg): string {
  if (!m.attachments?.length) return m.content;
  const blocks = m.attachments.map((a) => {
    let fence = '```';
    while (a.text.includes(fence)) fence += '`';
    return `Attached ${a.kind} \`${a.label}\`:\n${fence}${a.language ?? ''}\n${a.text}\n${fence}`;
  });
  return `${blocks.join('\n\n')}\n\n${m.content}`;
}

/** System prompt + as much of the latest history as fits; the last user message is always kept. */
export function requestMessages(history: ChatMsg[], budget = HISTORY_BUDGET): ChatMessage[] {
  const out: ChatMessage[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    const content = m.role === 'user' ? withAttachments(m) : m.content;
    if (!content.trim()) continue;
    used += estimateTokens(content);
    if (out.length && used > budget) break;
    out.unshift({ role: m.role, content });
  }
  while (out.length > 1 && out[0]!.role === 'assistant') out.shift();
  return [{ role: 'system', content: SYSTEM_PROMPT }, ...out];
}

export function toMarkdown(doc: ChatDoc): string {
  const parts = [`# ${doc.title}`];
  for (const m of doc.messages) {
    parts.push(`## ${m.role === 'user' ? 'You' : `Assistant${m.model ? ` (${m.model.label})` : ''}`}`);
    for (const a of m.attachments ?? []) parts.push(`_Attached: ${a.label}_`);
    parts.push(m.content || `_${m.error ?? 'No answer'}_`);
  }
  return `${parts.join('\n\n')}\n`;
}

export function createChatStore(deps: ChatDeps): StoreApi<ChatState> {
  const now = () => deps.now?.() ?? Date.now();
  const blank = (): ChatDoc => ({ version: 1, id: newId('chat'), title: 'New chat', createdAt: now(), updatedAt: now(), model: 'auto', messages: [] });
  /** Writes of one chat happen in order; a deleted chat is never written again. */
  let writes: Promise<void> = Promise.resolve();
  const deleted = new Set<string>();
  let ctl: AbortController | null = null;
  /** Stops the running answer and publishes what has arrived. */
  let halt: (() => void) | null = null;

  return createStore<ChatState>((set, get) => {
    const fail = (what: string) => (e: unknown) => set({ error: `${what}: ${e instanceof Error ? e.message : String(e)}` });

    const save = (workspace: string, doc: ChatDoc): Promise<void> => {
      writes = writes.then(async () => {
        if (deleted.has(doc.id) || !doc.messages.length) return;
        await deps.storage.save(workspace, doc);
        if (get().workspace !== workspace) return;
        const summary = { id: doc.id, title: doc.title, updatedAt: doc.updatedAt, text: doc.messages.map((m) => m.content).join('\n').slice(0, 20_000) };
        set({ chats: [summary, ...get().chats.filter((c) => c.id !== doc.id)].sort((a, b) => b.updatedAt - a.updatedAt) });
      }).catch(fail('The chat could not be saved'));
      return writes;
    };

    /** Appends an answer to `doc` (or continues `resume`) and streams into it. */
    async function run(history: ChatDoc, model: string, resume?: ChatMsg): Promise<void> {
      const workspace = get().workspace;
      const started = now();
      let msg: ChatMsg = resume
        ? { ...resume, status: 'streaming', error: undefined, notice: undefined }
        : { id: newId('m'), role: 'assistant', content: '', at: started, status: 'streaming' };
      let doc: ChatDoc = { ...history, updatedAt: started, messages: [...history.messages.filter((m) => m.id !== msg.id), msg] };
      const prior = history.messages.filter((m) => m.id !== msg.id);

      const my = new AbortController();
      ctl = my;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let finished = false;
      const publish = (): void => {
        clearTimeout(timer);
        timer = undefined;
        // The title or model may have been changed while the answer was streaming.
        const open = get().doc;
        if (open.id === doc.id) doc = { ...doc, title: open.title, titleEdited: open.titleEdited, model: open.model };
        doc = { ...doc, updatedAt: now(), messages: doc.messages.map((m) => (m.id === msg.id ? msg : m)) };
        if (open.id === doc.id) set({ doc });
      };
      const change = (patch: Partial<ChatMsg>): void => {
        msg = { ...msg, ...patch };
        timer ??= setTimeout(publish, FLUSH_MS);
      };
      const finish = (patch: Partial<ChatMsg>): Promise<void> => {
        if (finished) return writes;
        finished = true;
        msg = { ...msg, ...patch };
        publish();
        if (ctl === my) { ctl = null; halt = null; set({ streaming: null }); }
        return save(workspace, doc);
      };
      // Stop takes effect at once, whether or not the provider has noticed yet.
      halt = () => { my.abort(); void finish({ status: 'cancelled' }); };
      set({ doc, streaming: { chatId: doc.id, messageId: msg.id }, error: null });
      void save(workspace, doc);

      try {
        const ai = await deps.ai();
        if (my.signal.aborted) return;
        const base = deps.plan ? (await deps.plan(prior, model)).messages : requestMessages(prior);
        const messages = resume ? continuationMessages(base, resume.content) : base;
        if (my.signal.aborted) return;
        let reasoningModel: string | undefined;
        for await (const c of ai.chat({ messages, conversationId: doc.id, model }, my.signal)) {
          if (my.signal.aborted) break;
          if (c.type === 'text') change({ content: msg.content + c.text });
          else if (c.type === 'reasoning') change({ reasoning: ((msg.reasoning ?? '') + c.text).slice(-20_000) });
          else if (c.type === 'model') {
            const id = `${c.provider}/${c.model}`;
            change({
              model: { provider: c.provider, model: c.model, label: c.label },
              ...(c.changed ? { notice: `Switched from ${c.previous ?? 'the preferred model'} to ${id} (${c.reason ?? 'unavailable'}).` } : {}),
              ...(reasoningModel && reasoningModel !== id ? { reasoning: undefined } : {}),
            });
            reasoningModel = id;
          } else if (c.type === 'interrupted') {
            await finish({ status: 'interrupted', error: c.message });
          } else if (c.type === 'done') {
            const s = c.stats;
            await finish({ status: 'done', stats: { inputTokens: s?.tokensEvaluated, outputTokens: s?.tokensPredicted, estimated: s?.estimated, ms: now() - started } });
          }
        }
        await finish({ status: my.signal.aborted ? 'cancelled' : 'done' });
      } catch (e) {
        await finish(isAbort(e) || my.signal.aborted ? { status: 'cancelled' } : { status: 'error', error: e instanceof Error ? e.message : String(e) });
      }
    }

    /** Claims the right to start an answer; `false` when one is running or consent is missing. */
    let starting = false;
    async function guard(): Promise<boolean> {
      if (starting || get().streaming) return false;
      starting = true;
      try {
        const ok = await deps.allowed();
        set({ needsConsent: !ok });
        return ok;
      } catch (e) {
        fail('The chat providers could not be read')(e);
        return false;
      } finally {
        starting = false;
      }
    }

    /** The attachments of a message: what was picked, then what the text and the editor add. */
    async function gather(content: string): Promise<{ attachments: ChatAttachment[]; notes: string[] }> {
      const picked = get().attachments;
      if (!deps.collect) return { attachments: picked, notes: [] };
      try {
        const found = await deps.collect(content, picked, get().includeActive);
        return { attachments: [...picked, ...found.attachments.filter((a) => !picked.some((p) => p.label === a.label))], notes: found.notes };
      } catch (e) {
        return { attachments: picked, notes: [`The context could not be read: ${e instanceof Error ? e.message : String(e)}`] };
      }
    }
    let sending = false;

    return {
      includeActive: true,
      notes: [],
      injected: null,
      workspace: 'no-workspace',
      doc: blank(),
      chats: [],
      streaming: null,
      attachments: [],
      draft: '',
      needsConsent: false,
      error: null,

      async setWorkspace(key) {
        if (key !== get().workspace) {
          halt?.();
          set({ workspace: key, doc: blank(), chats: [], attachments: [], draft: '', error: null });
        }
        await get().refresh();
      },
      async refresh() {
        const workspace = get().workspace;
        try {
          await writes;
          const chats = await deps.storage.list(workspace);
          if (get().workspace === workspace) set({ chats: chats.sort((a, b) => b.updatedAt - a.updatedAt) });
        } catch (e) {
          fail('The chat list could not be read')(e);
        }
      },
      newChat() {
        halt?.();
        set({ doc: { ...blank(), model: get().doc.model }, attachments: [], error: null, notes: [], includeActive: true });
      },
      async open(id) {
        if (id === get().doc.id) return;
        halt?.();
        const workspace = get().workspace;
        try {
          await writes;
          const doc = await deps.storage.load(workspace, id);
          if (!doc || !Array.isArray(doc.messages)) throw new Error('the file is missing or damaged');
          // An answer that was still streaming when the app closed.
          const messages = doc.messages.map((m) => (m.status === 'streaming' ? { ...m, status: 'cancelled' as const } : m));
          if (get().workspace === workspace) set({ doc: { ...doc, messages }, attachments: [], error: null });
        } catch (e) {
          fail('The chat could not be opened')(e);
        }
      },
      async rename(id, title) {
        const name = title.trim();
        if (!name) return;
        const workspace = get().workspace;
        try {
          if (get().doc.id === id) {
            const doc = { ...get().doc, title: name, titleEdited: true };
            set({ doc });
            if (get().streaming?.chatId !== id) await save(workspace, doc);
          } else {
            await writes;
            const doc = await deps.storage.load(workspace, id);
            if (doc) await save(workspace, { ...doc, title: name, titleEdited: true });
          }
        } catch (e) {
          fail('The chat could not be renamed')(e);
        }
      },
      async remove(id) {
        deleted.add(id);
        if (get().streaming?.chatId === id) halt?.();
        const workspace = get().workspace;
        try {
          await writes;
          await deps.storage.remove(workspace, id);
          set({ chats: get().chats.filter((c) => c.id !== id) });
          if (get().doc.id === id) set({ doc: blank(), attachments: [] });
        } catch (e) {
          fail('The chat could not be deleted')(e);
        }
      },
      setModel(model) {
        const doc = { ...get().doc, model };
        set({ doc });
        if (!get().streaming) void save(get().workspace, doc);
      },
      attach(a) {
        set({ attachments: [...get().attachments.filter((x) => x.label !== a.label), a] });
      },
      detach(id) {
        set({ attachments: get().attachments.filter((a) => a.id !== id) });
      },
      setIncludeActive(on) {
        set({ includeActive: on });
      },
      async preview(text) {
        if (!deps.plan) return null;
        const { attachments } = await gather(text.trim());
        const user: ChatMsg = { id: 'preview', role: 'user', content: text.trim(), at: now(), attachments };
        return deps.plan([...get().doc.messages, user], get().doc.model);
      },
      async send(text) {
        const content = text.trim();
        if (!content || sending || !(await guard())) return false;
        sending = true;
        const { doc } = get();
        const { attachments, notes } = await gather(content).finally(() => { sending = false; });
        // Another chat was opened while the files were read.
        if (get().doc.id !== doc.id || get().streaming) return false;
        set({ notes });
        const user: ChatMsg = { id: newId('m'), role: 'user', content, at: now(), ...(attachments.length ? { attachments } : {}) };
        const title = doc.messages.length || doc.titleEdited ? doc.title : titleOf(content);
        const next = { ...doc, title, messages: [...doc.messages, user] };
        set({ attachments: [], doc: next, includeActive: true });
        void run(next, next.model);
        return true;
      },
      stop() {
        halt?.();
      },
      async regenerate(messageId, model) {
        if (!(await guard())) return;
        const { doc } = get();
        const at = doc.messages.findIndex((m) => m.id === messageId && m.role === 'assistant');
        if (at < 0) return;
        const next = { ...doc, messages: doc.messages.slice(0, at) };
        set({ doc: next });
        void run(next, model ?? next.model);
      },
      async editAndResend(messageId, text) {
        const content = text.trim();
        if (!content || !(await guard())) return;
        const { doc } = get();
        const at = doc.messages.findIndex((m) => m.id === messageId && m.role === 'user');
        if (at < 0) return;
        const old = doc.messages[at]!;
        // New references in the edited text are read; what was attached before stays.
        let attachments = old.attachments ?? [];
        if (deps.collect && content !== old.content) {
          const found = await deps.collect(content, attachments, false).catch(() => null);
          if (get().doc.id !== doc.id || get().streaming) return;
          if (found) {
            attachments = [...attachments.filter((a) => !found.attachments.some((f) => f.label === a.label)), ...found.attachments];
            set({ notes: found.notes });
          }
        }
        const user: ChatMsg = { ...old, content, at: now(), ...(attachments.length ? { attachments } : {}) };
        const next = { ...doc, title: at === 0 && !doc.titleEdited ? titleOf(content) : doc.title, messages: [...doc.messages.slice(0, at), user] };
        set({ doc: next });
        void run(next, next.model);
      },
      async continueAnswer(messageId) {
        if (!(await guard())) return;
        const { doc } = get();
        const last = doc.messages.at(-1);
        if (!last || last.id !== messageId || last.status !== 'interrupted') return;
        // A pinned model has no failover, so continuing goes to the automatic choice.
        void run(doc, 'auto', last);
      },
    };
  });
}
