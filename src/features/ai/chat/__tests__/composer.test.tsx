// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { droppedRefs, suggest } from '../../refs/suggest';

vi.mock('../editorBridge', () => ({ activeContext: () => 'none' }));
vi.mock('@/app/services', () => ({ platformReady: new Promise(() => undefined), platform: () => ({}) }));

import { Composer, type ComposerProps } from '../Composer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const files = ['App/Views/MainView.xaml', 'پوشه من/کلاس.cs', '.env', 'App/bin/x.cs'];
const source = { files: async () => files, searchSymbols: async () => [] };

let host: HTMLElement;
let root: Root;
beforeEach(() => { host = document.body.appendChild(document.createElement('div')); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

const props = (p: Partial<ComposerProps> = {}): ComposerProps => ({
  model: 'auto', mode: 'ask', streaming: false, attachments: [], history: [], initialDraft: '', onDraft() {}, onSend: async () => true, onStop() {},
  onModel() {}, onAttach() {}, onDetach() {}, onProblem() {}, ...p,
});
const box = () => host.querySelector('textarea')!;
const type = async (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), value);
  box().setSelectionRange(value.length, value.length);
  box().dispatchEvent(new Event('input', { bubbles: true }));
});
const key = async (k: string) => act(async () => { box().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })); });

describe('references in the composer', () => {
  it('suggests kinds and files, never secrets or build output', async () => {
    expect((await suggest(source, { start: 0, query: 'so' })).map((s) => s.insert)).toEqual(['#solution']);
    expect((await suggest(source, { start: 0, kind: 'file', query: '' })).map((s) => s.insert)).toEqual(['#file:"پوشه من/کلاس.cs"', '#file:App/Views/MainView.xaml']);
    expect((await suggest(source, { start: 0, kind: 'folder', query: 'view' })).map((s) => s.insert)).toEqual(['#folder:App/Views']);
    expect(droppedRefs(['C:/w/پوشه من/کلاس.cs', 'C:/w/App', 'C:/w/.env'], files, (p) => p.slice(5))).toEqual({ text: '#file:"پوشه من/کلاس.cs" #folder:App', refused: 1 });
  });

  it('completes with Enter instead of sending, shows the removable file chip and takes drops', async () => {
    const onSend = vi.fn(async () => true);
    const onDropActive = vi.fn();
    await act(async () => root.render(createElement(Composer, props({
      onSend, onDropActive, activeFile: 'App/A.cs', suggest: (m) => suggest(source, m), dropText: () => '#file:x.cs',
    }))));
    await type('see #err');
    await act(async () => undefined);
    expect(host.querySelector('[role="option"]')!.textContent).toContain('#errors');
    await key('Enter');
    expect(box().value).toBe('see #errors ');
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Do not send the current file"]')!.click(); });
    expect(onDropActive).toHaveBeenCalled();
    await act(async () => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { types: ['text/plain'], getData: (t: string) => (t === 'text/plain' ? 'C:/w/x.cs' : '') } });
      box().dispatchEvent(event);
    });
    expect(box().value).toBe('see #errors #file:x.cs ');
  });
});
