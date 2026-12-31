/**
 * The files of one turn: what was on disk when first touched and what the model has proposed since. Reads see the
 * proposal; nothing is written here.
 */
import { toLf } from './diff';
import { changeFile, type ChangeFile } from './changes';
import { guardPath, type GuardHost } from './guard';
import { REDACTED } from '../security/secrets';
import { replaceBlock, type TextOp } from './textEdits';
import { toTextEdits } from './diff';
import type { AiWorkspaceEdit } from '../types';

export interface SessionHost extends GuardHost {
  /** LF or CRLF text; `null` = no such file. Throws when the file cannot be read as text. */
  read(path: string): Promise<string | null>;
}

const MAX_CONTENT = 300_000;
const MAX_FILES = 40;

const marks = (s: string | null): number => (s ? s.split(REDACTED).length - 1 : 0);

export class EditSession {
  private readonly files = new Map<string, { path: string; base: string | null; content: string }>();

  constructor(readonly host: SessionHost) {}

  async current(path: string): Promise<string | null> {
    const own = this.files.get(path.toLowerCase());
    if (own) return own.content;
    const text = await this.host.read(path);
    return text === null ? null : toLf(text);
  }

  /** `op.path` is untrusted. Returns the change as a workspace edit, or throws with the reason. */
  async apply(op: TextOp): Promise<AiWorkspaceEdit> {
    const path = await guardPath(this.host, op.path, true);
    const key = path.toLowerCase();
    const now = await this.current(path);
    let next: string;
    if (op.kind === 'create') {
      if (now !== null && !this.isNew(path)) throw new Error(`${path} already exists; use a SEARCH/REPLACE edit instead.`);
      next = toLf(op.content);
    } else {
      if (now === null) throw new Error(`${path} does not exist; create it instead.`);
      if (!op.search.trim() && !now.trim()) next = toLf(op.replace);
      else {
        const r = replaceBlock(now, op.search, op.replace);
        if ('error' in r) throw new Error(`${path}: ${r.error}`);
        next = r.text;
      }
    }
    const entry = this.files.get(key) ?? { path, base: now, content: now ?? '' };
    if (marks(next) > marks(entry.base)) throw new Error(`${path}: the edit contains ${REDACTED}, which stands for a hidden secret. Leave those lines out of the edit.`);
    if (next.length > MAX_CONTENT) throw new Error(`${path} is too large to edit here.`);
    if (!this.files.has(key) && this.files.size >= MAX_FILES) throw new Error('Too many files in one turn.');
    const label = `AI: ${path}`;
    const edits = toTextEdits(path, now ?? '', next);
    entry.content = next;
    this.files.set(key, entry);
    return { label, edits };
  }

  private isNew(path: string): boolean {
    return this.files.get(path.toLowerCase())?.base === null;
  }

  changes(): ChangeFile[] {
    return [...this.files.values()].filter((f) => f.base !== f.content).map((f) => changeFile(f.path, f.base, f.content));
  }
}
