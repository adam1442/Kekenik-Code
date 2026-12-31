import type { CsMember, CsType, TypeInfo } from '@/features/xaml/project/csindex/types';
import { estimateTokens } from '../context';
import type { ContextItem, ContextRequest, ContextSource } from '../types';

/**
 * The only thing this source needs from layer 1's `ProjectIndex` (structural, so the AI layer never imports the index code:
 * ghost text hands the live index over through `ContextRequest.workspace`).
 */
export interface TypeLookup {
  typeNamed(simpleName: string): TypeInfo[];
}

const isLookup = (w: unknown): w is TypeLookup => typeof w === 'object' && w !== null && typeof (w as TypeLookup).typeNamed === 'function';

const WINDOW_BEFORE = 2400;
const WINDOW_AFTER = 600;
const MAX_CANDIDATES = 16;
const MAX_MEMBERS = 14;
const MAX_ITEMS = 4;
const SKIP = new Set(['String', 'Int32', 'Boolean', 'Object', 'Task', 'List', 'Dictionary', 'Exception', 'Console', 'Math', 'Convert', 'DateTime', 'Guid', 'Action', 'Func', 'IEnumerable', 'Linq', 'System']);

/** PascalCase identifiers near the caret, nearest first. */
export function nearbyTypeNames(text: string, offset: number): string[] {
  const from = Math.max(0, offset - WINDOW_BEFORE);
  const slice = text.slice(from, Math.min(text.length, offset + WINDOW_AFTER));
  const seen = new Map<string, number>(); // name -> distance of its nearest occurrence
  const re = /\b[A-Z][A-Za-z0-9_]{2,}\b/g;
  for (let m = re.exec(slice); m; m = re.exec(slice)) {
    if (SKIP.has(m[0])) continue;
    seen.set(m[0], Math.min(Math.abs(from + m.index - offset), seen.get(m[0]) ?? Infinity));
  }
  return [...seen.entries()].sort((a, b) => a[1] - b[1]).slice(0, MAX_CANDIDATES).map(([n]) => n);
}

const mods = (m: CsMember): string => `${m.access === 'private' ? 'private ' : m.access === 'protected' ? 'protected ' : m.access === 'internal' ? 'internal ' : 'public '}${m.isStatic ? 'static ' : ''}`;

function renderMember(m: CsMember, owner: string): string {
  switch (m.kind) {
    case 'method': return `${mods(m)}${m.isAsync ? 'async ' : ''}${m.type} ${m.name}(${m.params.map((p) => `${p.type} ${p.name}`).join(', ')});`;
    case 'ctor': return `${mods(m)}${owner}(${m.params.map((p) => `${p.type} ${p.name}`).join(', ')});`;
    case 'property': return `${mods(m)}${m.type} ${m.name} { ${m.canRead ? 'get; ' : ''}${m.canWrite ? (m.initOnly ? 'init; ' : 'set; ') : ''}}`;
    case 'field': return `${mods(m)}${m.type} ${m.name};`;
    case 'event': return `${mods(m)}event ${m.type} ${m.name};`;
    case 'enumMember': return `${m.name},`;
    default: return '';
  }
}

/** Declarations only (no bodies): what the model needs to write correct calls, at a fraction of the file's size. */
export function outlineOf(info: TypeInfo): string {
  const kind = info.kind === 'recordStruct' ? 'record struct' : info.kind;
  const generics = info.generics.length ? `<${info.generics.join(', ')}>` : '';
  const head = `${info.access === 'public' ? 'public ' : info.access === 'internal' ? '' : `${info.access} `}${kind} ${info.name}${generics}${info.bases.length ? ` : ${info.bases.join(', ')}` : ''}`;
  const visible = info.members.filter((m) => m.access !== 'private' && m.kind !== 'indexer');
  const lines = visible.slice(0, MAX_MEMBERS).map((m) => renderMember(m, info.name)).filter(Boolean);
  if (visible.length > MAX_MEMBERS) lines.push(`// … ${visible.length - MAX_MEMBERS} more members`);
  const ns = info.ns ? `// namespace ${info.ns}\n` : '';
  return `${ns}${head}\n{\n${lines.map((l) => `    ${l}`).join('\n')}\n}\n`;
}

const baseName = (p: string): string => p.replace(/\\/g, '/').split('/').pop() || p;
const fileOf = (info: TypeInfo): string => (info.parts as CsType[])[0]?.file ?? '';
const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase();

/**
 * Cross-file context for inline completion: declaration outlines of the project types that are mentioned near the caret and
 * declared in OTHER files (the current file is already in the prompt). Needs `req.workspace` to be a project index; otherwise it
 * contributes nothing. Pure, synchronous work on data that is already in memory, so it never delays typing noticeably.
 */
export class ProjectTypesSource implements ContextSource {
  readonly id = 'project.types';

  async collect(req: ContextRequest, signal: AbortSignal): Promise<ContextItem[]> {
    if (!isLookup(req.workspace) || req.text === undefined || req.offset === undefined) return [];
    const here = req.path ? norm(req.path) : '';
    const items: ContextItem[] = [];
    const done = new Set<string>();
    let rank = 0;
    for (const name of nearbyTypeNames(req.text, req.offset)) {
      if (signal.aborted || items.length >= MAX_ITEMS) break;
      const infos = req.workspace.typeNamed(name);
      if (infos.length !== 1) continue; // unknown or ambiguous: no guessing
      const info = infos[0];
      const file = fileOf(info);
      if (file && norm(file) === here) continue;
      if (done.has(info.fullName) || info.kind === 'delegate') continue;
      done.add(info.fullName);
      const text = outlineOf(info);
      if (estimateTokens(text) > req.budgetTokens) continue;
      items.push({ id: `type:${info.fullName}`, kind: 'symbol', label: file ? baseName(file) : `${info.name}.cs`, text, priority: Math.max(0.1, 0.8 - rank * 0.05), trim: 'end' });
      rank++;
    }
    return items;
  }
}
