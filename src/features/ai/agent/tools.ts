/**
 * The agent's tools, registered on the AI layer's `ToolRegistry`. Every path goes through the guard, everything read is
 * redacted, editing tools only return an `AiWorkspaceEdit`, and running anything needs the user's approval.
 */
import { ToolRegistry } from '../registry';
import type { AiTool, ToolResult } from '../types';
import { redact } from '../security/secrets';
import { guardPath, lexicalPath } from './guard';
import type { EditSession, SessionHost } from './session';

export interface ToolHost extends SessionHost {
  /** Workspace files, relative, `/` separated. */
  files(): Promise<readonly string[]>;
  search(query: string, isRegex: boolean, signal: AbortSignal): Promise<{ path: string; line: number; text: string }[]>;
  symbols(name: string): Promise<{ name: string; path: string; line: number; container?: string }[]>;
  problems(): { path: string; line: number; severity: string; code: string; message: string }[];
  run(kind: 'build' | 'test', filter: string | undefined, signal: AbortSignal): Promise<{ code: number | null; output: string }>;
}

export const RESULT_LIMIT = 16_000;
const cut = (s: string, max = RESULT_LIMIT): string => (s.length > max ? `${s.slice(0, max)}\n… (cut; narrow the request)` : s);
const tail = (s: string, max = 8000): string => (s.length > max ? `…\n${s.slice(-max)}` : s);
const ok = (content: string): ToolResult => ({ ok: true, content: content || '(nothing)' });

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw new Error(`"${name}" is required.`);
  return v;
};
const num = (v: unknown, fallback: number): number => (Number.isFinite(Number(v)) && v !== null && v !== '' && v !== undefined ? Math.floor(Number(v)) : fallback);

const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const S = { type: 'string' };
const I = { type: 'integer' };

export function createTools(session: EditSession): ToolRegistry {
  const host = session.host as ToolHost;
  /** `false` for paths the guard refuses; used to filter lists and search results. */
  const visibility = async (): Promise<(p: string) => boolean> => {
    const ignored = await host.aiIgnore();
    return (p) => {
      try {
        const rel = lexicalPath(p, host.root());
        return !ignored(rel);
      } catch {
        return false;
      }
    };
  };

  const tools: AiTool[] = [
    {
      name: 'read_file', description: 'Read a workspace file, optionally only lines start_line..end_line. Lines are numbered "12| ".', requiresApproval: false,
      inputSchema: object({ path: S, start_line: I, end_line: I }, ['path']),
      async run(input) {
        const i = input as Record<string, unknown>;
        const path = await guardPath(host, i.path);
        const text = await session.current(path);
        if (text === null) return { ok: false, content: `${path} does not exist.` };
        const lines = redact(text).text.split('\n');
        const from = Math.max(1, num(i.start_line, 1));
        const to = Math.min(lines.length, num(i.end_line, lines.length));
        return ok(cut(`${path} (${lines.length} lines)\n${lines.slice(from - 1, to).map((l, k) => `${from + k}| ${l}`).join('\n')}`));
      },
    },
    {
      name: 'list_files', description: 'List workspace files, optionally under a folder or containing a text in the path.', requiresApproval: false,
      inputSchema: object({ folder: S, contains: S }),
      async run(input) {
        const i = input as Record<string, unknown>;
        const show = await visibility();
        const folder = typeof i.folder === 'string' && !['', '.', '/'].includes(i.folder.trim()) ? `${(await guardPath(host, i.folder)).toLowerCase()}/` : '';
        const has = typeof i.contains === 'string' ? i.contains.toLowerCase() : '';
        const all = (await host.files()).filter((f) => f.toLowerCase().startsWith(folder) && f.toLowerCase().includes(has) && !/(^|\/)(bin|obj|node_modules)\//i.test(f) && show(f));
        return ok(`${all.slice(0, 400).join('\n')}${all.length > 400 ? `\n… ${all.length - 400} more` : ''}`);
      },
    },
    {
      name: 'search', description: 'Search the text of workspace files.', requiresApproval: false,
      inputSchema: object({ query: S, regex: { type: 'boolean' } }, ['query']),
      async run(input, signal) {
        const i = input as Record<string, unknown>;
        const found = await host.search(str(i.query, 'query'), i.regex === true, signal);
        const show = await visibility();
        const out: string[] = [];
        for (const m of found) {
          if (!show(m.path)) continue;
          // A link inside the workspace must not leak a file from outside it.
          try { await guardPath(host, m.path); } catch { continue; }
          out.push(`${m.path}:${m.line}: ${redact(m.text.trim().slice(0, 300)).text}`);
          if (out.length >= 100) break;
        }
        return ok(cut(out.join('\n') || 'No match.'));
      },
    },
    {
      name: 'find_symbol', description: 'Where a type or member is declared.', requiresApproval: false,
      inputSchema: object({ name: S }, ['name']),
      async run(input) {
        const show = await visibility();
        const found = (await host.symbols(str((input as Record<string, unknown>).name, 'name'))).filter((s) => show(s.path));
        return ok(found.slice(0, 40).map((s) => `${s.path}:${s.line} ${s.container ? `${s.container}.` : ''}${s.name}`).join('\n') || 'Not found.');
      },
    },
    {
      name: 'get_diagnostics', description: 'Current errors and warnings (C# language server and last build). Proposed edits are not included until applied.', requiresApproval: false,
      inputSchema: object({ path: S }),
      async run(input) {
        const i = input as Record<string, unknown>;
        const only = typeof i.path === 'string' && i.path ? (await guardPath(host, i.path)).toLowerCase() : null;
        const show = await visibility();
        const found = host.problems().filter((p) => /error|warning/i.test(p.severity) && show(p.path) && (!only || lexicalPath(p.path, host.root()).toLowerCase() === only));
        return ok(found.slice(0, 80).map((p) => `${p.path}:${p.line} ${p.severity} ${p.code}: ${redact(p.message).text}`).join('\n') || 'No errors or warnings.');
      },
    },
    {
      name: 'propose_edit', description: 'Propose replacing one exact block of a file. `search` must be copied from the file and be unique. The user reviews it before anything is written.', requiresApproval: false,
      inputSchema: object({ path: S, search: S, replace: S }, ['path', 'search', 'replace']),
      async run(input) {
        const i = input as Record<string, unknown>;
        if (typeof i.search !== 'string' || typeof i.replace !== 'string') throw new Error('"search" and "replace" are required.');
        const edit = await session.apply({ kind: 'edit', path: str(i.path, 'path'), search: i.search, replace: i.replace });
        return { ok: true, content: 'Recorded for review (not yet written).', edit };
      },
    },
    {
      name: 'create_file', description: 'Propose a new file with the given content. The user reviews it before it is written.', requiresApproval: false,
      inputSchema: object({ path: S, content: S }, ['path', 'content']),
      async run(input) {
        const i = input as Record<string, unknown>;
        if (typeof i.content !== 'string') throw new Error('"content" is required.');
        const edit = await session.apply({ kind: 'create', path: str(i.path, 'path'), content: i.content });
        return { ok: true, content: 'Recorded for review (not yet written).', edit };
      },
    },
    ...(['build', 'test'] as const).map((kind): AiTool => ({
      name: kind === 'build' ? 'run_build' : 'run_tests',
      description: `Run \`dotnet ${kind}\` on the files saved on disk (proposed edits are NOT included). Needs the user's approval.`,
      requiresApproval: true,
      inputSchema: object(kind === 'test' ? { filter: S } : {}),
      async run(input, signal) {
        const filter = (input as Record<string, unknown>).filter;
        if (filter !== undefined && filter !== '' && !(typeof filter === 'string' && /^[\w.~=!|&() ]{1,200}$/.test(filter))) throw new Error('Unsupported test filter.');
        const r = await host.run(kind, (filter as string) || undefined, signal);
        return { ok: r.code === 0, content: `exit code ${r.code ?? 'unknown'}\n${tail(redact(r.output).text)}` };
      },
    })),
  ];

  const registry = new ToolRegistry();
  for (const t of tools) registry.register(t);
  return registry;
}
