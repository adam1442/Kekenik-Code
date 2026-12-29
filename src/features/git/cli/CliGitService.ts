import { platform } from '@/app/services';
import { dirname, join, normalize } from '@/platform/path';
import { parseBlame } from '../parsers/blame';
import { mergeNumstat, parseConfigValue, parseNameStatus, parseNulList, parseNumstat, parseProgress, looksLikeAuthFailure } from '../parsers/diff';
import { DETAILS_FORMAT, LOG_FORMAT, parseDetails, parseLog } from '../parsers/log';
import { parseRefs, parseRemotes, parseStashList, REF_FORMAT, STASH_FORMAT } from '../parsers/refs';
import { parseStatusV2 } from '../parsers/status';
import {
  GitError,
  type BlameLine, type Cancellable, type ChangedFile, type CloneOptions, type CommitDetails, type CommitInfo, type GitOp, type GitService,
  type LogQuery, type OpResult, type OpState, type RefsResult, type RemoteInfo, type StashEntry, type StatusResult,
} from '../types';
import { planOp } from './ops';
import { chunkPaths, literal, MAX_ARG_CHARS } from './pathspec';
import { decodeUtf8, gitRun, gitText } from './runner';

const enc = new TextEncoder();
const gitDirs = new Map<string, string>();
const remoteNames = new Map<string, string[]>();

async function gitDir(root: string): Promise<string> {
  const c = gitDirs.get(root);
  if (c) return c;
  const d = normalize((await gitText(root, ['rev-parse', '--absolute-git-dir'], { quiet: true })).trim());
  gitDirs.set(root, d);
  return d;
}

async function remotesOf(root: string): Promise<string[]> {
  const c = remoteNames.get(root);
  if (c) return c;
  const names = (await gitText(root, ['remote'], { quiet: true, ok: [0, 128] }).catch(() => '')).split(/\r?\n/).filter(Boolean);
  remoteNames.set(root, names);
  return names;
}

/** Writes a message to a file inside .git and returns its path (UTF-8 without BOM; avoids stdin/quoting issues for Persian text). */
async function messageFile(root: string, text: string): Promise<string> {
  const p = join(await gitDir(root), 'KEKENIK_MSG');
  await platform().fs.writeBytes(p, enc.encode(text.endsWith('\n') ? text : `${text}\n`));
  return p;
}

const unique = (a: string[]): string[] => [...new Set(a)];

function logArgs(q: LogQuery): string[] {
  const a = ['log', `--format=${LOG_FORMAT}`, '--topo-order', `--max-count=${q.limit}`, `--skip=${q.skip}`];
  if (q.all) a.push('--all');
  if (q.author) a.push(`--author=${q.author}`);
  if (q.since) a.push(`--since=${q.since}`);
  if (q.until) a.push(`--until=${q.until}`);
  if (q.text) a.push('--regexp-ignore-case', '--fixed-strings', `--grep=${q.text}`);
  if (q.follow && q.path) a.push('--follow');
  if (q.lines) a.push('-s', `-L${q.lines.start},${q.lines.end}:${q.lines.path}`);
  if (q.rev && !q.all) a.push(q.rev);
  if (q.path && !q.lines) a.push('--', q.path);
  return a;
}

export class CliGitService implements GitService {

  async discoverRoots(dir: string): Promise<string[]> {
    const roots: string[] = [];
    try {
      const top = normalize((await gitText(dir, ['rev-parse', '--show-toplevel'], { quiet: true })).trim());
      roots.push(top);
      const mods = await gitText(top, ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$'], { quiet: true, ok: [0, 1, 128] }).catch(() => '');
      for (const line of mods.split(/\r?\n/)) {
        const p = line.split(' ').slice(1).join(' ');
        if (!p) continue;
        const abs = join(top, p);
        if (await platform().fs.stat(join(abs, '.git'))) roots.push(abs);
      }
    } catch {
      /* not a repository */
    }
    return roots;
  }

  async init(dir: string, o?: { branch?: string; gitignore?: string }): Promise<void> {
    await platform().fs.mkdir(dir, true);
    await gitText(dir, ['init', ...(o?.branch ? ['-b', o.branch] : [])], { write: true });
    if (o?.gitignore) await platform().fs.writeBytes(join(dir, '.gitignore'), enc.encode(o.gitignore));
  }

  async clone(url: string, dir: string, o: CloneOptions = {}): Promise<void> {
    const parent = dirname(dir);
    await platform().fs.mkdir(parent, true);
    const args = ['clone', '--progress', ...(o.branch ? ['--branch', o.branch] : []), ...(o.depth ? ['--depth', String(o.depth)] : []), '--', url, dir];
    const r = await gitRun(parent, args, {
      write: true, timeoutMs: 3_600_000, token: o.token,
      onStderr: (t) => {
        const p = parseProgress(t);
        if (p) o.onProgress?.(p);
      },
    });
    if (r.code !== 0) throw new GitError(r.stderr.trim().split('\n').slice(-2).join('\n') || 'clone failed', r.stderr, r.code, looksLikeAuthFailure(r.stderr), 'git clone');
  }

  async status(root: string, o: { untracked: boolean; token?: Cancellable; cap: number }): Promise<StatusResult> {
    const t0 = performance.now();
    const out = await gitText(root, ['status', '--porcelain=v2', '--branch', '-z', `--untracked-files=${o.untracked ? 'all' : 'no'}`], { quiet: true, token: o.token, timeoutMs: 60_000 });
    const parsed = parseStatusV2(out);
    const total = parsed.changes.length;
    return { ...parsed, changes: total > o.cap ? parsed.changes.slice(0, o.cap) : parsed.changes, truncated: total > o.cap, totalCount: total, elapsedMs: Math.round(performance.now() - t0), untrackedHidden: !o.untracked };
  }

  async opState(root: string): Promise<OpState> {
    const gd = await gitDir(root);
    const fs = platform().fs;
    const has = async (n: string): Promise<boolean> => !!(await fs.stat(join(gd, n)));
    let kind: OpState['kind'] = null;
    if (await has('MERGE_HEAD')) kind = 'merge';
    else if ((await has('rebase-merge')) || (await has('rebase-apply'))) kind = 'rebase';
    else if (await has('CHERRY_PICK_HEAD')) kind = 'cherry-pick';
    else if (await has('REVERT_HEAD')) kind = 'revert';
    let conflicts = 0;
    if (kind) conflicts = parseNulList(await gitText(root, ['diff', '--name-only', '--diff-filter=U', '-z'], { quiet: true })).length;
    return { kind, conflicts };
  }

  async log(root: string, q: LogQuery, token?: Cancellable): Promise<CommitInfo[]> {
    const out = await gitText(root, logArgs(q), { token, ok: [0, 128], timeoutMs: 120_000 });
    return parseLog(out, await remotesOf(root));
  }

  async details(root: string, hash: string, token?: Cancellable): Promise<CommitDetails> {
    const [head, names, nums] = await Promise.all([
      gitText(root, ['show', '-s', `--format=${DETAILS_FORMAT}`, hash], { token }),
      gitText(root, ['diff-tree', '-r', '-z', '-M', '--root', '--no-commit-id', '--name-status', '-m', '--first-parent', hash], { token }),
      gitText(root, ['diff-tree', '-r', '-z', '-M', '--root', '--no-commit-id', '--numstat', '-m', '--first-parent', hash], { token }),
    ]);
    const d = parseDetails(head, await remotesOf(root));
    if (!d) throw new GitError('Cannot parse commit details', '', 0);
    return { commit: d.commit, committer: d.committer, committerEmail: d.committerEmail, committerTime: d.committerTime, files: mergeNumstat(parseNameStatus(names), parseNumstat(nums)) };
  }

  async refs(root: string): Promise<RefsResult> {
    return parseRefs(await gitText(root, ['for-each-ref', `--format=${REF_FORMAT}`, 'refs/heads', 'refs/remotes', 'refs/tags'], { quiet: true }));
  }

  async remotes(root: string): Promise<RemoteInfo[]> {
    const r = parseRemotes(await gitText(root, ['remote', '-v'], { quiet: true }));
    remoteNames.set(root, r.map((x) => x.name));
    return r;
  }

  async stashes(root: string): Promise<StashEntry[]> {
    return parseStashList(await gitText(root, ['stash', 'list', `--format=${STASH_FORMAT}`], { quiet: true }));
  }

  async readFile(root: string, rev: string, path: string): Promise<Uint8Array | null> {
    const r = await gitRun(root, ['show', `${rev === ':' ? ':' : `${rev}:`}${path}`], { quiet: true, maxBytes: 100 * 1024 * 1024 });
    return r.code === 0 ? r.stdout : null;
  }

  async readClean(root: string, path: string): Promise<Uint8Array | null> {
    if (!(await platform().fs.stat(join(root, path)))) return null;
    const oid = (await gitText(root, ['hash-object', '-w', '--', path], { quiet: true })).trim();
    const r = await gitRun(root, ['cat-file', 'blob', oid], { quiet: true, maxBytes: 100 * 1024 * 1024 });
    return r.code === 0 ? r.stdout : null;
  }

  /** Blame of the committed version; callers map it onto the live editor buffer. */
  async blame(root: string, path: string, token?: Cancellable): Promise<BlameLine[]> {
    return parseBlame(await gitText(root, ['blame', '--incremental', '-w', 'HEAD', '--', path], { quiet: true, token, timeoutMs: 120_000 }));
  }

  async diffFiles(root: string, a: string, b: string | null, path?: string): Promise<ChangedFile[]> {
    const tail = [a, ...(b ? [b] : []), ...(path ? ['--', path] : [])];
    const [names, nums] = await Promise.all([
      gitText(root, ['diff', '--name-status', '-z', '-M', ...tail], { quiet: true }),
      gitText(root, ['diff', '--numstat', '-z', '-M', ...tail], { quiet: true }),
    ]);
    return mergeNumstat(parseNameStatus(names), parseNumstat(nums));
  }

  async outgoing(root: string): Promise<CommitInfo[]> {
    const base = ['log', `--format=${LOG_FORMAT}`, '--topo-order', '--max-count=500'];
    let r = await gitRun(root, [...base, '@{u}..HEAD'], { quiet: true });
    // No upstream yet (first push of a branch): everything no remote has.
    if (r.code !== 0) r = await gitRun(root, [...base, 'HEAD', '--not', '--remotes'], { quiet: true });
    return r.code === 0 ? parseLog(decodeUtf8(r.stdout), await remotesOf(root)) : [];
  }

  async getConfig(root: string, key: string): Promise<string | null> {
    return parseConfigValue(await gitText(root, ['config', '--get', key], { quiet: true, ok: [0, 1] }));
  }

  async setConfig(root: string, key: string, value: string, global: boolean): Promise<void> {
    await gitText(root, ['config', ...(global ? ['--global'] : []), key, value], { write: true });
  }

  async headHash(root: string): Promise<string | null> {
    const r = await gitRun(root, ['rev-parse', '--verify', '-q', 'HEAD'], { quiet: true });
    return r.code === 0 ? decodeUtf8(r.stdout).trim() : null;
  }

  async exec(root: string, op: GitOp, token?: Cancellable): Promise<OpResult> {
    switch (op.t) {
      case 'stage': {
        const paths = await this.addable(root, op.paths);
        if (paths.length > 0) await this.withPaths(root, ['add', '-A'], paths, token);
        return { stdout: '', stderr: '' };
      }
      case 'unstage':
        return this.withPaths(root, ['reset', '-q'], op.paths, token);
      case 'discard': {
        if (op.tracked.length > 0) await this.withPaths(root, ['checkout', 'HEAD'], op.tracked, token);
        for (const group of chunkPaths(op.untracked)) await this.simple(root, ['clean', '-f', '-q', '--', ...group.map(literal)], token);
        return { stdout: '', stderr: '' };
      }
      case 'resolve': {
        const r = await gitRun(root, ['checkout', `--${op.side}`, '--', literal(op.path)], { write: true, token });
        if (r.code === 0) return { stdout: decodeUtf8(r.stdout), stderr: r.stderr };
        // The chosen side deleted the file (modify/delete conflict): accepting it means deleting.
        if (/does not have (our|their) version/.test(r.stderr)) return this.simple(root, ['rm', '-f', '-q', '--', literal(op.path)], token);
        throw new GitError(r.stderr.trim(), r.stderr, r.code);
      }
      case 'ignore': {
        const p = join(root, '.gitignore');
        const old = (await platform().fs.stat(p)) ? decodeUtf8(await platform().fs.readBytes(p)) : '';
        const line = `/${op.path.replace(/^\/+/, '')}`;
        if (!old.split(/\r?\n/).includes(line)) await platform().fs.writeBytes(p, enc.encode(`${old}${old && !old.endsWith('\n') ? '\n' : ''}${line}\n`));
        return { stdout: '', stderr: '' };
      }
      case 'applyPatch': {
        const file = join(await gitDir(root), 'KEKENIK_PATCH');
        await platform().fs.writeBytes(file, enc.encode(op.patch));
        return this.simple(root, ['apply', '--cached', '--recount', '--whitespace=nowarn', file], token);
      }
      case 'commit':
        return this.commit(root, op, token);
      case 'tagCreate': {
        if (op.message) return this.simple(root, ['tag', '-a', '-F', await messageFile(root, op.message), op.name, op.rev], token);
        return this.simple(root, ['tag', op.name, op.rev], token);
      }
      default: {
        const plan = planOp(op);
        if (!plan) throw new GitError(`Unsupported operation ${op.t}`, '', null);
        const r = await gitRun(root, plan.args, { write: true, token, timeoutMs: plan.timeoutMs ?? (plan.network ? 900_000 : 180_000) });
        const stdout = decodeUtf8(r.stdout);
        if (r.code === 0) return { stdout, stderr: r.stderr };
        // Ask the index instead of grepping the output: a branch called "conflict-fix" is not a conflict.
        if (plan.mergeLike && (await this.unmerged(root)).length > 0) return { stdout, stderr: r.stderr, conflicts: true };
        throw new GitError(r.stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n') || stdout.trim() || `git exited with ${String(r.code)}`, r.stderr, r.code, looksLikeAuthFailure(r.stderr), `git ${plan.args.join(' ')}`);
      }
    }
  }

  private async simple(root: string, args: string[], token?: Cancellable): Promise<OpResult> {
    const stdout = await gitText(root, args, { write: true, token });
    return { stdout, stderr: '' };
  }

  private async unmerged(root: string): Promise<string[]> {
    return parseNulList(await gitText(root, ['diff', '--name-only', '--diff-filter=U', '-z'], { quiet: true }));
  }

  /** `git <args> -- <paths>`; long lists go through --pathspec-from-file (git ≥ 2.26). */
  private async withPaths(root: string, args: string[], paths: readonly string[], token?: Cancellable, env?: Record<string, string>): Promise<OpResult> {
    const specs = paths.map(literal);
    if (specs.join(' ').length <= MAX_ARG_CHARS) {
      const stdout = await gitText(root, [...args, '--', ...specs], { write: true, token, env, timeoutMs: 600_000 });
      return { stdout, stderr: '' };
    }
    const file = join(await gitDir(root), 'KEKENIK_PATHS');
    await platform().fs.writeBytes(file, enc.encode(specs.join('\0')));
    const stdout = await gitText(root, [...args, `--pathspec-from-file=${file}`, '--pathspec-file-nul'], { write: true, token, env, timeoutMs: 600_000 });
    return { stdout, stderr: '' };
  }

  /**
   * Drops paths `git add` would reject: the old name of a staged rename or a `git rm`-ed file is neither on disk nor in
   * the index, and one such path made the whole command (and therefore the commit) fail.
   */
  private async addable(root: string, paths: readonly string[]): Promise<string[]> {
    const indexed = new Set<string>();
    for (const group of chunkPaths(paths)) {
      for (const p of parseNulList(await gitText(root, ['ls-files', '-z', '--', ...group.map(literal)], { quiet: true }))) indexed.add(p);
    }
    const out: string[] = [];
    for (const p of paths) if (indexed.has(p) || (await platform().fs.stat(join(root, p)))) out.push(p);
    return out;
  }

  /**
   * Commit the selected paths. `keepIndex` paths are partially staged (hunks) and are committed exactly as they are in the
   * index. Other staged paths that were not selected stay staged: with `--only`, or — because `--only` would re-read the
   * working tree and lose the partial staging — through a temporary copy of the index.
   */
  private async commit(root: string, op: Extract<GitOp, { t: 'commit' }>, token?: Cancellable): Promise<OpResult> {
    const paths = unique(op.paths);
    const inMerge = !!(await this.opState(root)).kind;
    const keep = new Set(inMerge ? [] : (op.keepIndex ?? []));
    const toAdd = await this.addable(root, paths.filter((p) => !keep.has(p)));
    if (toAdd.length > 0) await this.withPaths(root, ['add', '-A'], toAdd, token);
    const staged = parseNulList(await gitText(root, ['diff', '--cached', '--name-only', '--no-renames', '-z'], { quiet: true }));
    const selected = new Set(paths);
    const extra = staged.filter((p) => !selected.has(p));
    const args = ['commit', '-F', await messageFile(root, op.message)];
    if (op.amend) args.push('--amend');
    if (op.signoff) args.push('--signoff');
    if (op.noVerify) args.push('--no-verify');
    const selective = !op.includeAll && !inMerge && extra.length > 0 && paths.length > 0;
    if (selective && keep.size > 0) {
      const dir = await gitDir(root);
      const tmp = join(dir, 'KEKENIK_INDEX');
      const env = { GIT_INDEX_FILE: tmp };
      await platform().fs.writeBytes(tmp, await platform().fs.readBytes(join(dir, 'index')));
      try {
        await this.withPaths(root, ['reset', '-q'], extra, token, env);
        return { stdout: await gitText(root, args, { write: true, token, env, timeoutMs: 600_000 }), stderr: '' };
      } finally {
        await platform().fs.remove(tmp).catch(() => undefined);
      }
    }
    if (selective) return this.withPaths(root, [...args, '--only'], paths, token);
    // Rewording the last commit must not sweep in staged files the user left unchecked.
    if (op.amend && paths.length === 0 && !inMerge && !op.includeAll) args.push('--only');
    else if (staged.length === 0 && !op.amend && !inMerge) throw new GitError('Nothing to commit', '', 1);
    return { stdout: await gitText(root, args, { write: true, token, timeoutMs: 600_000 }), stderr: '' };
  }
}
