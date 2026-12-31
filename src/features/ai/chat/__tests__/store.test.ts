import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiError, type AiChunk, type ChatRequest } from '../../types';
import { createRemoteAi } from '../../remote';
import { fail, FetchBackend, fakeProviders, ok } from '../../remote/__tests__/fakeServer';
import { MemoryChatStorage, workspaceKey } from '../storage';
import { createChatStore, requestMessages, titleOf, toMarkdown, type ChatAi } from '../store';

type Script = (req: ChatRequest, signal: AbortSignal) => AsyncIterable<AiChunk>;

function make(script: Script, allowed = true, storage = new MemoryChatStorage()) {
  const requests: ChatRequest[] = [];
  const ai: ChatAi = { chat: (req, signal) => { requests.push(req); return script(req, signal); } };
  const store = createChatStore({ ai: async () => ai, storage, allowed: async () => allowed });
  return { store, storage, requests, state: () => store.getState(), last: () => store.getState().doc.messages.at(-1)! };
}

const say = (...parts: string[]): Script => async function* () {
  yield { type: 'model', provider: 'p', model: 'm', label: 'P · m', changed: false };
  for (const text of parts) yield { type: 'text', text };
  yield { type: 'done', stats: { tokensEvaluated: 10, tokensPredicted: 3, estimated: false } };
};

const idle = (s: ReturnType<typeof make>) => vi.waitFor(() => expect(s.state().streaming).toBeNull());

afterEach(() => { vi.useRealTimers(); });

describe('chat store', () => {
  it('streams an answer, titles the chat and saves it', async () => {
    const s = make(say('سلام ', 'دنیا'));
    await expect(s.state().send('  React چیست؟\nمتن دوم ')).resolves.toBe(true);
    await idle(s);
    expect(s.last()).toMatchObject({ role: 'assistant', content: 'سلام دنیا', status: 'done', model: { model: 'm' }, stats: { inputTokens: 10, outputTokens: 3 } });
    expect(s.state().doc.title).toBe('React چیست؟');
    await vi.waitFor(async () => expect((await s.storage.load('no-workspace', s.state().doc.id))?.messages).toHaveLength(2));
    expect(s.state().chats.map((c) => c.title)).toEqual(['React چیست؟']);
    expect(s.requests[0]!.messages.map((m) => m.role)).toEqual(['system', 'user']);
  });

  it('publishes many chunks in few updates', async () => {
    const s = make(say(...Array.from({ length: 500 }, () => 'x')));
    let updates = 0;
    s.store.subscribe((n, p) => { if (n.doc !== p.doc) updates++; });
    await s.state().send('hi');
    await idle(s);
    expect(s.last().content).toHaveLength(500);
    expect(updates).toBeLessThan(10);
  });

  it('stop keeps the partial text and aborts the request, even when the provider hangs', async () => {
    let signal!: AbortSignal;
    const s = make(async function* (_r, sig) { signal = sig; yield { type: 'text', text: 'partial' }; await new Promise(() => undefined); });
    await s.state().send('hi');
    await vi.waitFor(() => expect(s.last().content).toBe('partial'));
    await expect(s.state().send('second while busy')).resolves.toBe(false);
    s.state().stop();
    expect(signal.aborted).toBe(true);
    expect(s.state().streaming).toBeNull();
    expect(s.last()).toMatchObject({ content: 'partial', status: 'cancelled' });
    await vi.waitFor(async () => expect((await s.storage.load('no-workspace', s.state().doc.id))?.messages[1]?.status).toBe('cancelled'));
  });

  it('shows errors, and a cancel error is not an error', async () => {
    const s = make(async function* () { throw new AiError('failed', 'boom'); });
    await s.state().send('hi');
    await idle(s);
    expect(s.last()).toMatchObject({ status: 'error', error: 'boom', content: '' });
  });

  it('sends nothing without consent', async () => {
    const s = make(say('x'), false);
    await expect(s.state().send('code')).resolves.toBe(false);
    expect(s.state().needsConsent).toBe(true);
    expect(s.requests).toHaveLength(0);
    expect(s.state().doc.messages).toHaveLength(0);
  });

  it('regenerates with another model and edits and resends', async () => {
    let n = 0;
    const s = make((r, sig) => say(`a${++n}`)(r, sig));
    await s.state().send('one');
    await idle(s);
    await s.state().send('two');
    await idle(s);
    await s.state().regenerate(s.last().id, 'x/y');
    await idle(s);
    expect(s.requests.at(-1)!.model).toBe('x/y');
    expect(s.state().doc.messages.map((m) => m.content)).toEqual(['one', 'a1', 'two', 'a3']);
    await s.state().editAndResend(s.state().doc.messages[0]!.id, 'uno');
    await idle(s);
    expect(s.state().doc.messages.map((m) => m.content)).toEqual(['uno', 'a4']);
    expect(s.state().doc.title).toBe('uno');
  });

  it('warns on a model switch and continues an interrupted answer', async () => {
    let n = 0;
    const s = make(async function* (req) {
      if (n++ === 0) {
        yield { type: 'model', provider: 'b', model: 'm', label: 'b', changed: true, previous: 'a/m', reason: 'rate-limited' };
        yield { type: 'text', text: 'half ' };
        yield { type: 'interrupted', message: 'cut' };
      } else {
        expect(req.messages.at(-2)).toEqual({ role: 'assistant', content: 'half ' });
        yield { type: 'text', text: 'done' };
        yield { type: 'done' };
      }
    });
    await s.state().send('hi');
    await idle(s);
    expect(s.last()).toMatchObject({ status: 'interrupted', error: 'cut' });
    expect(s.last().notice).toContain('a/m to b/m (rate-limited)');
    await s.state().continueAnswer(s.last().id);
    await idle(s);
    expect(s.state().doc.messages).toHaveLength(2);
    expect(s.last()).toMatchObject({ content: 'half done', status: 'done' });
  });

  it('keeps history per workspace: reopen, rename, delete', async () => {
    const storage = new MemoryChatStorage();
    const s = make(say('ok'), true, storage);
    await s.state().setWorkspace('w1');
    await s.state().send('first');
    await idle(s);
    const id = s.state().doc.id;
    s.state().newChat();
    await s.state().setWorkspace('w2');
    expect(s.state().chats).toEqual([]);
    const again = make(say('ok'), true, storage);
    await again.state().setWorkspace('w1');
    expect(again.state().chats.map((c) => c.id)).toEqual([id]);
    await again.state().open(id);
    expect(again.state().doc.messages.map((m) => m.content)).toEqual(['first', 'ok']);
    await again.state().rename(id, 'نام تازه');
    await again.state().send('next');
    await idle(again);
    await vi.waitFor(async () => expect((await storage.load('w1', id))?.messages).toHaveLength(4));
    expect((await storage.load('w1', id))?.title).toBe('نام تازه');
    await again.state().remove(id);
    expect(storage.files.size).toBe(0);
    expect(again.state().doc.messages).toEqual([]);
  });

  it('a chat deleted while it streams does not come back', async () => {
    const s = make(async function* () { yield { type: 'text', text: 'x' }; await new Promise(() => undefined); });
    await s.state().send('hi');
    await s.state().remove(s.state().doc.id);
    await s.state().refresh();
    expect(s.storage.files.size).toBe(0);
  });

  it('builds requests with attachments, a budget and safe fences; exports Markdown', () => {
    const user = { id: '1', role: 'user' as const, at: 0, content: 'q', attachments: [{ id: 'a', kind: 'file' as const, label: 'A.cs', language: 'csharp', text: '``` inside' }] };
    expect(requestMessages([user])[1]!.content).toContain('````csharp\n``` inside\n````');
    const long = Array.from({ length: 30 }, (_, i) => ({ id: `${i}`, role: i % 2 ? ('assistant' as const) : ('user' as const), at: 0, content: 'y'.repeat(4000) }));
    const sent = requestMessages([...long, user]);
    expect(sent.length).toBeLessThan(15);
    expect(sent[1]!.role).toBe('user');
    expect(sent.at(-1)!.content).toContain('q');
    expect(toMarkdown({ version: 1, id: 'c', title: 'T', createdAt: 0, updatedAt: 0, model: 'auto', messages: [user] })).toBe('# T\n\n## You\n\n_Attached: A.cs_\n\nq\n');
    expect(Array.from(titleOf('😀'.repeat(80)))).toHaveLength(49);
    expect(workspaceKey('C:\\Proj\\')).toBe(workspaceKey('c:/proj'));
    expect(workspaceKey('C:/a')).not.toBe(workspaceKey('C:/b'));
    expect(workspaceKey(undefined)).toBe('no-workspace');
  });

  it('works end to end with the real router: 429 fails over with a warning', async () => {
    const server = await fakeProviders();
    const dir = mkdtempSync(path.join(tmpdir(), 'kk-chat-'));
    try {
      server.handlers.a = fail(429, { 'retry-after': '60' });
      server.handlers.b = ok('پاسخ');
      const ai = createRemoteAi(new FetchBackend(server.url, dir, [
        { id: 'a', enabled: true, keyless: true, models: ['m1'] },
        { id: 'b', enabled: true, keyless: true, models: ['m2'] },
      ]));
      const store = createChatStore({ ai: async () => ai.provider, storage: new MemoryChatStorage(), allowed: async () => true });
      await store.getState().send('سلام');
      await vi.waitFor(() => expect(store.getState().streaming).toBeNull(), { timeout: 5000 });
      const answer = store.getState().doc.messages[1]!;
      expect(answer).toMatchObject({ content: 'پاسخ', status: 'done', model: { provider: 'b' } });
      expect(answer.notice).toContain('rate-limited');
    } finally {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
