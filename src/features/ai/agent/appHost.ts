/** The running app behind the agent. Loaded with the chat panel; nothing starts until a tool or an Accept runs. */
import { invoke } from '@tauri-apps/api/core';
import { platform } from '@/app/services';
import { decodeBytes } from '@/features/editor/io/encoding';
import { EditorService } from '@/features/editor/service/EditorService';
import { isPathOpen } from '@/features/editor/service/groupsStore';
import { getDocState } from '@/features/editor/service/documents';
import { applyWorkspaceEdit } from '@/features/lsp/applyWorkspaceEdit';
import type { WorkspaceEdit } from '@/features/lsp/types';
import { fileIndex } from '@/features/project/fileIndex';
import { getEngine } from '@/features/smartcomplete/bridge';
import { isTrusted } from '@/features/trust/trustCore';
import { join, relative, toFileUri } from '@/platform/path';
import { useWorkspace } from '@/state/workspace.store';
import { appHost as refs } from '../refs/host';
import { insideRoot } from '../refs/resolve';
import type { ChangeIo, FileOp } from './changes';
import type { AgentDeps } from './deps';
import { guardPath } from './guard';
import { toLf, toTextEdits } from './diff';
import { styleNotes } from './styleNotes';
import type { ToolHost } from './tools';

const MAX_READ = 1_000_000;
const MAX_OUTPUT = 60_000;
const native = (): boolean => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
const root = (): string | undefined => useWorkspace.getState().root;
const absolute = (rel: string): string => join(root() ?? '', rel);

async function read(rel: string): Promise<string | null> {
  const path = absolute(rel);
  const model = isPathOpen(path) && EditorService.monacoReady ? EditorService.getModel(toFileUri(path)) : null;
  if (model) return model.getValue();
  const stat = await platform().fs.stat(path);
  if (!stat) return null;
  if (stat.kind === 'dir' || stat.size > MAX_READ) throw new Error(`${rel} is a folder or too large.`);
  const text = decodeBytes(await platform().fs.readBytes(path)).text;
  if (text.includes('\u0000')) throw new Error(`${rel} is not a text file.`);
  return text;
}

const run: ToolHost['run'] = async (kind, filter, signal) => {
  const cwd = root();
  if (!cwd) throw new Error('No folder is open.');
  if (!isTrusted()) throw new Error('The workspace is in Restricted Mode; nothing is run.');
  const proc = await platform().process.spawn({ command: 'dotnet', args: [kind, '--nologo', ...(filter ? ['--filter', filter] : [])], cwd, killTreeOnExit: true });
  let output = '';
  const decoders = [new TextDecoder(), new TextDecoder()];
  const collect = (d: TextDecoder) => (chunk: Uint8Array) => { output = (output + d.decode(chunk, { stream: true })).slice(-MAX_OUTPUT); };
  const offOut = proc.onStdout(collect(decoders[0]!));
  const offErr = proc.onStderr(collect(decoders[1]!));
  const kill = () => void proc.kill(true);
  signal.addEventListener('abort', kill, { once: true });
  if (signal.aborted) kill();
  try {
    return { code: await proc.exited, output };
  } finally {
    signal.removeEventListener('abort', kill);
    offOut();
    offErr();
  }
};

const host: ToolHost = {
  root,
  async realPath(rel) {
    const r = root();
    // The browser preview has no links to follow.
    return r && native() ? invoke<string | null>('ai_workspace_resolve', { root: r, path: rel }) : rel;
  },
  aiIgnore: () => refs.aiIgnore(),
  read,
  files: () => refs.files(),
  async search(query, isRegex, signal) {
    const r = root();
    if (!r) return [];
    const out: { path: string; line: number; text: string }[] = [];
    const q = { root: r, pattern: query, isRegex, caseSensitive: false, wholeWord: false, respectGitignore: true, maxResults: 200 };
    for await (const batch of platform().search.findInFiles(q, signal)) {
      for (const m of batch) out.push({ path: relative(r, m.path).replace(/\\/g, '/'), line: m.line, text: m.preview });
      if (out.length >= 200) break;
    }
    return out;
  },
  async symbols(name) {
    return (await refs.symbols(name)).map((s) => ({ ...s, path: insideRoot(s.path, root()) ?? s.path }));
  },
  problems: () => refs.problems().map((p) => ({ ...p, path: insideRoot(p.path, root()) ?? p.path })),
  async run(kind, filter, signal) {
    const r = await run(kind, filter, signal);
    const unsaved = EditorService.listOpenModels().some((m) => getDocState(m.uri.fsPath)?.dirty);
    return unsaved ? { ...r, output: `${r.output}\nNote: some open files have unsaved changes that were not part of this run.` } : r;
  },
};

const position = (p: { line: number; character: number }) => ({ line: p.line, character: p.character });

/** One `WorkspaceEdit` for all operations: one entry in "Undo Last Workspace Edit", one Ctrl+Z per open file. */
const io: ChangeIo = {
  async read(rel) {
    const text = await read(rel);
    return text === null ? null : toLf(text);
  },
  async apply(ops: FileOp[]) {
    // Checked again at write time: a link may have been swapped since the proposal (or the chat file edited).
    for (const op of ops) if ((await guardPath(host, op.path, true)).toLowerCase() !== op.path.toLowerCase()) throw new Error(`${op.path} is not a plain workspace path.`);
    const changes: NonNullable<WorkspaceEdit['documentChanges']> = [];
    let opened = 0;
    for (const op of ops) {
      const path = absolute(op.path);
      const uri = toFileUri(path);
      if (op.after === null) { changes.push({ kind: 'delete', uri }); continue; }
      if (op.before === null) changes.push({ kind: 'create', uri });
      // Opened so the change can be seen, undone with Ctrl+Z and analysed by the language server.
      else if (opened++ < 12) await EditorService.openFile(path, { activate: false });
      changes.push({ textDocument: { uri, version: null }, edits: toTextEdits(op.path, op.before ?? '', op.after).map((e) => ({ range: { start: position(e.range.start), end: position(e.range.end) }, newText: e.newText })) });
    }
    const r = await applyWorkspaceEdit({ documentChanges: changes }, { label: 'AI changes', verb: 'Applied', toast: false });
    if (!r.applied) throw new Error(r.failureReason ?? 'The change could not be applied.');
    // A reverted new file must not stay behind as a deleted tab.
    for (const op of ops) if (op.after === null && !getDocState(absolute(op.path))?.dirty) await EditorService.closeTab(absolute(op.path));
    const created = ops.find((o) => o.before === null);
    if (created) await EditorService.openFile(absolute(created.path));
  },
};

export const appAgent: AgentDeps = {
  host,
  io,
  style: (path, text) => {
    const engine = getEngine();
    return engine ? styleNotes(engine.resolve(path, text)) : '';
  },
  errors(paths) {
    const wanted = new Set(paths.map((p) => p.toLowerCase()));
    return host.problems().filter((p) => /error/i.test(p.severity) && wanted.has(p.path.toLowerCase())).map((p) => `${p.path}: ${p.code} ${p.message}`);
  },
  settle: () => new Promise((r) => setTimeout(r, 3500)),
  activePath: () => refs.active()?.path.replace(/\\/g, '/'),
};
