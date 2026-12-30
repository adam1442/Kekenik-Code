// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * N-05: real documents + save service + `saveDirtyDocs`; Monaco, disk and git are faked.
 * The watcher never reports the conflict write (worst case of "delayed"), so `external` stays 'none'.
 */
const h = vi.hoisted(() => {
  const disk = new Map<string, string>();
  const index = new Map<string, string>();
  class Model {
    private version = 1;
    private listeners: (() => void)[] = [];
    constructor(public value: string) {}
    getValue = (): string => this.value;
    setValue(v: string): void { this.value = v; this.version++; this.listeners.forEach((l) => l()); }
    pushEditOperations(_s: unknown, ops: { text: string }[]): null { this.setValue(ops[0].text); return null; }
    pushStackElement(): void {}
    getFullModelRange = () => ({});
    getAlternativeVersionId = (): number => this.version;
    onDidChangeContent(l: () => void) { this.listeners.push(l); return { dispose() {} }; }
    onDidChangeOptions() { return { dispose() {} }; }
    onDidChangeLanguage() { return { dispose() {} }; }
    getEOL = (): string => '\n';
    setEOL(): void {}
    getOptions = () => ({ insertSpaces: true, tabSize: 4 });
    updateOptions(): void {}
    detectIndentation(): void {}
    getLanguageId = (): string => 'plaintext';
    findMatches = () => [];
    getLineCount = (): number => 1;
    getLineMaxColumn = (): number => 1;
    dispose(): void {}
  }
  const monaco = {
    Range: class {},
    Uri: { parse: (s: string) => ({ toString: () => s }) },
    editor: { EndOfLineSequence: { LF: 0, CRLF: 1 }, EndOfLinePreference: { TextDefined: 0 }, getModel: () => null, createModel: (v: string) => new Model(v) },
  };
  const fs = {
    stat: async (p: string) => (disk.has(p) ? { kind: 'file', mtimeMs: 1, size: disk.get(p)!.length } : null),
    readBytes: async (p: string) => new TextEncoder().encode(disk.get(p) ?? ''),
    writeBytes: async (p: string, b: Uint8Array) => void disk.set(p, new TextDecoder().decode(b)),
    readDir: async () => [],
    watch: async () => () => {},
  };
  return { disk, index, monaco, platform: { fs } };
});

vi.mock('@/app/services', () => ({ platform: () => h.platform, platformReady: Promise.resolve(h.platform) }));
vi.mock('@/features/editor/monaco/loader', () => ({ loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }));
vi.mock('@/features/editor/monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));
vi.mock('../controller', () => ({ currentRoot: () => '/w', getService: () => ({ readFile: async (_r: string, rev: string) => new TextEncoder().encode(rev === ':2' ? 'yours\n' : 'theirs\n') }) }));
vi.mock('../ui/MiniEditor', () => ({ MiniEditor: ({ value }: { value: string }) => createElement('pre', null, value) }));
// `runOp` as far as staging goes: the real save-before-git step, then "git add".
vi.mock('../ops', async () => {
  const { saveDirtyDocs } = await import('../editorSync');
  return {
    runOp: async (op: { paths: string[] }) => {
      await saveDirtyDocs('/w');
      for (const p of op.paths) h.index.set(p, h.disk.get(`/w/${p}`)!);
    },
  };
});

import { disposeDoc, getDoc, getDocState, listDocs, openDoc } from '@/features/editor/service/documents';
import { DialogHost } from '@/features/project/dialogs';
import { showMergeDialog } from '../dialogs/MergeDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
const flush = (): Promise<void> => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const button = (label: string): HTMLButtonElement | undefined => Array.from(document.querySelectorAll('button')).find((b) => b.textContent === label);
async function click(label: string): Promise<void> {
  const b = button(label);
  expect(b, `button ${label}`).toBeTruthy();
  await act(async () => b!.click());
  await flush();
}
async function openMerge(): Promise<void> {
  await act(async () => void showMergeDialog('a.cs'));
  await flush();
}
const dirtyDoc = async (): Promise<void> => {
  await openDoc('/w/a.cs');
  (getDoc('/w/a.cs')!.model as unknown as { setValue(v: string): void }).setValue('stale buffer\n');
};

beforeEach(async () => {
  h.disk.clear();
  h.index.clear();
  h.disk.set('/w/a.cs', 'resolved working copy\n');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(DialogHost)));
});
afterEach(async () => {
  for (const label of ['Cancel', 'Cancel']) if (button(label)) await click(label);
  await act(async () => root.unmount());
  for (const d of [...listDocs()]) disposeDoc(d.path);
  document.body.innerHTML = '';
});

describe('Merge apply with the file open in the editor (N-05)', () => {
  it('warns about unsaved changes, and the result (not the old buffer) reaches disk and index', async () => {
    await dirtyDoc();
    await openMerge();
    expect(document.body.textContent).toContain('has unsaved changes');
    await click('Open Merge');
    await click('Take Theirs');
    await click('Apply and Mark Resolved');
    expect(h.disk.get('/w/a.cs')).toBe('theirs\n');
    expect(h.index.get('a.cs')).toBe('theirs\n');
    expect(getDoc('/w/a.cs')?.model.getValue()).toBe('theirs\n');
    expect(getDocState('/w/a.cs')?.dirty).toBe(false);
  });

  it('Cancel on the warning leaves the buffer and the file alone', async () => {
    await dirtyDoc();
    await openMerge();
    await click('Cancel');
    expect(button('Apply and Mark Resolved')).toBeUndefined();
    expect(getDocState('/w/a.cs')?.dirty).toBe(true);
    expect(h.disk.get('/w/a.cs')).toBe('resolved working copy\n');
  });

  it('writes straight to disk when the file is not open', async () => {
    await openMerge();
    await click('Take Yours');
    await click('Apply and Mark Resolved');
    expect(h.disk.get('/w/a.cs')).toBe('yours\n');
    expect(h.index.get('a.cs')).toBe('yours\n');
  });
});
