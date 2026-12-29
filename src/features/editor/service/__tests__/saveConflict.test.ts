// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { DialogHost } from '@/features/project/dialogs';
import '../../ui/saveDialogs'; // preloaded: the service imports it lazily, which is slow on first transform
import { disposeDoc, getDocState, keepBuffer, listDocs, openDoc } from '../documents';
import { installAutosave, saveAll, saveDoc } from '../saveService';
import { h, tick, type FakeModel } from './fakes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P = '/w/a.cs';
let root: Root;
let uninstall: () => void;
const flush = (): Promise<void> => act(async () => tick());
const button = (label: string): HTMLButtonElement | undefined => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const click = async (label: string): Promise<void> => {
  await act(async () => button(label)!.click());
  await flush();
};
const blur = async (): Promise<void> => {
  window.dispatchEvent(new Event('blur'));
  await flush();
};
const dirtyThenChangedOutside = async (): Promise<FakeModel> => {
  h.external(P, 'base');
  const model = (await openDoc(P)).model as unknown as FakeModel;
  model.setValue('mine');
  h.external(P, 'theirs (git checkout)');
  return model;
};
const startSave = async (): Promise<{ done: Promise<boolean> }> => {
  let done!: Promise<boolean>;
  await act(async () => void (done = saveDoc(P)));
  await flush();
  return { done };
};

beforeEach(async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(DialogHost)));
  uninstall = installAutosave();
});
afterEach(async () => {
  uninstall();
  await act(async () => root.unmount());
  for (const d of [...listDocs()]) disposeDoc(d.path);
  document.body.innerHTML = '';
  h.reset();
});

describe('external changes are never overwritten silently (C-05)', () => {
  it('autosave on window blur leaves the changed file alone, even before the watcher noticed', async () => {
    await dirtyThenChangedOutside();
    await blur();
    expect(h.text(P)).toBe('theirs (git checkout)');
    expect(getDocState(P)).toMatchObject({ dirty: true, external: 'changed' });
    await blur();
    expect(await saveAll({ auto: true })).toBe(0);
    expect(h.gate.writes).toBe(0);
    expect(button('Overwrite')).toBeUndefined();
  });

  it('autosave does not recreate a file that was deleted outside, until the user keeps it', async () => {
    h.external(P, 'base');
    ((await openDoc(P)).model as unknown as FakeModel).setValue('mine');
    h.disk.delete(P);
    await blur();
    expect(h.disk.has(P)).toBe(false);
    expect(getDocState(P)?.external).toBe('deleted');
    await act(async () => keepBuffer(P));
    await blur();
    expect(h.text(P)).toBe('mine');
  });

  it('manual save asks, and Cancel changes nothing', async () => {
    await dirtyThenChangedOutside();
    const { done } = await startSave();
    expect(button('Compare')).toBeDefined();
    await click('Cancel');
    expect(await done).toBe(false);
    expect(h.text(P)).toBe('theirs (git checkout)');
    expect(getDocState(P)?.dirty).toBe(true);
  });

  it('Overwrite writes the buffer', async () => {
    await dirtyThenChangedOutside();
    const { done } = await startSave();
    await click('Overwrite');
    expect(await done).toBe(true);
    expect(h.text(P)).toBe('mine');
    expect(getDocState(P)).toMatchObject({ dirty: false, external: 'none' });
  });

  it('Reload takes the disk content', async () => {
    const model = await dirtyThenChangedOutside();
    const { done } = await startSave();
    await click('Reload');
    expect(await done).toBe(false);
    expect(model.getValue()).toBe('theirs (git checkout)');
    expect(h.gate.writes).toBe(0);
    expect(getDocState(P)).toMatchObject({ dirty: false, external: 'none' });
  });

  it('after "Keep mine" the next save does not ask again', async () => {
    await dirtyThenChangedOutside();
    await act(async () => keepBuffer(P));
    expect(await saveDoc(P)).toBe(true);
    expect(h.text(P)).toBe('mine');
  });
});
