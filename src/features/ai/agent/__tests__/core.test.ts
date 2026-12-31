import { describe, expect, it } from 'vitest';
import { applyEdits } from '../../edits';
import { accept, changeFile, CONFLICT, contentWith, reject, revert, type ChangeIo, type ChangeSet, type FileOp } from '../changes';
import { compose, diffHunks, toTextEdits } from '../diff';
import { guardPath, lexicalPath, type GuardHost } from '../guard';
import { parseEdits, proseOf, replaceBlock } from '../textEdits';

export function memoryIo(files: Record<string, string>) {
  const applied: FileOp[][] = [];
  const io: ChangeIo = {
    read: async (p) => files[p] ?? null,
    apply: async (ops) => {
      applied.push(ops);
      for (const o of ops) { if (o.after === null) delete files[o.path]; else files[o.path] = o.after; }
    },
  };
  return { io, files, applied };
}

const BASE = 'a\nb\nc\nd\ne\nf\ng\nh\n';
const NEXT = 'a\nB\nc\nd\ne\nf\nG\nG2\nh\n';
const set = (...f: ChangeSet['files']): ChangeSet => ({ files: f, round: 0 });

describe('diff', () => {
  it('composes every subset and converts to edits (random texts)', () => {
    let seed = 7;
    const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const text = () => Array.from({ length: rnd(12) }, () => 'abc'[rnd(3)]).join('\n') + (rnd(2) ? '\n' : '');
    for (let i = 0; i < 1500; i++) {
      const a = text();
      const b = text();
      const h = diffHunks(a, b);
      expect(compose(a, h, () => true)).toBe(b);
      expect(compose(a, h, () => false)).toBe(a);
      expect(applyEdits(a, toTextEdits('f', a, b))).toBe(b);
    }
  });
});

describe('change set', () => {
  it('applies per hunk and reverts the turn', async () => {
    const m = memoryIo({ 'a.cs': BASE });
    let s = set(changeFile('a.cs', BASE, NEXT), changeFile('new.cs', null, 'x\n'));
    expect(s.files[0]!.states).toHaveLength(2);
    s = await accept(s, m.io, { path: 'a.cs', hunk: 1 });
    expect(m.files['a.cs']).toBe('a\nb\nc\nd\ne\nf\nG\nG2\nh\n');
    s = await accept(s, m.io);
    expect(m.files).toEqual({ 'a.cs': NEXT, 'new.cs': 'x\n' });
    expect(m.applied).toHaveLength(2); // one write (undo step) per action, across files
    s = await revert(s, m.io);
    expect(m.files).toEqual({ 'a.cs': BASE });
    expect(s.files[0]!.states).toEqual(['reverted', 'reverted']);
  });

  it('rejects without writing', async () => {
    const m = memoryIo({ 'a.cs': BASE });
    let s = reject(set(changeFile('a.cs', BASE, NEXT)), { path: 'a.cs', hunk: 0 });
    s = await accept(s, m.io);
    expect(contentWith(s.files[0]!, s.files[0]!.states)).toBe(m.files['a.cs']);
    expect(m.files['a.cs']).not.toContain('B\n');
  });

  it('never writes over a file changed after the proposal', async () => {
    const m = memoryIo({ 'a.cs': BASE, 'b.cs': BASE });
    let s = set(changeFile('a.cs', BASE, NEXT), changeFile('b.cs', BASE, NEXT));
    m.files['a.cs'] = `${BASE}user\n`;
    s = await accept(s, m.io);
    expect(m.files['a.cs']).toBe(`${BASE}user\n`);
    expect(m.files['b.cs']).toBe(NEXT);
    expect(s.files[0]!.conflict).toBe(CONFLICT);
    m.files['b.cs'] = 'mine';
    s = await revert(s, m.io);
    expect(m.files['b.cs']).toBe('mine');
    expect(s.files[1]!.conflict).toBe(CONFLICT);
  });

  it('does not overwrite a file that appeared, and treats Ctrl+Z as pending again', async () => {
    const m = memoryIo({ 'n.cs': 'theirs', 'a.cs': BASE });
    let s = await accept(set(changeFile('n.cs', null, 'x'), changeFile('a.cs', BASE, NEXT)), m.io);
    expect(m.files['n.cs']).toBe('theirs');
    m.files['a.cs'] = BASE; // undone in the editor
    s = await accept(s, m.io, { path: 'a.cs', hunk: 0 });
    expect(m.files['a.cs']).toBe(BASE); // still marked accepted: nothing to do
    s = await revert(s, m.io);
    expect(s.files[1]!.states).toEqual(['pending', 'pending']);
  });
});

describe('text edit format', () => {
  const answer = 'Sure.\n\nFILE: src/A.cs\n```csharp\n<<<<<<< SEARCH\nint x = 1;\n=======\nint x = 2;\n>>>>>>> REPLACE\n```\n\nNEW FILE: src/B.cs\n```\nclass B {}\n```\nDone.';
  it('parses edits and new files', () => {
    const p = parseEdits(answer);
    expect(p.errors).toEqual([]);
    expect(p.ops).toEqual([{ kind: 'edit', path: 'src/A.cs', search: 'int x = 1;', replace: 'int x = 2;' }, { kind: 'create', path: 'src/B.cs', content: 'class B {}\n' }]);
    expect(proseOf(answer)).toBe('Sure.\n\nDone.');
  });
  it('reports broken output instead of guessing', () => {
    expect(parseEdits('FILE: a.cs\n<<<<<<< SEARCH\nx\n=======\ny').errors[0]).toMatch(/incomplete/);
    expect(parseEdits('<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE').errors[0]).toMatch(/no file path/);
    expect(parseEdits('NEW FILE: a.cs\n```\nclass').errors[0]).toMatch(/cut off/);
    expect(parseEdits('<<<<<<<\n>>>>>>>\n}{').ops).toEqual([]);
  });
  it('matches exactly one place, adjusting lost indentation', () => {
    expect(replaceBlock('{\n    a();\n    b();\n}', 'a();\nb();', 'a();\n  c();')).toEqual({ text: '{\n    a();\n      c();\n}' });
    expect(replaceBlock('x\ny\nx', 'x', 'z')).toEqual({ error: expect.stringContaining('2 places') });
    expect(replaceBlock('x', 'q', 'z')).toEqual({ error: expect.stringContaining('not found') });
    expect(replaceBlock('x', '  \n', 'z')).toHaveProperty('error');
  });
});

describe('workspace guard', () => {
  const root = 'C:/work/app';
  it('refuses anything outside or private', () => {
    for (const bad of ['../x', 'a/../../x', 'C:/Windows/x', 'D:\\x', '/etc/passwd', '\\\\server\\share\\x', 'a.cs:stream', 'dir./x', 'nul', '.git/config', 'x/.env', 'data/secrets/a.key', '~/x', ''])
      expect(() => lexicalPath(bad, root), bad).toThrow();
    expect(() => lexicalPath('bin/a.dll', root, true)).toThrow();
    expect(lexicalPath('C:\\work\\app\\src\\a.cs', root)).toBe('src/a.cs');
    expect(() => lexicalPath('a', undefined)).toThrow();
  });
  it('checks where links really lead and honours .aiignore', async () => {
    const host: GuardHost = {
      root: () => root,
      realPath: async (p) => (p.startsWith('out/') ? null : p === 'link.txt' ? '.env' : p),
      aiIgnore: async () => (p) => p.startsWith('private/'),
    };
    await expect(guardPath(host, 'out/a.cs')).rejects.toThrow(/outside/);
    await expect(guardPath(host, 'link.txt')).rejects.toThrow(/secrets/);
    await expect(guardPath(host, 'private/a.cs')).rejects.toThrow(/aiignore/);
    await expect(guardPath(host, './src/a.cs', true)).resolves.toBe('src/a.cs');
  });
});
