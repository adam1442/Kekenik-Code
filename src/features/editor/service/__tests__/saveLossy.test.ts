// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', async () => { const { h } = await import('./fakes'); return { platform: () => h.platform, platformReady: Promise.resolve(h.platform) }; });
vi.mock('../../monaco/loader', async () => { const { h } = await import('./fakes'); return { loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }; });
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { DialogHost } from '@/features/project/dialogs';
import '../../ui/saveDialogs'; // preloaded: the service imports it lazily, which is slow on first transform
import { useNotifications } from '@/state/notifications.store';
import { encodeText } from '../../io/encoding';
import { disposeDoc, getDocState, listDocs, openDoc } from '../documents';
import { installAutosave, saveDoc } from '../saveService';
import { h, tick, type FakeModel } from './fakes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const P = '/w/fa.txt';
const ORIGINAL = encodeText('سلام', 'windows-1256', false).bytes;
let root: Root;
let uninstall: () => void;
const flush = (): Promise<void> => act(async () => tick());
const button = (label: string): HTMLButtonElement | undefined => [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const click = async (label: string): Promise<void> => {
  await act(async () => button(label)!.click());
  await flush();
};
const onDisk = (): Uint8Array => h.disk.get(P)!.bytes;
const addEmoji = async (): Promise<void> => {
  h.external(P, '');
  h.disk.get(P)!.bytes = ORIGINAL;
  const model = (await openDoc(P)).model as unknown as FakeModel;
  expect(getDocState(P)?.encoding).toBe('windows-1256');
  model.setValue('سلام 😀');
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

describe('characters the encoding cannot hold are not replaced without consent (M-10)', () => {
  it('autosave does not write, and warns only once', async () => {
    const before = useNotifications.getState().history.length;
    await addEmoji();
    for (let i = 0; i < 2; i++) {
      window.dispatchEvent(new Event('blur'));
      await flush();
    }
    expect(h.gate.writes).toBe(0);
    expect(onDisk()).toEqual(ORIGINAL);
    expect(getDocState(P)?.dirty).toBe(true);
    expect(useNotifications.getState().history.length - before).toBe(1);
  });

  it('manual save asks first, and Cancel keeps the file', async () => {
    await addEmoji();
    const { done } = await startSave();
    expect(h.gate.writes).toBe(0);
    await click('Cancel');
    expect(await done).toBe(false);
    expect(onDisk()).toEqual(ORIGINAL);
    expect(getDocState(P)?.dirty).toBe(true);
  });

  it('can convert to UTF-8', async () => {
    await addEmoji();
    const { done } = await startSave();
    await click('Save as UTF-8');
    expect(await done).toBe(true);
    expect(h.text(P)).toBe('سلام 😀');
    expect(getDocState(P)).toMatchObject({ encoding: 'utf-8', bom: false, dirty: false });
  });

  it('writes “?” only when the user chooses it', async () => {
    await addEmoji();
    const { done } = await startSave();
    await click('Save with “?”');
    expect(await done).toBe(true);
    expect(onDisk()).toEqual(encodeText('سلام ??', 'windows-1256', false).bytes);
  });
});
