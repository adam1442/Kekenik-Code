/** Autocomplete of `#…` in the composer. Pure. */
import { isSecretPath } from '../security/secrets';
import { formatRef, REF_KINDS, type Mention, type RefKind } from './parse';

export interface Suggestion {
  label: string;
  detail?: string;
  /** Replaces the mention. */
  insert: string;
}

const ABOUT: Record<RefKind, string> = {
  file: 'a file, or file:10-30', folder: 'a folder', selection: 'the selected code', symbol: 'a class or member',
  errors: 'errors and warnings', solution: 'map of the solution', 'git-diff': 'uncommitted changes', terminal: 'terminal output',
};
const HIDDEN = /(^|\/)(bin|obj|\.git|\.vs|node_modules)\//i;
const MAX = 12;

/** Lower is better; `null` = no match. Name prefix, name, path, then letters in order. */
export function score(path: string, query: string): number | null {
  const p = path.toLowerCase();
  const q = query.toLowerCase().replace(/\\/g, '/');
  const name = p.slice(p.lastIndexOf('/') + 1);
  if (name.startsWith(q)) return name.length - q.length;
  if (name.includes(q)) return 500 + name.length;
  if (p.includes(q)) return 1000 + p.length;
  let i = 0;
  for (const c of name) if (c === q[i]) i++;
  return i === q.length ? 2000 + name.length : null;
}

const best = (list: readonly string[], query: string): string[] =>
  list.map((v) => ({ v, s: score(v, query) })).filter((x): x is { v: string; s: number } => x.s !== null).sort((a, b) => a.s - b.s).slice(0, MAX).map((x) => x.v);

export interface SuggestSource {
  files(): Promise<readonly string[]>;
  searchSymbols(query: string): Promise<{ name: string; container?: string; path: string; line: number }[]>;
}

export async function suggest(source: SuggestSource, mention: Mention): Promise<Suggestion[]> {
  const { kind, query } = mention;
  if (kind === 'symbol') {
    if (query.length < 2) return [];
    return (await source.searchSymbols(query)).slice(0, MAX).map((s) => ({
      label: s.container ? `${s.container}.${s.name}` : s.name, detail: `${s.path}:${s.line}`,
      insert: formatRef('symbol', s.container ? `${s.container}.${s.name}` : s.name),
    }));
  }
  const files = async (): Promise<string[]> => (await source.files()).map((f) => f.replace(/\\/g, '/')).filter((f) => !HIDDEN.test(f) && !isSecretPath(f));
  if (kind === 'folder') {
    const dirs = new Set<string>();
    for (const f of await files()) for (let i = f.indexOf('/'); i >= 0; i = f.indexOf('/', i + 1)) dirs.add(f.slice(0, i));
    return best([...dirs], query).map((d) => ({ label: `${d}/`, insert: formatRef('folder', d) }));
  }
  const asFile = (f: string): Suggestion => ({ label: f.slice(f.lastIndexOf('/') + 1), detail: f, insert: formatRef('file', f) });
  if (kind === 'file') return best(await files(), query).map(asFile);
  const kinds: Suggestion[] = REF_KINDS.filter((k) => k.startsWith(query.toLowerCase())).map((k) => ({
    // Kinds that take an argument stay open so that it can be typed.
    label: `#${k}`, detail: ABOUT[k], insert: k === 'folder' || k === 'symbol' || k === 'file' ? `#${k}:` : `#${k}`,
  }));
  return query.length < 2 ? kinds : [...kinds, ...best(await files(), query).slice(0, 6).map(asFile)];
}

/** Text of references for files / folders dropped on the composer. */
export function droppedRefs(paths: string[], files: readonly string[], relative: (p: string) => string | null): { text: string; refused: number } {
  const known = new Set(files.map((f) => f.replace(/\\/g, '/').toLowerCase()));
  const out: string[] = [];
  let refused = 0;
  for (const p of paths) {
    const rel = relative(p);
    if (!rel || isSecretPath(rel)) refused++;
    else out.push(formatRef(known.has(rel.toLowerCase()) ? 'file' : 'folder', rel));
  }
  return { text: out.join(' '), refused };
}
