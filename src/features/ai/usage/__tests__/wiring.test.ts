/** The general settings against the real router (fake HTTP server), history retention and "Delete all AI data". */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', () => ({ platformReady: new Promise(() => undefined), platform: () => ({}) }));

import { createRemoteAi } from '../../remote';
import { conversationKey, type RouterOptions } from '../../remote/router';
import { fakeProviders, FetchBackend, ok } from '../../remote/__tests__/fakeServer';
import type { AiChunk } from '../../types';
import { chatStore, deleteAllAiData, setChatServices, type ChatServices } from '../../chat/services';
import { MemoryChatStorage, withRetention } from '../../chat/storage';
import type { ChatDoc } from '../../chat/types';
import { chatDefaults, defaultMode } from '../../general';
import { localAiWanted } from '../../providers/local/policy';

let server: Awaited<ReturnType<typeof fakeProviders>>;
let dir: string;
let backend: FetchBackend;

beforeEach(async () => {
  server = await fakeProviders();
  dir = mkdtempSync(path.join(tmpdir(), 'kk-usage-'));
  backend = new FetchBackend(server.url, dir, [{ id: 'one', enabled: true, models: ['a'] }, { id: 'two', enabled: true, models: ['b'] }]);
  server.handlers.one = ok('from one');
  server.handlers.two = ok('from two');
});
afterEach(async () => {
  setChatServices(null);
  await server.close();
  rmSync(dir, { recursive: true, force: true });
});

const run = async (options: RouterOptions = {}, conversationId = 'chat-1'): Promise<AiChunk[]> => {
  const out: AiChunk[] = [];
  for await (const c of createRemoteAi(backend, options).provider.chat({ messages: [{ role: 'user', content: 'hi' }], conversationId }, new AbortController().signal)) out.push(c);
  return out;
};

describe('general settings in requests', () => {
  it('sends nothing while the master switch is off', async () => {
    await expect(run({ enabled: () => false })).rejects.toThrow('turned off');
    expect(server.hits).toEqual([]);
    const ai = createRemoteAi(backend, { enabled: () => false });
    expect(await ai.router.chain(new AbortController().signal)).toEqual([]);
    await expect(ai.check('one', new AbortController().signal)).rejects.toThrow('turned off');
    expect(server.hits).toEqual([]);
    expect(localAiWanted({ 'ai.local.enabled': true, 'ai.enabled': false })).toBe(false);
  });

  it('adds temperature and length defaults and records the conversation hash', async () => {
    const records: unknown[] = [];
    backend.appendUsage = async (r) => void records.push(r);
    await run({ defaults: () => chatDefaults({ 'ai.chat.temperature': 0, 'ai.chat.maxTokens': 256 }) });
    expect(server.hits.at(-1)!.body).toMatchObject({ temperature: 0, max_tokens: 256 });
    await run({ defaults: () => chatDefaults({}) });
    expect(server.hits.at(-1)!.body).not.toHaveProperty('temperature');
    expect(server.hits.at(-1)!.body).not.toHaveProperty('max_tokens');
    expect(records[0]).toMatchObject({ conversation: conversationKey({ messages: [], conversationId: 'chat-1' }) });
    expect(defaultMode({ 'ai.chat.defaultMode': 'agent' })).toBe('agent');
    expect(defaultMode({ 'ai.chat.defaultMode': 'root' })).toBe('ask');
  });

  it('follows a new provider order at once', async () => {
    const ai = createRemoteAi(backend);
    const answer = async (): Promise<string> => {
      let text = '';
      for await (const c of ai.provider.chat({ messages: [{ role: 'user', content: 'hi' }], conversationId: 'same' }, new AbortController().signal)) if (c.type === 'text') text += c.text;
      return text;
    };
    expect(await answer()).toBe('from one');
    await ai.saveUser((u) => ({ ...u, order: ['two'] }));
    expect(await answer()).toBe('from two');
  });
});

const doc = (id: string, updatedAt: number): ChatDoc => ({ version: 1, id, title: id, createdAt: updatedAt, updatedAt, model: 'auto', messages: [{ id: 'm', role: 'user', content: id, at: updatedAt }] });

describe('history', () => {
  it('deletes old chats, and writes nothing when saving is off', async () => {
    const disk = new MemoryChatStorage();
    const day = 86_400_000;
    let mode = 'forever';
    const storage = withRetention(disk, () => mode, () => 100 * day);
    await storage.save('w', doc('old', 10 * day));
    await storage.save('w', doc('new', 99 * day));
    expect(await storage.list('w')).toHaveLength(2);
    mode = '30';
    expect((await storage.list('w')).map((c) => c.id)).toEqual(['new']);
    expect(await disk.load('w', 'old')).toBeNull();
    mode = 'off';
    await storage.save('w', doc('secret', 100 * day));
    expect(await disk.load('w', 'secret')).toBeNull();
    expect((await storage.load('w', 'secret'))?.title).toBe('secret');
    expect((await storage.list('w')).map((c) => c.id)).toEqual(['secret', 'new']);
    storage.forget!();
    expect(await storage.load('w', 'secret')).toBeNull();
  });
});

describe('delete all AI data', () => {
  it('stops, then deletes, then nothing is written again', async () => {
    const log: string[] = [];
    const storage = new MemoryChatStorage();
    const save = storage.save.bind(storage);
    storage.save = async (w, d) => { log.push('save'); await save(w, d); };
    const ai = createRemoteAi(backend);
    server.handlers.one = (_q, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: {"choices":[{"delta":{"content":"par"}}]}\n\n'); };
    backend.appendUsage = async () => void log.push('usage');
    const services: ChatServices = {
      ai: () => ai, storage, consent: async () => ['one', 'two'], setConsent: async (p) => void log.push(`consent:${p.length}`), openExternal: async () => undefined,
      release: async (close) => { if (close) await ai.router.close(); await ai.dispose(); log.push('released'); },
      deleteData: async () => void log.push('deleted'),
    };
    setChatServices(services);
    await chatStore().getState().send('hello');
    await vi.waitFor(() => expect(chatStore().getState().doc.messages.at(-1)!.content).toBe('par'));
    await deleteAllAiData();
    await new Promise((r) => setTimeout(r, 100));
    expect(log.slice(log.indexOf('released'))).toEqual(['released', 'deleted', 'consent:0']);
    expect(chatStore().getState().doc.messages).toEqual([]);
    expect(chatStore().getState().chats).toEqual([]);
  });
});
