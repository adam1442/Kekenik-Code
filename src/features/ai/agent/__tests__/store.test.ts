import { describe, expect, it } from 'vitest';
import { MemoryChatStorage } from '../../chat/storage';
import { createChatStore } from '../../chat/store';
import type { AiChunk, ChatRequest } from '../../types';
import { planApply } from '../applyBlock';
import { toLf } from '../diff';
import type { AgentDeps } from '../deps';
import { fakeHost, memoryIo } from './helpers';

const BLOCK = (from: string, to: string) => `FILE: a.cs\n<<<<<<< SEARCH\n${from}\n=======\n${to}\n>>>>>>> REPLACE`;

function setup(answers: AiChunk[][], initial: Record<string, string> = { 'a.cs': 'int x = 1;\n' }, errors: (files: Record<string, string>) => string[] = () => []) {
  const requests: ChatRequest[] = [];
  const m = memoryIo({ ...initial });
  const agent: AgentDeps = {
    host: fakeHost(m.files), io: m.io, style: () => 'STYLE-NOTE', errors: () => errors(m.files), settle: async () => undefined, activePath: () => 'a.cs',
  };
  const storage = new MemoryChatStorage();
  const store = createChatStore({
    ai: async () => ({
      async *chat(req) {
        requests.push(req);
        yield* answers[Math.min(requests.length, answers.length) - 1]!;
      },
    }),
    storage,
    allowed: async () => true,
    agent,
  });
  const last = () => store.getState().doc.messages.at(-1)!;
  const idle = async () => { while (store.getState().streaming) await tick(); };
  const send = async (text: string) => { await store.getState().send(text); await idle(); };
  return { store, idle, send, requests, files: m.files, last, agent, storage };
}
const say = (text: string): AiChunk[] => [{ type: 'text', text }, { type: 'done' }];
const tick = () => new Promise((r) => setTimeout(r, 10));

describe('edit and agent turns in the chat', () => {
  it('proposes, applies on accept, reverts the turn and persists it', async () => {
    const t = setup([say(`Changing.\n\n${BLOCK('int x = 1;', 'int x = 2;')}`), say('ok')]);
    t.store.getState().setMode('edit');
    await t.send('change x');
    expect(t.last()).toMatchObject({ mode: 'edit', status: 'done', content: 'Changing.' });
    expect(t.requests[0]!.tools).toBeUndefined();
    expect(t.requests[0]!.messages[0]!.content).toContain('STYLE-NOTE');
    expect(t.files['a.cs']).toBe('int x = 1;\n');
    const id = t.last().id;
    await t.store.getState().review(id, 'accept');
    expect(t.files['a.cs']).toBe('int x = 2;\n');
    const saved = await t.storage.load('no-workspace', t.store.getState().doc.id);
    expect(saved!.messages.at(-1)!.changes!.files[0]!.states).toEqual(['accepted']);
    await t.store.getState().review(id, 'revert');
    expect(t.files['a.cs']).toBe('int x = 1;\n');
    t.store.getState().setMode('ask');
    await t.send('what happened?');
    expect(t.requests[1]!.messages.map((x) => x.content).join()).toContain('a.cs: 1 reverted');
  });

  it('rejects, and refuses to write over a concurrent change', async () => {
    const t = setup([say(BLOCK('int x = 1;', 'int x = 2;'))]);
    t.store.getState().setMode('edit');
    await t.send('a');
    t.files['a.cs'] = 'int x = 9;\n';
    await t.store.getState().review(t.last().id, 'accept');
    expect(t.files['a.cs']).toBe('int x = 9;\n');
    expect(t.last().changes!.files[0]!.conflict).toBeTruthy();
    await t.store.getState().review(t.last().id, 'reject');
    expect(t.last().changes!.files[0]!.states).toEqual(['rejected']);
  });

  it('runs tools live in agent mode and Stop keeps what was proposed', async () => {
    const t = setup([
      [{ type: 'tool-call', id: '1', name: 'propose_edit', input: { path: 'a.cs', search: 'int x = 1;', replace: 'int x = 5;' } }, { type: 'done' }],
      [{ type: 'tool-call', id: '2', name: 'run_build', input: {} }, { type: 'done' }],
    ]);
    t.store.getState().setMode('agent');
    await t.store.getState().send('go');
    await new Promise((r) => setTimeout(r, 150));
    expect(t.last().steps!.map((s) => s.status)).toEqual(['ok', 'waiting']);
    expect(t.requests[0]!.tools!.map((x) => x.name)).toContain('run_tests');
    t.store.getState().stop();
    await t.idle();
    await tick();
    expect(t.last()).toMatchObject({ status: 'cancelled' });
    expect(t.last().steps![1]!.status).toBe('denied');
    expect(t.last().changes!.files[0]!.proposed).toBe('int x = 5;\n');
    expect(t.files['a.cs']).toBe('int x = 1;\n');
  });

  it('offers to fix new errors, for two rounds only', async () => {
    const t = setup([say(BLOCK('int x = 1;', 'int x = 2')), say(BLOCK('int x = 2', 'int x = 3')), say(BLOCK('int x = 3', 'int x = 4'))], undefined,
      (files) => (files['a.cs']!.includes(';') ? [] : [`a.cs: CS1002 ${files['a.cs']!.trim()}`]));
    t.store.getState().setMode('edit');
    await t.send('a');
    for (const round of [0, 1, 2]) {
      expect(t.last().changes!.round).toBe(round);
      await t.store.getState().review(t.last().id, 'accept');
      await tick();
      expect(t.last().changes!.newErrors).toHaveLength(1);
      const before = t.store.getState().doc.messages.length;
      await t.store.getState().fixErrors(t.last().id);
      await t.idle();
      expect(t.store.getState().doc.messages.length).toBe(round < 2 ? before + 2 : before);
    }
  });

  it('turns Apply into a diff for a whole file and into an edit turn for a fragment', async () => {
    const whole = 'namespace N;\nclass A { }\n';
    const t = setup([say('ok')], { 'a.cs': 'namespace N;\nclass A { int x; }\n' });
    const request = { language: 'csharp', chatId: 'c', messageId: 'm' };
    const direct = await planApply(t.agent, { ...request, code: whole, pathHint: 'a.cs' });
    expect(direct).toMatchObject({ kind: 'changes', changes: { files: [{ path: 'a.cs', proposed: toLf(whole) }] } });
    expect((await planApply(t.agent, { ...request, code: 'int y;' })).kind).toBe('merge');
    await expect(planApply(t.agent, { ...request, code: 'x', pathHint: '../../evil.cs' })).rejects.toThrow(/outside/);
    expect(t.files['a.cs']).toContain('int x');
  });

  it('leaves no step waiting after a restart', async () => {
    const t = setup([say('ok')]);
    await t.storage.save('no-workspace', { version: 1, id: 'old', title: 't', createdAt: 1, updatedAt: 1, model: 'auto', messages: [{ id: 'm', role: 'assistant', content: '', at: 1, status: 'streaming', steps: [{ id: '0-0', tool: 'run_build', title: 'Run', status: 'waiting' }] }] });
    await t.store.getState().open('old');
    expect(t.last().steps![0]!.status).toBe('denied');
  });

  it('keeps checkpoints: no regenerate over applied changes, no stale overwrite while streaming', async () => {
    let release = () => {};
    const t = setup([say(BLOCK('int x = 1;', 'int x = 2;'))]);
    t.store.getState().setMode('edit');
    await t.send('a');
    const first = t.last().id;
    await t.store.getState().review(first, 'accept');
    await t.store.getState().regenerate(first);
    expect(t.store.getState().error).toMatch(/Revert turn/);
    expect(t.last().id).toBe(first);
    // A review during a later answer survives that answer's updates.
    const gate = new Promise<void>((r) => { release = r; });
    const style = t.agent.host.read;
    t.agent.host.read = async (p) => { await gate; return style(p); };
    await t.store.getState().send('b');
    await t.store.getState().review(first, 'revert');
    release();
    await t.idle();
    expect(t.store.getState().doc.messages.find((m) => m.id === first)!.changes!.files[0]!.states).toEqual(['reverted']);
  });
});
