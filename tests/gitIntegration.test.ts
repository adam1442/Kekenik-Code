/** The CLI Git service against a real `git` binary (throw-away repositories in the OS temp dir). */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/app/services', () => {
  const platform = {
    process: {
      spawn: async (o: { command: string; args: string[]; cwd?: string; env?: Record<string, string> }) => {
        const child = spawn(o.command, o.args, { cwd: o.cwd, env: { ...process.env, ...o.env } });
        const exited = new Promise<number | null>((res) => child.on('close', res));
        return {
          exited,
          kill: async () => void child.kill(),
          onStdout: (cb: (c: Uint8Array) => void) => void child.stdout.on('data', cb),
          onStderr: (cb: (c: Uint8Array) => void) => void child.stderr.on('data', cb),
        };
      },
    },
    fs: {
      readBytes: async (p: string) => new Uint8Array(fs.readFileSync(p)),
      writeBytes: async (p: string, d: Uint8Array) => fs.writeFileSync(p, d),
      stat: async (p: string) => (fs.existsSync(p) ? { kind: fs.statSync(p).isDirectory() ? 'dir' : 'file' } : null),
      mkdir: async (p: string) => void fs.mkdirSync(p, { recursive: true }),
      remove: async (p: string) => fs.rmSync(p, { force: true }),
    },
  };
  return { platform: () => platform, platformReady: Promise.resolve(platform) };
});

import { CliGitService } from '@/features/git/cli/CliGitService';
import { chunkPaths } from '@/features/git/cli/pathspec';
import { mapBlame, revertEdit, UNCOMMITTED } from '@/features/git/editor/bufferMap';
import { lineDiff } from '@/features/git/editor/lineDiff';
import { buildHunkPatch, listHunks } from '@/features/git/hunks';
import { exactText } from '@/features/git/patch';
import { retryCommand } from '@/features/git/utils';

const svc = new CliGitService();
let dir = '';
const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
const write = (p: string, s: string): void => fs.writeFileSync(path.join(dir, p), s);
const read = (p: string): string => fs.readFileSync(path.join(dir, p), 'utf8');
const porcelain = (): string[] => git('status', '--porcelain').split('\n').filter(Boolean).sort();
const commit = (paths: string[], extra: Partial<{ keepIndex: string[]; amend: boolean; includeAll: boolean; message: string }> = {}) =>
  svc.exec(dir, { t: 'commit', message: 'change', paths, ...extra });
const headFiles = (): string[] => git('show', '--name-status', '--no-renames', '--format=', 'HEAD').split('\n').filter(Boolean).sort();
const tenLines = (edit: Record<number, string> = {}): string => Array.from({ length: 20 }, (_, i) => edit[i] ?? `line ${i}`).join('\n') + '\n';

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kk-git-')));
  git('init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@t'], ['core.autocrlf', 'false']] as const) git('config', k, v);
  write('a.txt', tenLines());
  write('b.txt', 'b\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('commit', () => {
  it('commits a staged rename and a `git rm` deletion', async () => {
    git('mv', 'a.txt', 'c.txt');
    git('rm', '-q', 'b.txt');
    await commit(['c.txt', 'a.txt', 'b.txt']);
    expect(headFiles()).toEqual(['A\tc.txt', 'D\ta.txt', 'D\tb.txt']);
    expect(porcelain()).toEqual([]);
  });

  it('keeps an unselected staged file staged', async () => {
    write('a.txt', 'A\n');
    write('b.txt', 'B\n');
    git('add', '-A');
    await commit(['a.txt']);
    expect(headFiles()).toEqual(['M\ta.txt']);
    expect(porcelain()).toEqual(['M  b.txt']);
  });

  it('commits only the staged hunk of a partially staged file, keeping others staged', async () => {
    const work = tenLines({ 1: 'FIRST', 18: 'LAST' });
    write('a.txt', work);
    write('b.txt', 'B\n');
    git('add', 'b.txt');
    const hunks = listHunks(tenLines(), work);
    await svc.exec(dir, { t: 'applyPatch', cached: true, patch: buildHunkPatch('a.txt', tenLines(), work, hunks, new Set([0])) });
    await commit(['a.txt'], { keepIndex: ['a.txt'] });
    expect(git('show', 'HEAD:a.txt')).toBe(tenLines({ 1: 'FIRST' }));
    expect(read('a.txt')).toBe(work);
    expect(porcelain()).toEqual([' M a.txt', 'M  b.txt']);
  });

  it('amending only the message leaves unchecked staged files alone', async () => {
    write('b.txt', 'B\n');
    git('add', 'b.txt');
    await commit([], { amend: true, message: 'reworded' });
    expect(git('log', '-1', '--format=%s').trim()).toBe('reworded');
    expect(porcelain()).toEqual(['M  b.txt']);
  });
});

describe('paths are literal', () => {
  it('unstages, removes untracked files and commits a staged rename next to an unselected file', async () => {
    write('new [x].txt', 'n\n');
    await svc.exec(dir, { t: 'stage', paths: ['new [x].txt'] });
    await svc.exec(dir, { t: 'unstage', paths: ['new [x].txt'] });
    expect(porcelain()).toEqual(['?? "new [x].txt"']);
    await svc.exec(dir, { t: 'discard', tracked: [], untracked: ['new [x].txt'] });
    expect(porcelain()).toEqual([]);
    git('mv', 'a.txt', 'c.txt');
    write('b.txt', 'B\n');
    git('add', 'b.txt');
    await commit(['c.txt', 'a.txt']);
    expect(headFiles()).toEqual(['A\tc.txt', 'D\ta.txt']);
    expect(porcelain()).toEqual(['M  b.txt']);
  });

  it('rolling back `a[1]` does not touch `a1`', async () => {
    write('a[1]', 'x\n');
    write('a1', 'x\n');
    git('add', '-A');
    git('commit', '-qm', 'two');
    write('a[1]', 'changed\n');
    write('a1', 'precious\n');
    await svc.exec(dir, { t: 'discard', tracked: ['a[1]'], untracked: [] });
    expect(read('a[1]')).toBe('x\n');
    expect(read('a1')).toBe('precious\n');
  });

  it('handles lists longer than a Windows command line', async () => {
    const names = Array.from({ length: 400 }, (_, i) => `file-with-a-rather-long-name-${i}.txt`);
    for (const n of names) write(n, 'n\n');
    expect(chunkPaths(names).length).toBeGreaterThan(1);
    await commit(names);
    expect(porcelain()).toEqual([]);
  });
});

describe('conflicts', () => {
  const conflict = async (): Promise<boolean | undefined> => {
    git('checkout', '-q', '-b', 'other');
    git('rm', '-q', 'b.txt');
    git('commit', '-qm', 'delete');
    git('checkout', '-q', 'main');
    write('b.txt', 'mine\n');
    git('commit', '-qam', 'edit');
    return (await svc.exec(dir, { t: 'merge', ref: 'other' })).conflicts;
  };

  it('accepting the side that deleted the file deletes it', async () => {
    expect(await conflict()).toBe(true);
    await svc.exec(dir, { t: 'resolve', path: 'b.txt', side: 'theirs' });
    await svc.exec(dir, { t: 'stage', paths: ['b.txt'] });
    expect(fs.existsSync(path.join(dir, 'b.txt'))).toBe(false);
    expect((await svc.opState(dir)).conflicts).toBe(0);
  });

  it('a failure that merely mentions "conflict" is an error', async () => {
    await expect(svc.exec(dir, { t: 'merge', ref: 'no-such-conflict' })).rejects.toThrow();
  });
});

describe('push', () => {
  it('pushes the current branch to a differently named remote branch', async () => {
    const remote = `${dir}-remote.git`;
    execFileSync('git', ['init', '-q', '--bare', remote]);
    git('remote', 'add', 'origin', remote);
    git('push', '-q', 'origin', 'main');
    git('checkout', '-q', '-b', 'topic');
    write('b.txt', 'topic\n');
    git('commit', '-qam', 'topic');
    expect((await svc.outgoing(dir)).map((c) => c.subject)).toEqual(['topic']); // no upstream yet
    await svc.exec(dir, { t: 'push', remote: 'origin', branch: 'review', source: 'topic' });
    expect(git('ls-remote', 'origin', 'refs/heads/review').split('\t')[0]).toBe(git('rev-parse', 'topic').trim());
    fs.rmSync(remote, { recursive: true, force: true });
  });
});

describe('hunk staging with CRLF working copy and a BOM', () => {
  it('stages one hunk without rewriting line endings', async () => {
    git('config', 'core.autocrlf', 'true');
    const lf = '\ufeff' + tenLines();
    write('a b.cs', lf.replace(/\n/g, '\r\n'));
    git('add', '-A');
    git('commit', '-qm', 'bom');
    write('a b.cs', ('\ufeff' + tenLines({ 0: 'HEAD', 15: 'TAIL' })).replace(/\n/g, '\r\n'));
    const base = exactText((await svc.readFile(dir, ':', 'a b.cs'))!)!;
    const work = exactText((await svc.readClean(dir, 'a b.cs'))!)!;
    const hunks = listHunks(base, work);
    expect(hunks).toHaveLength(2);
    await svc.exec(dir, { t: 'applyPatch', cached: true, patch: buildHunkPatch('a b.cs', base, work, hunks, new Set([0])) });
    expect(git('show', ':a b.cs')).toBe('\ufeff' + tenLines({ 0: 'HEAD' }));
  });

  it('refuses content a text patch would corrupt', () => {
    expect(exactText(new Uint8Array([0xff, 0x41]))).toBeUndefined();
    expect(exactText(new Uint8Array([0x41, 0]))).toBeUndefined();
  });
});

describe('editor mapping', () => {
  const apply = (lines: string[], e: ReturnType<typeof revertEdit>): string => {
    const offset = (line: number, col: number): number => lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + col - 1;
    const s = lines.join('\n');
    return s.slice(0, offset(e.startLineNumber, e.startColumn)) + e.text + s.slice(offset(e.endLineNumber, e.endColumn));
  };
  const trimmed = (l: string[]): string[] => (l[l.length - 1] === '' ? l.slice(0, -1) : l);

  it('rolls back every shape of change, including at the end of a file without a final newline', () => {
    const texts = ['a', 'a\n', 'a\nb\nc', 'a\nb\nc\n', 'a\nb', 'x\nb\nc', 'b\nc', 'a\nc\n', 'a\nb\nc\nd\ne', 'z\na\nb', 'a\n\n'];
    for (const before of texts) {
      for (const after of texts) {
        if (before.endsWith('\n') !== after.endsWith('\n')) continue;
        const head = trimmed(before.split('\n'));
        let lines = after.split('\n');
        for (const h of lineDiff(head, trimmed(lines)).reverse()) lines = apply(lines, revertEdit(lines, head, h, '\n')).split('\n');
        expect(lines.join('\n'), JSON.stringify({ before, after })).toBe(before);
      }
    }
  });

  it('keeps authorship on moved lines and marks edited ones as uncommitted', () => {
    const blame = [undefined, ...['ann', 'bob'].map((author, i) => ({ line: i + 1, hash: author, author, time: 1, summary: '' }))] as Parameters<typeof mapBlame>[0];
    const out = mapBlame(blame, ['one', 'two'], ['new', 'one', 'TWO']);
    expect(out.slice(1).map((b) => b.hash)).toEqual([UNCOMMITTED, 'ann', UNCOMMITTED]);
  });
});

describe('retry in terminal', () => {
  it('is offered only for commands no shell would reinterpret', () => {
    expect(retryCommand('git push --progress origin ویژگی/می‌شود')).toBe('git push --progress origin ویژگی/می‌شود');
    for (const name of ['$(calc)', 'a&calc', 'a;b', 'a|b', "a'b", 'a`b']) expect(retryCommand(`git push origin ${name}`)).toBeNull();
  });
});
