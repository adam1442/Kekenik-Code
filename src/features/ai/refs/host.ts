/** `RefHost` of the running app. Loaded with the chat panel only; it starts nothing on its own. */
import { platform } from '@/app/services';
import { join, normalizeKey, relative, toFileUri } from '@/platform/path';
import { useBuild } from '@/features/build/buildStore';
import { problemsFiles } from '@/features/diagnostics/view';
import { EditorService } from '@/features/editor/service/EditorService';
import { useGroups } from '@/features/editor/service/groupsStore';
import { gitText } from '@/features/git/cli/runner';
import { useDiagnostics } from '@/features/lsp/stores/diagnosticsStore';
import { useLanguageServerStatus } from '@/features/lsp/stores/statusStore';
import { LspService } from '@/features/lsp/service';
import { flattenExtraProblems, useExtraProblems } from '@/features/problems/extra';
import { mergeProblems } from '@/features/problems/model';
import { fileIndex } from '@/features/project/fileIndex';
import { useProjects } from '@/features/project/projectStore';
import { typeIndex } from '@/features/search/providers/typeIndex';
import { getLive } from '@/features/terminal/xtermView';
import { useTerminals } from '@/features/terminal/terminalStore';
import { useWorkspace } from '@/state/workspace.store';
import { CancellationTokenSource } from '@/core/async';
import type { MapProject } from '../project/awareness';
import { parseAiIgnore } from '../security/secrets';
import type { HostSymbol, RefHost } from './resolve';

const MAX_READ = 400_000;
const root = (): string | undefined => useWorkspace.getState().root;
const slash = (p: string): string => p.replace(/\\/g, '/');
const abs = (p: string): string => (/^([A-Za-z]:|[\\/])/.test(p) ? p : join(root() ?? '', p));

function activePath(): string | undefined {
  const g = useGroups.getState();
  return g.groups[g.focused]?.active ?? undefined;
}

async function read(path: string): Promise<string | null> {
  const full = abs(path);
  const open = EditorService.monacoReady ? EditorService.getModel(toFileUri(full)) : null;
  if (open) return open.getValue();
  try {
    const stat = await platform().fs.stat(full);
    if (!stat || stat.kind === 'dir' || stat.size > MAX_READ) return null;
    const text = new TextDecoder().decode(await platform().fs.readBytes(full));
    return text.includes('\u0000') ? null : text;
  } catch {
    return null;
  }
}

/** Every loaded project as the awareness layer and the TFM rules see it. */
export function projectList(): (MapProject & { wpf: boolean; path: string })[] {
  const base = root();
  return Object.values(useProjects.getState().models).map((m) => {
    const dir = slash(m.path).replace(/\/[^/]*$/, '');
    const rel = base ? slash(relative(base, dir)) : dir;
    return {
      path: m.path, name: m.name, dir: rel === '.' ? '' : rel, targetFrameworks: m.targetFrameworks, langVersion: m.langVersion, kind: m.kind,
      wpf: m.kind === 'wpf' || String(m.properties.UseWPF ?? '').toLowerCase() === 'true',
      references: m.projectRefs.map((r) => slash(r).replace(/^.*\//, '').replace(/\.\w+proj$/i, '')),
      packages: m.packageRefs.map((p) => p.id),
    };
  });
}

async function symbols(name: string): Promise<HostSymbol[]> {
  const out: HostSymbol[] = [];
  if (useLanguageServerStatus.getState().state === 'ready') {
    const cts = new CancellationTokenSource();
    const timer = setTimeout(() => cts.cancel(), 2500);
    try {
      for (const s of await LspService.workspaceSymbols(name, cts.token)) if (s.path) out.push({ name: s.name, container: s.containerName, path: s.path, line: s.startLine > 1 ? s.startLine : s.nameLine, endLine: s.endLine });
    } catch {
      // the local index below answers
    } finally {
      clearTimeout(timer);
    }
  }
  if (!out.some((s) => s.name === name || s.name.startsWith(`${name}(`))) {
    const scan = new AbortController();
    const timer = setTimeout(() => scan.abort(), 3000);
    await typeIndex.ensure(scan.signal);
    clearTimeout(timer);
    scan.abort();
    for (const s of typeIndex.all()) if (s.name === name) out.push({ name: s.name, container: s.container, path: s.path, line: s.line });
  }
  return out;
}

async function searchSymbols(query: string): Promise<HostSymbol[]> {
  if (useLanguageServerStatus.getState().state === 'ready') {
    const found = await LspService.workspaceSymbols(query).catch(() => []);
    if (found.length) return found.flatMap((s) => (s.path ? [{ name: s.name, container: s.containerName, path: EditorService.relativePath(s.path), line: s.nameLine }] : []));
  }
  const scan = new AbortController();
  const timer = setTimeout(() => scan.abort(), 1500);
  await typeIndex.ensure(scan.signal);
  clearTimeout(timer);
  scan.abort();
  const q = query.toLowerCase();
  return typeIndex.all().filter((s) => s.name.toLowerCase().includes(q)).slice(0, 30)
    .map((s) => ({ name: s.name, container: s.container, path: EditorService.relativePath(s.path), line: s.line }));
}

export const appHost: RefHost = {
  searchSymbols,
  root,
  active() {
    const g = useGroups.getState();
    const path = activePath();
    const editor = EditorService.getEditorForGroup(g.focused);
    const model = editor?.getModel();
    if (!editor || !model || !path) return null;
    const sel = editor.getSelection();
    return {
      path: EditorService.relativePath(path), text: model.getValue(), language: model.getLanguageId(),
      ...(sel && !sel.isEmpty() ? { selection: { text: model.getValueInRange(sel), startLine: sel.startLineNumber, endLine: sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber } } : {}),
    };
  },
  read,
  async files() {
    return fileIndex.files();
  },
  problems() {
    return mergeProblems(problemsFiles(Object.values(useDiagnostics.getState().files)), useBuild.getState().summary.diagnostics, flattenExtraProblems(useExtraProblems.getState().owners));
  },
  async gitDiff() {
    const dir = root();
    if (!dir) return '';
    try {
      return await gitText(dir, ['diff', 'HEAD', '--no-color', '--no-ext-diff', '--relative'], { quiet: true });
    } catch {
      return '';
    }
  },
  terminal() {
    const id = useTerminals.getState().activeId;
    const term = id ? getLive(id)?.term : undefined;
    if (!term) return '';
    if (term.hasSelection()) return term.getSelection();
    const buffer = term.buffer.active;
    const lines: string[] = [];
    for (let i = Math.max(0, buffer.length - 150); i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '');
    return lines.join('\n').trimEnd();
  },
  symbols,
  projects: projectList,
  async aiIgnore() {
    const dir = root();
    const text = dir ? await read(join(dir, '.aiignore')) : null;
    return parseAiIgnore(text ?? '');
  },
};
