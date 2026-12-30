// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('../editor/service/__tests__/fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('@/features/editor/monaco/loader', async () => { const { h } = await import('../editor/service/__tests__/fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('@/features/editor/monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { disposeDoc, getDocState, listDocs, openDoc } from '@/features/editor/service/documents';
import { saveDoc } from '@/features/editor/service/saveService';
import { h, type FakeModel } from '../editor/service/__tests__/fakes';
import { DocumentSync } from './DocumentSync';

const P = '/w/a.cs';
const sub = () => ({ dispose() {} });
let sync: DocumentSync;

async function start(): Promise<{ model: FakeModel; trace: () => string[]; notify: ReturnType<typeof vi.fn> }> {
  h.external(P, 'class A { }');
  const model = (await openDoc(P)).model as unknown as FakeModel;
  Object.assign(model, { uri: { scheme: 'file', path: P, toString: () => `file://${P}` }, getLanguageId: () => 'csharp' });
  const notify = vi.fn();
  const monaco = { editor: { onDidCreateModel: sub, onWillDisposeModel: sub, onDidChangeModelLanguage: sub, getModels: () => [model] } };
  sync = new DocumentSync(monaco as never, { notify, syncKind: () => 1, wantsSaveText: () => true } as never, new Set(['csharp']));
  sync.start();
  return { model, notify, trace: () => notify.mock.calls.map((c) => String(c[0]).replace('textDocument/', '')) };
}

afterEach(() => {
  sync.dispose();
  for (const d of [...listDocs()]) disposeDoc(d.path);
  h.reset();
});

describe('didSave is sent for saves only (L-04)', () => {
  it('typing and undoing back to the saved version sends no didSave', async () => {
    const { model, trace } = await start();
    model.setValue('class B { }');
    model.undo();
    expect(getDocState(P)?.dirty).toBe(false);
    expect(trace()).toEqual(['didOpen', 'didChange', 'didChange']);
  });

  it('a save sends exactly one didSave with the text', async () => {
    const { model, trace, notify } = await start();
    model.setValue('class B { }');
    await saveDoc(P);
    expect(trace()).toEqual(['didOpen', 'didChange', 'didSave']);
    expect(notify.mock.calls.at(-1)?.[1]).toMatchObject({ text: 'class B { }' });
  });

  it('a save is still reported when the user keeps typing while the file is being written', async () => {
    const { model, trace } = await start();
    model.setValue('class B { }');
    const release = h.holdWrites();
    const saving = saveDoc(P);
    await new Promise((r) => setTimeout(r, 10));
    model.setValue('class C { }');
    release();
    await saving;
    expect(trace().filter((m) => m === 'didSave')).toHaveLength(1);
  });

  it('nothing is sent after dispose', async () => {
    const { model, trace } = await start();
    sync.dispose();
    model.setValue('class B { }');
    await saveDoc(P);
    expect(trace()).toEqual(['didOpen']);
  });
});
