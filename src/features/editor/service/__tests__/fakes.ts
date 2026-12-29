/**
 * In-memory Monaco + platform for the save / reload pipeline tests. Only what `documents.ts` and `saveService.ts`
 * touch is implemented; line/column editing and EOL handling behave like Monaco's text model.
 */
export interface Range {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export class FakeModel {
  private lines: string[];
  private eol: string;
  private version = 1;
  private listeners: ((e: object) => void)[] = [];
  private history: { lines: string[]; version: number }[] = [];
  private nextVersion = 1;
  disposed = false;

  constructor(text: string, public uri: { toString(): string }) {
    const crlf = text.split('\r\n').length - 1;
    const total = text.split('\n').length - 1;
    this.eol = crlf > total / 2 ? '\r\n' : '\n';
    this.lines = text.split(/\r?\n/);
  }

  private changed(before: string[] = this.lines): void {
    this.history.push({ lines: before, version: this.version });
    this.version = ++this.nextVersion;
    this.emit();
  }
  private emit(): void {
    this.listeners.forEach((l) => l({ changes: [], isFlush: false, versionId: this.version }));
  }
  /** Ctrl+Z: the text and the alternative version id go back together, as in Monaco. */
  undo(): void {
    const prev = this.history.pop();
    if (!prev) return;
    this.lines = prev.lines;
    this.version = prev.version;
    this.emit();
  }
  private offset(line: number, column: number): number {
    return this.lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + column - 1;
  }

  getValue = (): string => this.lines.join(this.eol);
  setValue(v: string): void {
    const before = this.lines;
    this.lines = v.split(/\r?\n/);
    this.changed(before);
  }
  getAlternativeVersionId = (): number => this.version;
  getVersionId = (): number => this.version;
  getEOL = (): string => this.eol;
  setEOL(seq: 0 | 1): void {
    const next = seq === 1 ? '\r\n' : '\n';
    if (next === this.eol) return;
    this.eol = next;
    this.changed();
  }
  pushEOL(seq: 0 | 1): void {
    this.setEOL(seq);
  }
  getPositionAt(offset: number): { lineNumber: number; column: number } {
    const before = this.getValue().slice(0, offset).split(this.eol);
    return { lineNumber: before.length, column: before[before.length - 1].length + 1 };
  }
  getLineCount = (): number => this.lines.length;
  getLineContent = (n: number): string => this.lines[n - 1];
  getLineMaxColumn = (n: number): number => this.lines[n - 1].length + 1;
  getFullModelRange = (): Range => ({ startLineNumber: 1, startColumn: 1, endLineNumber: this.lines.length, endColumn: this.getLineMaxColumn(this.lines.length) });
  // Like Monaco: at most `limitResultCount` matches, 999 (LIMIT_FIND_COUNT) when the caller does not say.
  findMatches = (_s?: string, _scope?: unknown, _re?: boolean, _case?: boolean, _sep?: unknown, _capture?: boolean, limit = 999): { range: Range }[] =>
    this.lines.flatMap((l, i) => {
      const m = /[ \t]+$/.exec(l);
      return m ? [{ range: { startLineNumber: i + 1, startColumn: m.index + 1, endLineNumber: i + 1, endColumn: l.length + 1 } }] : [];
    }).slice(0, limit);
  pushEditOperations(_before: unknown, ops: { range: Range; text: string }[]): null {
    let text = this.lines.join('\n');
    const edits = ops
      .map((o) => ({ from: this.offset(o.range.startLineNumber, o.range.startColumn), to: this.offset(o.range.endLineNumber, o.range.endColumn), text: o.text.replace(/\r\n/g, '\n') }))
      .sort((a, b) => b.from - a.from);
    for (const e of edits) text = text.slice(0, e.from) + e.text + text.slice(e.to);
    const before = this.lines;
    this.lines = text.split('\n');
    this.changed(before);
    return null;
  }
  pushStackElement(): void {}
  onDidChangeContent(l: (e: object) => void) {
    this.listeners.push(l);
    return { dispose: () => void (this.listeners = this.listeners.filter((x) => x !== l)) };
  }
  onDidChangeOptions() { return { dispose() {} }; }
  onDidChangeLanguage() { return { dispose() {} }; }
  getOptions = () => ({ insertSpaces: true, tabSize: 4 });
  updateOptions(): void {}
  detectIndentation(): void {}
  getLanguageId = (): string => 'plaintext';
  dispose(): void { this.disposed = true; }
  isDisposed = (): boolean => this.disposed;
}

const disk = new Map<string, { bytes: Uint8Array; mtimeMs: number }>();
let clock = 1000;
const put = (p: string, bytes: Uint8Array): void => void disk.set(p, { bytes, mtimeMs: (clock += 10) });

/** Cursors of the fake editors, per model (what `monaco.editor.getEditors()` reports). */
const cursors: { model: FakeModel; lines: number[] }[] = [];
/** When set, `writeBytes` waits for it before touching the disk (slow disk / antivirus). */
const gate: { write: Promise<void> | null; writes: number } = { write: null, writes: 0 };

const uri = (s: string) => ({ toString: () => s });
const monaco = {
  Range: class {
    constructor(public startLineNumber: number, public startColumn: number, public endLineNumber: number, public endColumn: number) {}
  },
  Uri: { parse: uri },
  editor: {
    EndOfLineSequence: { LF: 0, CRLF: 1 },
    EndOfLinePreference: { TextDefined: 0 },
    getModel: () => null,
    createModel: (v: string, _l: unknown, u: { toString(): string }) => new FakeModel(v, u),
    getEditors: () => cursors.map((c) => ({ getModel: () => c.model, getSelections: () => c.lines.map((n) => ({ positionLineNumber: n, selectionStartLineNumber: n })) })),
  },
};

const fs = {
  stat: async (p: string) => (disk.has(p) ? { kind: 'file', mtimeMs: disk.get(p)!.mtimeMs, size: disk.get(p)!.bytes.length } : null),
  readBytes: async (p: string) => {
    const f = disk.get(p);
    if (!f) throw new Error(`ENOENT: ${p}`);
    return f.bytes;
  },
  writeBytes: async (p: string, b: Uint8Array) => {
    if (gate.write) await gate.write;
    gate.writes++;
    put(p, b.slice());
  },
  readDir: async () => [],
  /** Paths are flat keys here: a folder is every entry below its prefix. */
  remove: async (p: string, _opts?: { recursive?: boolean; toTrash?: boolean }) => {
    for (const k of [...disk.keys()]) if (k === p || k.startsWith(`${p}/`)) disk.delete(k);
  },
  rename: async (from: string, to: string) => {
    for (const [k, v] of [...disk]) {
      if (k !== from && !k.startsWith(`${from}/`)) continue;
      disk.delete(k);
      disk.set(to + k.slice(from.length), v); // a rename keeps the mtime
    }
  },
  watch: async () => () => {},
};

export const h = {
  monaco,
  platform: { fs },
  disk,
  cursors,
  gate,
  /** Writes a file the way another program would (new mtime). */
  external: (p: string, text: string): void => put(p, new TextEncoder().encode(text)),
  text: (p: string): string => new TextDecoder().decode(disk.get(p)!.bytes),
  /** Holds the next writes until the returned function is called. */
  holdWrites(): () => void {
    let release!: () => void;
    gate.write = new Promise<void>((r) => (release = r));
    return () => {
      gate.write = null;
      release();
    };
  },
  reset(): void {
    disk.clear();
    cursors.length = 0;
    gate.write = null;
    gate.writes = 0;
  },
};

export const tick = async (n = 10): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r));
};
