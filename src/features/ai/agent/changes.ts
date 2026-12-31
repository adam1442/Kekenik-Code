/**
 * The proposed changes of one turn. `base` + the accepted hunks is what a file must contain; anything else means it was
 * changed by someone else and nothing is written over it. The same data is the turn's checkpoint (Revert). Pure.
 */
import { compose, diffHunks, type Hunk } from './diff';

export type HunkState = 'pending' | 'accepted' | 'rejected' | 'reverted';

export interface ChangeFile {
  path: string;
  /** Content before the turn; `null` = the file does not exist yet. */
  base: string | null;
  proposed: string;
  states: HunkState[];
  /** Why the last accept / revert did not touch the file. */
  conflict?: string;
}

export interface ChangeSet {
  files: ChangeFile[];
  /** 0 = asked by the user; 1, 2 = follow-ups that fix new errors. */
  round: number;
  /** Errors that appeared after applying. */
  newErrors?: string[];
}

/** One write: `before` must be what is there now. `null` = no file. */
export interface FileOp { path: string; before: string | null; after: string | null }

export interface ChangeIo {
  /** LF text; `null` = the file does not exist. Throws when it cannot be read as text. */
  read(path: string): Promise<string | null>;
  /** All operations as ONE undo step. */
  apply(ops: FileOp[]): Promise<void>;
}

export const CONFLICT = 'The file changed after this edit was proposed. Nothing was written; ask again.';

export function hunksOf(f: ChangeFile): Hunk[] {
  if (f.base === null) return [{ aStart: 0, aEnd: 0, bStart: 0, lines: f.proposed.split('\n') }];
  return diffHunks(f.base, f.proposed);
}

export function changeFile(path: string, base: string | null, proposed: string): ChangeFile {
  const f: ChangeFile = { path, base, proposed, states: [] };
  f.states = hunksOf(f).map(() => 'pending');
  return f;
}

/** What the file holds when exactly the hunks in `states` marked accepted are applied. */
export function contentWith(f: ChangeFile, states: readonly HunkState[]): string | null {
  if (f.base === null) return states[0] === 'accepted' ? f.proposed : null;
  return compose(f.base, hunksOf(f), (i) => states[i] === 'accepted');
}

export interface Selection { path?: string; hunk?: number }
const picked = (f: ChangeFile, sel: Selection, i: number): boolean => (sel.path === undefined || sel.path === f.path) && (sel.hunk === undefined || sel.hunk === i);

export function reject(set: ChangeSet, sel: Selection): ChangeSet {
  return { ...set, files: set.files.map((f) => ({ ...f, states: f.states.map((s, i) => (s === 'pending' && picked(f, sel, i) ? 'rejected' : s)) })) };
}

/** Plans one action over the set, writes once, and returns the new set. Conflicting files are left alone and marked. */
async function transact(set: ChangeSet, io: ChangeIo, sel: Selection, next: (f: ChangeFile, i: number, s: HunkState) => HunkState): Promise<ChangeSet> {
  const ops: FileOp[] = [];
  const files: ChangeFile[] = [];
  for (const f of set.files) {
    let states = f.states;
    if (states.every((s, i) => !picked(f, sel, i) || next(f, i, s) === s)) { files.push(f); continue; }
    let now: string | null;
    try {
      now = await io.read(f.path);
    } catch (e) {
      files.push({ ...f, conflict: e instanceof Error ? e.message : String(e) });
      continue;
    }
    if (now !== contentWith(f, states)) {
      // Undone in the editor: the accepted hunks are pending again.
      if (now === f.base) states = states.map((s) => (s === 'accepted' ? 'pending' : s));
      else { files.push({ ...f, conflict: CONFLICT }); continue; }
    }
    const after = states.map((s, i) => (picked(f, sel, i) ? next(f, i, s) : s));
    const content = contentWith(f, after);
    if (content !== now) ops.push({ path: f.path, before: now, after: content });
    files.push({ ...f, states: after, conflict: undefined });
  }
  if (ops.length) await io.apply(ops);
  return { ...set, files };
}

export const accept = (set: ChangeSet, io: ChangeIo, sel: Selection = {}): Promise<ChangeSet> =>
  transact(set, io, sel, (_f, _i, s) => (s === 'pending' ? 'accepted' : s));

/** Puts every file the turn touched back to what it was. */
export const revert = (set: ChangeSet, io: ChangeIo): Promise<ChangeSet> =>
  transact(set, io, {}, (_f, _i, s) => (s === 'accepted' ? 'reverted' : s));

export const count = (set: ChangeSet, state: HunkState): number => set.files.reduce((n, f) => n + f.states.filter((s) => s === state).length, 0);

/** One line per file, told to the model in later turns. */
export const summary = (set: ChangeSet): string =>
  set.files.map((f) => `${f.path}: ${(['accepted', 'pending', 'rejected', 'reverted'] as const).map((s) => [s, f.states.filter((x) => x === s).length] as const).filter(([, n]) => n).map(([s, n]) => `${n} ${s}`).join(', ')}`).join('\n');
