// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { disposeDoc, getDoc, getDocState, listDocs, openDoc } from '../documents';
import { saveDoc } from '../saveService';
import { h, tick, type FakeModel } from './fakes';

const P = '/w/a.cs';
const open = async (text = 'one'): Promise<FakeModel> => {
  h.external(P, text);
  return (await openDoc(P)).model as unknown as FakeModel;
};

afterEach(() => {
  for (const d of [...listDocs()]) disposeDoc(d.path);
  h.reset();
});

describe('typing while a save is in flight (C-02)', () => {
  it('leaves the document dirty when it was edited during the write', async () => {
    const model = await open();
    model.setValue('two');
    const release = h.holdWrites();
    const saving = saveDoc(P);
    await tick();
    model.setValue('three');
    release();
    expect(await saving).toBe(true);
    expect(h.text(P)).toBe('two');
    expect(getDocState(P)?.dirty).toBe(true);
    expect(getDoc(P)!.savedVersion).not.toBe(model.getAlternativeVersionId());
  });

  it('is clean when nothing changed during the write', async () => {
    const model = await open();
    model.setValue('two');
    expect(await saveDoc(P)).toBe(true);
    expect(getDocState(P)?.dirty).toBe(false);
  });

  it('queues concurrent saves of one document so the newest text wins', async () => {
    const model = await open();
    model.setValue('two');
    const release = h.holdWrites();
    const first = saveDoc(P);
    await tick();
    model.setValue('three');
    h.gate.write = null; // only the first write is slow: without a queue the second one would land before it
    const second = saveDoc(P);
    await tick();
    expect(h.gate.writes).toBe(0);
    release();
    await Promise.all([first, second]);
    expect(h.gate.writes).toBe(2);
    expect(h.text(P)).toBe('three');
    expect(getDocState(P)?.dirty).toBe(false);
  });
});
