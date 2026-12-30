// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Real documents service + tab store + EditorService; only Monaco and the platform are faked. */
const h = vi.hoisted(() => {
  const disk = new Map<string, { text: string; readonly?: boolean }>();
  class Model {
    static all: Model[] = [];
    disposed = false;
    version = 1;
    private listeners: (() => void)[] = [];
    constructor(public value: string, public uri: { toString(): string }) { Model.all.push(this); }
    getValue = (): string => this.value;
    setValue(v: string): void { this.value = v; this.version++; this.listeners.forEach((l) => l()); }
    getAlternativeVersionId = (): number => this.version;
    getVersionId = (): number => this.version;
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
    getLineCount = (): number => this.value.split('\n').length;
    getLineMaxColumn = (n: number): number => this.value.split('\n')[n - 1].length + 1;
    pushStackElement(): void {}
    dispose(): void { this.disposed = true; }
  }
  const diffs: { options: Record<string, unknown>; disposed: boolean; model: unknown; commands: number }[] = [];
  const uri = (s: string) => ({ toString: () => s });
  const monaco = {
    KeyMod: { CtrlCmd: 2048 },
    KeyCode: { KeyS: 49 },
    Range: class {},
    Uri: { from: (o: { path: string }) => uri(o.path), parse: uri },
    editor: {
      EndOfLineSequence: { LF: 0, CRLF: 1 },
      EndOfLinePreference: { TextDefined: 0 },
      setTheme() {},
      getModel: () => null,
      createModel: (v: string, _l: unknown, u: { toString(): string }) => new Model(v, u),
      createDiffEditor: (_el: unknown, options: Record<string, unknown>) => {
        const d = { options: { ...options }, disposed: false, model: null as unknown, commands: 0 };
        diffs.push(d);
        return {
          updateOptions: (o: Record<string, unknown>) => void Object.assign(d.options, o),
          setModel: (m: unknown) => void (d.model = m),
          getModifiedEditor: () => ({ addCommand: () => void d.commands++ }),
          goToDiff() {},
          dispose: () => void (d.disposed = true),
        };
      },
    },
  };
  const fs = {
    stat: async (p: string) => (disk.has(p) ? { kind: 'file', mtimeMs: 1, size: disk.get(p)!.text.length, readonly: disk.get(p)!.readonly } : null),
    readBytes: async (p: string) => {
      const f = disk.get(p);
      if (!f) throw new Error(`ENOENT: ${p}`);
      return new TextEncoder().encode(f.text);
    },
    writeBytes: async (p: string, b: Uint8Array) => void disk.set(p, { text: new TextDecoder().decode(b) }),
    readDir: async () => [],
    watch: async () => () => {},
  };
  return { disk, Model, diffs, monaco, platform: { fs } };
});

vi.mock('@/app/services', () => ({ platform: () => h.platform, platformReady: Promise.resolve(h.platform) }));
vi.mock('../../monaco/loader', () => ({ loadMonaco: async () => h.monaco, getMonaco: () => h.monaco }));
vi.mock('../../monaco/themes', () => ({ themeForApp: () => 'dark' }));
vi.mock('../../monaco/hoverPin', () => ({ pinHoverDelegateFactory() {} }));
vi.mock('../../monaco/persianAwareness', () => ({ persianAwareness: { attach: () => ({ dispose() {} }), has: () => false, onDidChange: () => () => {}, reset() {} } }));

import { disposeDoc, getDocState, listDocs, openDoc } from '../../service/documents';
import type { DiffSide } from '../../service/diffStore';
import { findTabGroups, groupsActions, isPathOpen } from '../../service/groupsStore';
import { DiffView } from '../DiffView';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement;
const flush = (): Promise<void> => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
const left: DiffSide = { label: 'HEAD', text: 'old', path: '/w/a.cs' };
const working: DiffSide = { label: 'Working Tree', text: '', path: '/w/a.cs', workingPath: '/w/a.cs' };

async function mount(right: DiffSide = working): Promise<void> {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(DiffView, { left, right, sideBySide: true, ignoreWhitespace: false })));
  await flush();
}
async function unmount(): Promise<void> {
  await act(async () => root?.unmount());
  root = null;
  await flush();
}
const alive = (): string[] => h.Model.all.filter((m) => !m.disposed).map((m) => m.uri.toString());

beforeEach(() => {
  h.disk.clear();
  h.disk.set('/w/a.cs', { text: 'new' });
  h.Model.all.length = 0;
  h.diffs.length = 0;
});
afterEach(async () => {
  await unmount();
  for (const d of [...listDocs()]) {
    for (const g of findTabGroups(d.path)) groupsActions.closeTab(g, d.path);
    disposeDoc(d.path);
  }
  host?.remove();
});

describe('DiffView: working side that cannot be opened (N-02)', () => {
  it('shows the error in the view and disposes every model and the editor', async () => {
    h.disk.delete('/w/a.cs');
    await mount();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('File not found: /w/a.cs');
    expect(host.textContent).not.toContain('(editable)');
    expect(alive()).toEqual([]);
    expect(h.diffs.every((d) => d.disposed)).toBe(true);
  });

  it('makes a read-only document read-only in the diff', async () => {
    h.disk.set('/w/a.cs', { text: 'new', readonly: true });
    await mount();
    expect(h.diffs[0].options.readOnly).toBe(true);
    expect(h.diffs[0].commands).toBe(0);
    expect(host.textContent).not.toContain('(editable)');
    expect(host.textContent).toContain('(read-only)');
  });

  it('keeps a writable document editable', async () => {
    await openDoc('/w/a.cs');
    await mount();
    expect(h.diffs[0].options.readOnly).toBe(false);
    expect(h.diffs[0].commands).toBe(1);
    expect(host.textContent).toContain('(editable)');
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('DiffView: edits to a file without a tab (N-04)', () => {
  const edit = (): void => (h.diffs[0].model as { modified: InstanceType<typeof h.Model> }).modified.setValue('edited in diff');

  it('opens a tab for the unsaved document when the diff closes', async () => {
    await mount();
    edit();
    expect(isPathOpen('/w/a.cs')).toBe(false);
    await unmount();
    expect(getDocState('/w/a.cs')?.dirty).toBe(true);
    expect(findTabGroups('/w/a.cs')).toHaveLength(1);
    expect(h.disk.get('/w/a.cs')?.text).toBe('new');
  });

  it('opens no tab when nothing was edited', async () => {
    await mount();
    await unmount();
    expect(isPathOpen('/w/a.cs')).toBe(false);
  });
});
