import { describe, expect, it } from 'vitest';
import type { ChatRequest } from '../../types';
import { createChatStore } from '../store';
import { MemoryChatStorage } from '../storage';
import type { ChatAttachment } from '../types';

const file = (label: string): ChatAttachment => ({ id: label, kind: 'file', label, text: label });
const settle = () => new Promise((r) => setTimeout(r, 90));

describe('context in the chat store', () => {
  it('collects on send and again for new references on edit, and sends what plan() builds', async () => {
    const sent: ChatRequest[] = [];
    const seen: boolean[] = [];
    const store = createChatStore({
      ai: async () => ({ async *chat(req: ChatRequest) { sent.push(req); yield { type: 'done' as const }; } }),
      storage: new MemoryChatStorage(),
      allowed: async () => true,
      collect: async (text, _picked, includeActive) => { seen.push(includeActive); return { attachments: [file(text.split(' ').pop()!)], notes: ['note'] }; },
      plan: async (history) => ({ messages: [{ role: 'user', content: history.at(-1)!.attachments!.map((a) => a.label).join(',') }], items: [], usedTokens: 0, budget: 1, redactions: 0 }),
    });
    store.getState().setIncludeActive(false);
    expect(await store.getState().send('see a.cs')).toBe(true);
    await settle();
    expect(store.getState()).toMatchObject({ includeActive: true, notes: ['note'] });
    await store.getState().editAndResend(store.getState().doc.messages[0]!.id, 'now b.cs');
    await settle();
    expect(seen).toEqual([false, false]);
    expect(sent.map((r) => r.messages[0]!.content)).toEqual(['a.cs', 'a.cs,b.cs']);
  });
});
