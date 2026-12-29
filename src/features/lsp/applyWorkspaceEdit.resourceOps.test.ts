// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { tree, fs, enc, dec } = vi.hoisted(() => {
type Node = { kind: 'file'; bytes: Uint8Array } | { kind: 'dir' };
const tree = new Map<string, Node>();
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
const below = (p: string) => [...tree.keys()].filter((k) => k.startsWith(`${p}/`));

const fs = {
  stat: async (p: string) => {
    const n = tree.get(p);
    return n ? { path: p, kind: n.kind, size: n.kind === 'file' ? n.bytes.length : 0, mtimeMs: 1 } : null;
  },
  readBytes: async (p: string) => {
    const n = tree.get(p);
    if (n?.kind !== 'file') throw new Error(`ENOENT ${p}`);
    return n.bytes;
  },
  writeBytes: async (p: string, b: Uint8Array) => void tree.set(p, { kind: 'file', bytes: b.slice() }),
  readDir: async (p: string) =>
    [...tree.entries()].filter(([k]) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/')).map(([k, n]) => ({ name: k.slice(p.length + 1), path: k, kind: n.kind, size: n.kind === 'file' ? n.bytes.length : 0, mtimeMs: 1 })),
  mkdir: async (p: string) => {
    for (let d = p; d && d !== '/' && !tree.has(d); d = parentOf(d)) tree.set(d, { kind: 'dir' });
  },
  remove: async (p: string, o?: { recursive?: boolean }) => {
    if (tree.get(p)?.kind === 'dir' && below(p).length && !o?.recursive) throw new Error('not empty');
    for (const k of [p, ...below(p)]) tree.delete(k);
  },
  rename: async (from: string, to: string) => {
    for (const k of [from, ...below(from)]) {
      const n = tree.get(k)!;
      tree.delete(k);
      tree.set(to + k.slice(from.length), n);
    }
  },
};
  return { tree, fs, enc, dec };
});

vi.mock('@/app/services', () => ({ platform: () => ({ fs }), platformReady: Promise.resolve({ fs }) }));
vi.mock('@/features/editor/monaco/loader', () => ({ loadMonaco: async () => ({ editor: { getModel: () => null }, Uri: { parse: (s: string) => s } }) }));
vi.mock('@/features/history/hooks', () => ({ historyHooks: { beforeOperation: async () => undefined } }));
vi.mock('@/features/editor/service/documents', () => ({ disposeDoc: () => undefined, getDoc: () => null, getDocState: () => null, reloadDoc: async () => undefined }));
vi.mock('@/features/editor/service/EditorService', () => ({ EditorService: { closeTab: async () => undefined, openFile: async () => undefined } }));
vi.mock('@/features/editor/service/groupsStore', () => ({ findTabGroups: () => [], isPathOpen: () => false }));
vi.mock('@/features/editor/service/saveService', () => ({ saveDoc: async () => undefined }));
vi.mock('@/state/notifications.store', () => ({ notify: vi.fn() }));

import { applyWorkspaceEdit } from './applyWorkspaceEdit';
import type { WorkspaceEdit } from './types';

const uri = (p: string) => `file://${p}`;
const put = (p: string, s: string) => void tree.set(p, { kind: 'file', bytes: enc(s) });
const text = (p: string) => dec((tree.get(p) as { bytes: Uint8Array }).bytes);
const changes = (...documentChanges: unknown[]) => ({ documentChanges }) as unknown as WorkspaceEdit;

beforeEach(() => {
  tree.clear();
  tree.set('/w', { kind: 'dir' });
});
afterEach(() => vi.clearAllMocks());

describe('create on an existing file (H-05)', () => {
  it('fails and keeps the content when neither overwrite nor ignoreIfExists is set', async () => {
    put('/w/a.cs', 'class A {} // سلام');
    const r = await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/a.cs') }));
    expect(r.applied).toBe(false);
    expect(r.failureReason).toMatch(/already exists/);
    expect(text('/w/a.cs')).toBe('class A {} // سلام');
  });

  it('fails and keeps the content with `options: {}` and with both flags false', async () => {
    put('/w/a.cs', 'keep');
    expect((await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/a.cs'), options: {} }))).applied).toBe(false);
    expect((await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/a.cs'), options: { overwrite: false, ignoreIfExists: false } }))).applied).toBe(false);
    expect(text('/w/a.cs')).toBe('keep');
  });

  it('a failing create rolls back the operations that came before it', async () => {
    put('/w/a.cs', 'keep');
    const r = await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/new.cs') }, { kind: 'create', uri: uri('/w/a.cs') }));
    expect(r.applied).toBe(false);
    expect(tree.has('/w/new.cs')).toBe(false);
    expect(text('/w/a.cs')).toBe('keep');
  });

  it('ignoreIfExists skips the operation and leaves the file alone', async () => {
    put('/w/a.cs', 'keep');
    const r = await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/a.cs'), options: { ignoreIfExists: true } }));
    expect(r.applied).toBe(true);
    expect(text('/w/a.cs')).toBe('keep');
  });

  it('overwrite empties the file and Undo brings the old bytes back', async () => {
    put('/w/a.cs', 'سلام');
    const r = await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/a.cs'), options: { overwrite: true } }));
    expect(r.applied).toBe(true);
    expect(text('/w/a.cs')).toBe('');
    await r.undo!();
    expect(text('/w/a.cs')).toBe('سلام');
  });

  it('overwrite wins over ignoreIfExists', async () => {
    put('/w/a.cs', 'old');
    const r = await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/a.cs'), options: { overwrite: true, ignoreIfExists: true } }));
    expect(r.applied).toBe(true);
    expect(text('/w/a.cs')).toBe('');
  });

  it('Undo of an overwrite does not clobber text written afterwards', async () => {
    put('/w/a.cs', 'old');
    const r = await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/a.cs'), options: { overwrite: true } }));
    put('/w/a.cs', 'typed later');
    await r.undo!();
    expect(text('/w/a.cs')).toBe('typed later');
  });

  it('creating a new file still works and Undo removes it', async () => {
    const r = await applyWorkspaceEdit(changes({ kind: 'create', uri: uri('/w/sub/n.cs') }));
    expect(r.applied).toBe(true);
    expect(text('/w/sub/n.cs')).toBe('');
    await r.undo!();
    expect(tree.has('/w/sub/n.cs')).toBe(false);
  });
});

describe('rename with overwrite keeps the replaced file for Undo (H-05)', () => {
  it('Undo restores both files', async () => {
    put('/w/a.cs', 'AAA');
    put('/w/b.cs', 'BBB');
    const r = await applyWorkspaceEdit(changes({ kind: 'rename', oldUri: uri('/w/a.cs'), newUri: uri('/w/b.cs'), options: { overwrite: true } }));
    expect(r.applied).toBe(true);
    expect(tree.has('/w/a.cs')).toBe(false);
    expect(text('/w/b.cs')).toBe('AAA');
    await r.undo!();
    expect(text('/w/a.cs')).toBe('AAA');
    expect(text('/w/b.cs')).toBe('BBB');
  });

  it('without overwrite it still fails', async () => {
    put('/w/a.cs', 'AAA');
    put('/w/b.cs', 'BBB');
    const r = await applyWorkspaceEdit(changes({ kind: 'rename', oldUri: uri('/w/a.cs'), newUri: uri('/w/b.cs') }));
    expect(r.applied).toBe(false);
    expect(text('/w/b.cs')).toBe('BBB');
  });
});

describe('delete keeps the content for Undo (H-05)', () => {
  it('Undo restores a deleted folder with nested and Persian-named files', async () => {
    tree.set('/w/dir', { kind: 'dir' });
    tree.set('/w/dir/empty', { kind: 'dir' });
    tree.set('/w/dir/sub', { kind: 'dir' });
    put('/w/dir/x.cs', 'X');
    put('/w/dir/sub/فایل.cs', 'سلام');
    const r = await applyWorkspaceEdit(changes({ kind: 'delete', uri: uri('/w/dir'), options: { recursive: true } }));
    expect(r.applied).toBe(true);
    expect(tree.has('/w/dir')).toBe(false);
    await r.undo!();
    expect(text('/w/dir/x.cs')).toBe('X');
    expect(text('/w/dir/sub/فایل.cs')).toBe('سلام');
    expect(tree.get('/w/dir/empty')).toEqual({ kind: 'dir' });
  });

  it('Undo restores a deleted file', async () => {
    put('/w/a.cs', 'AAA');
    const r = await applyWorkspaceEdit(changes({ kind: 'delete', uri: uri('/w/a.cs') }));
    await r.undo!();
    expect(text('/w/a.cs')).toBe('AAA');
  });

  it('a folder too large to keep for Undo is refused and nothing is deleted', async () => {
    tree.set('/w/big', { kind: 'dir' });
    tree.set('/w/big/blob.bin', { kind: 'file', bytes: new Uint8Array(1) });
    const orig = fs.stat;
    fs.stat = async (p: string) => (p === '/w/big/blob.bin' ? { path: p, kind: 'file' as const, size: 65 * 1024 * 1024, mtimeMs: 1 } : orig(p) as never);
    try {
      const r = await applyWorkspaceEdit(changes({ kind: 'delete', uri: uri('/w/big'), options: { recursive: true } }));
      expect(r.applied).toBe(false);
      expect(tree.has('/w/big/blob.bin')).toBe(true);
    } finally {
      fs.stat = orig;
    }
  });
});
