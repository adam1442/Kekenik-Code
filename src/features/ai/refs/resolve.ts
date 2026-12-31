/**
 * Turns references and "what the user is looking at" into attachments. The editor is behind `RefHost`; this file is pure logic.
 * Nothing secret or `.aiignore`d leaves here, and every text is redacted.
 */
import { newId } from '../chat/store';
import type { ChatAttachment } from '../chat/types';
import { filesMentioned, relatedByName, solutionMap, type MapProject } from '../project/awareness';
import { isSecretPath, redact } from '../security/secrets';
import { parseRefs, type Ref } from './parse';

export interface EditorSnapshot {
  path: string;
  text: string;
  language?: string;
  selection?: { text: string; startLine: number; endLine: number };
}
export interface HostProblem { path: string; line: number; column: number; severity: string; code: string; message: string }
export interface HostSymbol { name: string; container?: string; path: string; line: number; endLine?: number }

export interface RefHost {
  root(): string | undefined;
  active(): EditorSnapshot | null;
  /** The open (unsaved) text when there is one, else the file; `null` if it cannot be read as text. */
  read(relativePath: string): Promise<string | null>;
  /** Workspace files, relative, `/` separated. */
  files(): Promise<readonly string[]>;
  problems(): HostProblem[];
  gitDiff(): Promise<string>;
  terminal(): string;
  symbols(name: string): Promise<HostSymbol[]>;
  /** Partial names, for autocomplete. */
  searchSymbols?(query: string): Promise<HostSymbol[]>;
  projects(): MapProject[];
  aiIgnore(): Promise<(relativePath: string) => boolean>;
}

export interface Collected {
  attachments: ChatAttachment[];
  /** Why something was not attached. */
  notes: string[];
}

const MAX_FILE = 60_000;
const MAX_FOLDER = 40_000;
const CODE = /\.(cs|xaml|xml|csproj|props|targets|config|json|resx|md|txt|sql|yml|yaml|ts|tsx|js|css|html|razor|cshtml|rs|py|ps1|vb|fs|editorconfig|manifest|sln|slnx)$/i;
const BUILD_OUTPUT = /(^|\/)(bin|obj|\.git|\.vs|node_modules)\//i;
const LANGUAGE: Record<string, string> = { cs: 'csharp', xaml: 'xml', csproj: 'xml', props: 'xml', targets: 'xml', config: 'xml', resx: 'xml' };

export const languageOf = (path: string): string => {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return LANGUAGE[ext] ?? ext;
};

const norm = (p: string): string => p.replace(/\\/g, '/').replace(/^\.\//, '');

/** A workspace-relative path for `p`, or `null` when it points outside the workspace. */
export function insideRoot(p: string, root: string | undefined): string | null {
  let s = norm(p);
  const r = root ? norm(root).replace(/\/+$/, '') : '';
  if (r && s.toLowerCase().startsWith(`${r.toLowerCase()}/`)) s = s.slice(r.length + 1);
  else if (/^([A-Za-z]:|\/)/.test(s)) return null;
  return s.split('/').includes('..') ? null : s;
}

/** Exact path first, then the shortest path ending with it. */
export function findFile(arg: string, files: readonly string[]): { path?: string; others: number } {
  const want = norm(arg).toLowerCase();
  const exact = files.find((f) => f.toLowerCase() === want);
  if (exact) return { path: exact, others: 0 };
  const hits = files.filter((f) => f.toLowerCase().endsWith(`/${want}`) && !BUILD_OUTPUT.test(f)).sort((a, b) => a.length - b.length);
  return { path: hits[0], others: Math.max(0, hits.length - 1) };
}

export function attachment(kind: ChatAttachment['kind'], label: string, raw: string, extra: Partial<ChatAttachment> = {}): ChatAttachment {
  const cut = raw.length > MAX_FILE;
  const r = redact(cut ? raw.slice(0, MAX_FILE) : raw);
  return { id: newId('a'), kind, label: cut ? `${label} (cut)` : label, text: r.text, ...(r.count ? { redactions: r.count } : {}), ...extra };
}

interface Session {
  host: RefHost;
  out: Collected;
  ignored(path: string): boolean;
  files: readonly string[];
}

/** `false` (with a note unless `quiet`) when the file must not be sent. */
function allowed(s: Session, path: string, quiet = false): boolean {
  const rel = insideRoot(path, s.host.root()) ?? norm(path);
  const why = isSecretPath(path) ? 'may contain secrets' : s.ignored(rel) ? 'is excluded by .aiignore' : null;
  if (why && !quiet) s.out.notes.push(`${rel} ${why} and was not attached.`);
  return !why;
}

function push(s: Session, a: ChatAttachment): void {
  if (!s.out.attachments.some((x) => x.label === a.label)) s.out.attachments.push(a);
}

const slice = (text: string, from: number, to: number): string => text.split(/\r?\n/).slice(from - 1, to).join('\n');

async function attachFile(s: Session, path: string, line?: number, endLine?: number, auto = false): Promise<void> {
  if (!allowed(s, path, auto)) return;
  const active = s.host.active();
  const isActive = active && (insideRoot(active.path, s.host.root()) ?? norm(active.path)).toLowerCase() === norm(path).toLowerCase();
  const text = isActive ? active.text : await s.host.read(path);
  if (text === null) { if (!auto) s.out.notes.push(`${path} could not be read.`); return; }
  // A single line brings its surroundings; a range is exactly what was asked.
  const from = line ? (endLine ? line : Math.max(1, line - 15)) : 0;
  const to = line ? (endLine ?? line + 15) : 0;
  const label = line ? `${path}:${from}-${to}` : path;
  push(s, attachment('file', label, line ? slice(text, from, to) : text, { language: languageOf(path), ...(auto ? { auto } : {}) }));
}

async function resolveRef(s: Session, ref: Ref): Promise<void> {
  const { host, out } = s;
  const active = host.active();
  const activeRel = active ? insideRoot(active.path, host.root()) ?? norm(active.path) : undefined;
  switch (ref.kind) {
    case 'file': {
      if (!ref.arg) {
        if (activeRel) await attachFile(s, activeRel, ref.line, ref.endLine);
        else out.notes.push('No file is open.');
        return;
      }
      const rel = insideRoot(ref.arg, host.root());
      const hit = rel === null ? { others: 0, path: undefined } : findFile(rel, s.files);
      const path = hit.path ?? (rel && activeRel && activeRel.toLowerCase().endsWith(rel.toLowerCase()) ? activeRel : undefined);
      if (!path) { out.notes.push(`${ref.arg} was not found in this workspace.`); return; }
      if (hit.others) out.notes.push(`${ref.arg}: ${hit.others + 1} files match, attached ${path}.`);
      await attachFile(s, path, ref.line, ref.endLine);
      return;
    }
    case 'selection': {
      const sel = active?.selection;
      if (!active || !sel) out.notes.push('Nothing is selected.');
      else if (allowed(s, active.path)) push(s, attachment('selection', `${activeRel}:${sel.startLine}-${sel.endLine}`, sel.text, { language: active.language }));
      return;
    }
    case 'folder': {
      const dir = ref.arg ? insideRoot(ref.arg, host.root())?.replace(/\/+$/, '') : activeRel?.slice(0, Math.max(0, activeRel.lastIndexOf('/')));
      const prefix = dir ? `${dir.toLowerCase()}/` : '';
      const inside = dir === undefined || dir === null ? [] : s.files.filter((f) => f.toLowerCase().startsWith(prefix) && !BUILD_OUTPUT.test(f) && allowed(s, f, true));
      if (!inside.length) { out.notes.push(`Folder ${ref.arg ?? ''} has no files to attach.`); return; }
      let body = `Files:\n${inside.slice(0, 200).join('\n')}${inside.length > 200 ? `\n… ${inside.length - 200} more` : ''}`;
      for (const f of inside.filter((x) => CODE.test(x))) {
        if (body.length >= MAX_FOLDER) break;
        const text = await host.read(f);
        if (text === null) continue;
        const room = MAX_FOLDER - body.length;
        body += `\n\n=== ${f} ===\n${text.length > room ? `${text.slice(0, room)}\n… (cut)` : text}`;
      }
      push(s, attachment('folder', `${dir || '.'}/`, body));
      return;
    }
    case 'symbol': {
      if (!ref.arg) { out.notes.push('Write a name after #symbol:'); return; }
      const parts = ref.arg.split('.');
      const name = parts.pop()!;
      const container = parts.pop();
      const all = await host.symbols(name);
      const hits = all.filter((x) => x.name === name || x.name.startsWith(`${name}(`)).filter((x) => !container || x.container?.split('.').pop() === container);
      if (!hits.length) { out.notes.push(`Symbol ${ref.arg} was not found.`); return; }
      for (const hit of hits.slice(0, 3)) {
        const path = insideRoot(hit.path, host.root());
        if (!path || !allowed(s, path)) continue;
        const text = await host.read(path);
        if (text === null) continue;
        const end = hit.endLine && hit.endLine > hit.line ? Math.min(hit.endLine, hit.line + 300) : hit.line + 40;
        push(s, attachment('symbol', `${path}:${hit.line}-${end}`, slice(text, hit.line, end), { language: languageOf(path) }));
      }
      return;
    }
    case 'errors': {
      const list = host.problems().filter((p) => p.severity !== 'info');
      if (!list.length) { out.notes.push('There are no errors or warnings.'); return; }
      const shown: string[] = [];
      for (const p of list.slice(0, 40)) {
        const path = insideRoot(p.path, host.root()) ?? norm(p.path);
        let entry = `${p.severity} ${p.code} ${path}:${p.line}:${p.column} ${p.message}`;
        if (shown.length < 5 && allowed(s, path, true)) {
          const text = await host.read(path);
          if (text !== null) entry += `\n${slice(text, Math.max(1, p.line - 3), p.line + 3)}`;
        }
        shown.push(entry);
      }
      push(s, attachment('errors', `Problems (${list.length})`, shown.join('\n\n')));
      return;
    }
    case 'solution': {
      const visible = s.files.filter((f) => allowed(s, f, true));
      if (!visible.length) out.notes.push('No workspace is open.');
      else push(s, attachment('solution', 'Solution map', solutionMap(host.projects(), visible)));
      return;
    }
    case 'git-diff': {
      // One section per file, so that excluded files can be left out.
      const sections = (await host.gitDiff()).split(/^(?=diff --git )/m).filter((d) => d.trim());
      const kept = sections.filter((d) => {
        const m = /^diff --git "?a\/(.+?)"? "?b\/(.+?)"?\r?$/m.exec(d);
        return m ? allowed(s, m[1]!) && allowed(s, m[2]!) : false;
      });
      if (!kept.length) out.notes.push('There are no changes to attach (or Git is not available).');
      else push(s, attachment('git-diff', 'Git diff', kept.join(''), { language: 'diff' }));
      return;
    }
    case 'terminal': {
      const text = host.terminal().replace(/\s+$/, '');
      if (!text) out.notes.push('The terminal is empty.');
      else push(s, attachment('terminal', 'Terminal (last lines)', text.split('\n').slice(-150).join('\n')));
    }
  }
}

export interface CollectOptions {
  /** Attach the file being looked at (the removable chip). */
  includeActive: boolean;
  /** Attachments the user already added. */
  picked: ChatAttachment[];
}

export async function collect(host: RefHost, text: string, opts: CollectOptions): Promise<Collected> {
  const out: Collected = { attachments: [], notes: [] };
  const s: Session = { host, out, ignored: await host.aiIgnore(), files: (await host.files()).map(norm) };
  for (const ref of parseRefs(text)) {
    try {
      await resolveRef(s, ref);
    } catch (e) {
      out.notes.push(`#${ref.kind} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  const active = host.active();
  const activeRel = active ? insideRoot(active.path, host.root()) ?? norm(active.path) : undefined;
  const has = (path: string): boolean => [...opts.picked, ...out.attachments].some((a) => a.label === path || a.label.startsWith(`${path}:`) || a.label === `${path} (cut)`);
  if (opts.includeActive && active && activeRel) {
    if (!has(activeRel) && allowed(s, active.path, true)) {
      const sel = active.selection;
      push(s, sel
        ? attachment('selection', `${activeRel}:${sel.startLine}-${sel.endLine}`, sel.text, { language: active.language, auto: true })
        : attachment('file', activeRel, active.text, { language: active.language, auto: true }));
    }
    // The other half of the View / ViewModel pair.
    for (const f of relatedByName(activeRel, s.files, /\.xaml$/i.test(activeRel) ? active.text : undefined).slice(0, 2)) {
      if (!has(f)) await attachFile(s, f, undefined, undefined, true);
    }
  }
  for (const f of filesMentioned(text, s.files)) if (!has(f)) await attachFile(s, f, undefined, undefined, true);
  return out;
}
