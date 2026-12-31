/**
 * References the user types in the composer, and file:line locations found in text. Pure.
 *
 *   #file  #file:src/A.cs  #file:"پوشه من/کلاس.cs":10-30  #folder:Views  #selection  #symbol:MainViewModel.Save
 *   #errors  #solution  #git-diff  #terminal  and bare  Main.cs:42 · Views/Main.xaml:10-30
 */

export const REF_KINDS = ['file', 'folder', 'selection', 'symbol', 'errors', 'solution', 'git-diff', 'terminal'] as const;
export type RefKind = (typeof REF_KINDS)[number];
/** These need `:argument` to mean something other than the active thing. */
export const TAKES_ARGUMENT: ReadonlySet<RefKind> = new Set<RefKind>(['file', 'folder', 'symbol']);

export interface Ref {
  kind: RefKind;
  /** Path or symbol name. Absent = the active file / folder. */
  arg?: string;
  /** 1-based, inclusive. */
  line?: number;
  endLine?: number;
  /** Position in the text. */
  start: number;
  end: number;
}

const EXTENSIONS = 'cs|xaml|xml|json|csproj|fsproj|vbproj|sln|slnx|slnf|props|targets|config|resx|md|txt|sql|yml|yaml|ts|tsx|js|css|html|razor|cshtml|rs|py|ps1|editorconfig|manifest|settings|vb|fs';

/** Persian (۰-۹) and Arabic (٠-٩) digits to ASCII; same length, so positions stay valid. */
export const asciiDigits = (s: string): string => s.replace(/[\u06F0-\u06F9\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) & 0xf));

const TRAILING = /[.,;:!?)\]}»،؛؟"'`]+$/;
const RANGE = /:(\d{1,7})(?:-(\d{1,7}))?$/;

function lines(a: string | undefined, b: string | undefined): { line?: number; endLine?: number } {
  if (!a) return {};
  const x = Math.max(1, Number(a));
  if (!b) return { line: x };
  const y = Math.max(1, Number(b));
  return { line: Math.min(x, y), endLine: Math.max(x, y) };
}

/** Code blocks and inline code are content, not references. Same length as the input. */
const maskCode = (s: string): string => s.replace(/```[\s\S]*?(```|$)|`[^`\n]*`/g, (m) => ' '.repeat(m.length));

export function parseRefs(input: string): Ref[] {
  const text = asciiDigits(input);
  let masked = maskCode(text);
  const out: Ref[] = [];
  const take = (r: Ref): void => {
    out.push(r);
    masked = masked.slice(0, r.start) + ' '.repeat(r.end - r.start) + masked.slice(r.end);
  };

  const hash = /(?<![\p{L}\p{N}_#&/])#(file|folder|selection|symbol|errors|solution|git-diff|terminal)(?![\p{L}\p{N}_-])/giu;
  for (let m = hash.exec(masked); m; m = hash.exec(masked)) {
    const kind = m[1]!.toLowerCase() as RefKind;
    const start = m.index;
    let end = start + m[0].length;
    let arg: string | undefined;
    let range: { line?: number; endLine?: number } = {};
    if (TAKES_ARGUMENT.has(kind) && text[end] === ':') {
      const rest = text.slice(end + 1);
      const quoted = /^"([^"\r\n]+)"(?::(\d{1,7})(?:-(\d{1,7}))?)?/.exec(rest);
      if (quoted) {
        arg = quoted[1];
        range = lines(quoted[2], quoted[3]);
        end += 1 + quoted[0].length;
      } else {
        const raw = (/^[^\s"،؛]+/.exec(rest)?.[0] ?? '').replace(TRAILING, '');
        if (raw) {
          end += 1 + raw.length;
          const r = kind === 'file' ? RANGE.exec(raw) : null;
          arg = r ? raw.slice(0, r.index) : raw;
          if (r) range = lines(r[1], r[2]);
        }
      }
    }
    take({ kind, arg, ...range, start, end });
  }

  const quotedBare = new RegExp(String.raw`"([^"\r\n]+\.(?:${EXTENSIONS}))":(\d{1,7})(?:-(\d{1,7}))?`, 'giu');
  const bare = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_.\\/:\u200c-])((?:[A-Za-z]:[\\/])?[\p{L}\p{M}\p{N}_.\\/\u200c()@+-]*\.(?:${EXTENSIONS})):(\d{1,7})(?:-(\d{1,7}))?(?![\p{L}\p{N}_])`, 'giu');
  for (const re of [quotedBare, bare]) {
    const source = masked;
    for (let m = re.exec(source); m; m = re.exec(source)) {
      let path = m[1]!;
      let start = m.index;
      // "(see Main.cs:3)" — the bracket is punctuation, not part of the name.
      while (path.startsWith('(') && !path.includes(')')) { path = path.slice(1); start++; }
      take({ kind: 'file', arg: path, ...lines(m[2], m[3]), start, end: m.index + m[0].length });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

/** `#file:…` as the autocomplete inserts it. */
export function formatRef(kind: RefKind, arg?: string): string {
  if (!arg) return `#${kind}`;
  return /[\s"،؛]|[.,;:!?)\]}»؟'`]$/.test(arg) ? `#${kind}:"${arg.replace(/"/g, '')}"` : `#${kind}:${arg}`;
}

export interface Mention {
  /** Index of `#`. */
  start: number;
  /** Set once `kind:` is typed. */
  kind?: RefKind;
  query: string;
}

/** The reference being typed at the caret, if any. */
export function mentionAt(text: string, caret: number): Mention | null {
  const before = text.slice(0, caret);
  const m = /(?<![\p{L}\p{N}_#&/])#(?:(file|folder|symbol):(?:"([^"\r\n]*)|([^\s"]*))|([\p{L}-]*))$/iu.exec(before);
  if (!m) return null;
  return m[1] ? { start: m.index, kind: m[1].toLowerCase() as RefKind, query: m[2] ?? m[3] ?? '' } : { start: m.index, query: m[4] ?? '' };
}

export interface FileLocation {
  start: number;
  end: number;
  path: string;
  line: number;
  column?: number;
  endLine?: number;
}

/** Locations in answers and logs: `A.cs:42`, `A.cs:10-30`, `A.cs:4:7`, `A.cs(4,7)`, `A.cs:line 42`, `A.cs#L10-L20`. */
export function findLocations(input: string): FileLocation[] {
  const text = asciiDigits(input);
  const re = new RegExp(String.raw`(?<![\p{L}\p{M}\p{N}_.\\/:\u200c-])((?:[A-Za-z]:[\\/])?[\p{L}\p{M}\p{N}_.\\/\u200c@+-]*\.(?:${EXTENSIONS}))(?:\((\d{1,7})(?:,(\d{1,5}))?\)|:(?:line )?(\d{1,7})(?:-(\d{1,7})|:(\d{1,5}))?|#L(\d{1,7})(?:-L?(\d{1,7}))?)(?![\p{L}\p{N}_])`, 'giu');
  const out: FileLocation[] = [];
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const line = Number(m[2] ?? m[4] ?? m[7]);
    const column = m[3] ?? m[6];
    const endLine = m[5] ?? m[8];
    out.push({ start: m.index, end: m.index + m[0].length, path: m[1]!, line: Math.max(1, line), ...(column ? { column: Number(column) } : {}), ...(endLine ? { endLine: Number(endLine) } : {}) });
  }
  return out;
}
