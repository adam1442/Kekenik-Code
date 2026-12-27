import { platform } from '@/app/services';
import { dirname, isUnder, join } from '@/platform/path';
import { parseXaml } from '../parser/parse';
import { fkey } from '../project/resources/resourceIndex';
import type { WpfProject } from '../project/core/project';
import type { PreviewBackground, RenderRequest } from './protocol';
import { collectSourceTypes, indexReferenced } from './sourceTypes';
import { removeOldPreviewPngs } from './tempCleanup';
import { pvLoadAssemblies, pvMaxSize, pvPromotion, pvThresholdKb } from './settings';
import { confirmAssemblyTrust, isAssemblyTrusted } from './trust';

export interface ViewParams { width?: number; height?: number; dpi: number; /** Extra render pixels for scaled screens (XP-19). */ density?: number; background: PreviewBackground }
export interface BuiltRequest {
  req: RenderRequest;
  /** Normalised keys of the files this render depends on (App.xaml + merged dictionaries); saving one re-renders. */
  deps: Set<string>;
  /** The same files as paths (also missing ones), for change detection. */
  depFiles?: string[];
  needsBuild: boolean;
  csproj?: string;
  notes: string[];
  /** Assemblies the user was asked about (or would be) and has not confirmed. */
  unconfirmed?: string[];
}

const MAX_DICTS = 64;
const MAX_DEPTH = 5;

async function projectFor(path: string): Promise<WpfProject | undefined> {
  try {
    const { getRuntime } = await import('../project/runtime/service');
    const rt = getRuntime();
    return rt ? (rt.projectFor(path) ?? (await rt.ensureProject(path))) : undefined;
  } catch {
    return undefined;
  }
}

type Buffer = { path: string; text: string };

/** Walks the merged dictionaries below `root` (unsaved buffers first); `found` gets each file once, dependencies first. */
function walkMerged(p: WpfProject, root: ReturnType<WpfProject['res']['scanLive']> | undefined, from: string, seen: Set<string>, buffers: readonly Buffer[], found: string[]): void {
  const live = new Map(buffers.map((b) => [fkey(b.path), b.text]));
  const visit = (file: typeof root, at: string, depth: number): void => {
    if (!file || depth > MAX_DEPTH) return;
    for (const d of file.dicts) {
      for (const m of d.merged) {
        const r = p.res.resolveSource(m.source, at, p.env());
        if (!r.path || seen.has(fkey(r.path)) || found.length >= MAX_DICTS) continue;
        seen.add(fkey(r.path));
        const text = live.get(fkey(r.path));
        visit(text !== undefined ? p.res.scanLive(r.path, parseXaml(text, 0)) : (r.file ?? p.res.getFile(r.path)), r.path, depth + 1);
        found.push(r.path);
      }
    }
  };
  visit(root, from, 0);
}

/** Merged dictionaries of the buffer, dependencies first (later wins on the host), resolved by the ResourceIndex. */
export function resolveDictionaries(p: WpfProject, path: string, text: string, appPath?: string, buffers: readonly Buffer[] = []): string[] {
  const out: string[] = [];
  const seen = new Set<string>([fkey(path), ...(appPath ? [fkey(appPath)] : [])]);
  walkMerged(p, p.res.scanLive(path, parseXaml(text, 0)), path, seen, buffers, out);
  return out;
}

/** Everything App.xaml merges. The host follows these itself; the editor only needs them to know when to re-render. */
export function appDictionaries(p: WpfProject, appPath: string, buffers: readonly Buffer[] = []): string[] {
  const out: string[] = [];
  const text = buffers.find((b) => fkey(b.path) === fkey(appPath))?.text;
  walkMerged(p, text !== undefined ? p.res.scanLive(appPath, parseXaml(text, 0)) : (p.res.getFile(appPath) ?? p.res.appFile()), appPath, new Set([fkey(appPath)]), buffers, out);
  return out;
}

const exists = async (path: string): Promise<number | null> => {
  try {
    const s = await platform().fs.stat(path);
    return s ? s.mtimeMs : null;
  } catch {
    return null;
  }
};

/** `win-x64`, `win10-arm64`, `linux-x64`, …: the extra folder a RuntimeIdentifier adds below the target framework. */
const RID_DIR = /^(win|linux|osx)[0-9.]*(-[a-z0-9]+)+$/i;

/** `net48`, `net472`, `net35`: .NET Framework (modern target frameworks have a dot: `net8.0`, `netstandard2.0`). */
const NETFX_DIR = /^net[1-4]\d{1,2}$/i;

/** The .NET Framework folder an output sits in (`…/net48/App.exe`, `…/net48/win-x86/App.exe`), else null. */
export function netFrameworkTfm(path: string): string | null {
  return path.split(/[\\/]/).slice(-3, -1).find((s) => NETFX_DIR.test(s)) ?? null;
}

/** `dotnet msbuild` answers per csproj, "not found" included: asking takes seconds and happens for every unbuilt render. */
const msbuildTargets = new Map<string, { mtime: number | null; path: string | null }>();
/** A build finished (successful or not): outputs may have appeared or moved. */
export function clearOutputCache(): void {
  msbuildTargets.clear();
}

async function msbuildTarget(root: string, csproj: string): Promise<string | null> {
  const mtime = await exists(csproj);
  const hit = msbuildTargets.get(csproj);
  if (hit && hit.mtime === mtime && (hit.path === null || (await exists(hit.path)) !== null)) return hit.path;
  let path: string | null = null;
  try {
    const r = await platform().process.run({ command: 'dotnet', args: ['msbuild', csproj, '-getProperty:TargetPath', '-nologo'], cwd: root, timeoutMs: 25_000 });
    const p = r.stdout.trim().split(/\r?\n/).pop()?.trim();
    if (r.code === 0 && p && (await exists(p)) !== null) path = p.replace(/\\/g, '/');
  } catch { /* dotnet not available */ }
  msbuildTargets.set(csproj, { mtime, path });
  return path;
}

/**
 * Newest bin/<Debug|Release>/<tfm>[/<rid>] output (a modern .NET one before any .NET Framework one, which the host can only
 * partly load), else `dotnet msbuild -getProperty:TargetPath` (unless `msbuild` is false).
 * Inside one folder `<assembly>.dll` always wins: on .NET (Core) the `.exe` next to it is the native apphost (often newer
 * than the dll) and cannot be loaded. The `.exe` is the managed assembly only when there is no dll (.NET Framework).
 */
export async function findOutputAssembly(root: string, assembly: string, csproj: string, msbuild = true): Promise<string | null> {
  const fs = platform().fs;
  let best: { path: string; m: number; fx: boolean } | null = null;
  const consider = async (dir: string): Promise<void> => {
    for (const ext of ['.dll', '.exe']) {
      const f = join(dir, `${assembly}${ext}`);
      const m = await exists(f);
      if (m === null) continue;
      const fx = netFrameworkTfm(f) !== null;
      if (!best || (fx === best.fx ? m > best.m : best.fx)) best = { path: f, m, fx };
      return;
    }
  };
  for (const cfg of ['Debug', 'Release']) {
    let entries;
    try {
      entries = await fs.readDir(join(root, 'bin', cfg));
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.kind !== 'dir') continue;
      await consider(e.path);
      for (const sub of await fs.readDir(e.path).catch(() => [])) {
        if (sub.kind === 'dir' && RID_DIR.test(sub.name)) await consider(sub.path);
      }
    }
  }
  const found = best as { path: string } | null;
  if (found) return found.path;
  return msbuild ? msbuildTarget(root, csproj) : null;
}

/**
 * A class library's own output usually lacks its NuGet dependencies. Offers the output folders of workspace projects that
 * reference it. Each folder belongs to another project, so it needs that project's own assembly confirmation.
 */
async function referencingDirs(csproj: string, askTrust: boolean, notes: string[], unconfirmed: string[]): Promise<string[]> {
  const dirs: string[] = [];
  try {
    const { referencingProjects } = await import('./referencers');
    for (const r of await referencingProjects(csproj)) {
      if (dirs.length >= 3) break;
      const out = await findOutputAssembly(r.root, r.assembly, r.path, false);
      if (!out) continue;
      if ((await isAssemblyTrusted(r.root)) || (askTrust && (await confirmAssemblyTrust(r.root)))) dirs.push(dirname(out));
      else {
        unconfirmed.push(r.assembly);
        notes.push(`Dependencies from the output of ${r.assembly} are not used (that project was not confirmed).`);
      }
    }
  } catch { /* the project model is unavailable: the host reports missing dependencies by name */ }
  return dirs;
}

/** Unsaved .xaml buffers of the project(s) (without a project: below the file's folder), other than the previewed file. */
async function unsavedBuffers(p: WpfProject | undefined, path: string): Promise<Buffer[]> {
  try {
    const { getDocState, listDocs } = await import('@/features/editor/service/documents');
    const roots = p ? p.roots.map((r) => r.root) : [dirname(path)];
    return listDocs()
      .filter((d) => /\.xaml$/i.test(d.path) && fkey(d.path) !== fkey(path) && !d.model.isDisposed() && getDocState(d.path)?.dirty === true && roots.some((r) => isUnder(r, d.path, true)))
      .map((d) => ({ path: d.path, text: d.model.getValue() }));
  } catch {
    return [];
  }
}

/** Project UserControls / custom controls, so the host can show them without loading assemblies. */
async function addSourceTypes(req: RenderRequest, p: WpfProject, path: string, text: string): Promise<void> {
  if (!p.ready) {
    const [{ getRuntime }, { fileIndex }] = await Promise.all([import('../project/runtime/service'), import('@/features/project/fileIndex')]);
    const rt = getRuntime();
    if (rt) await indexReferenced(p, text, fileIndex.files().filter((f) => /\.(xaml|cs)$/i.test(f) && !/(^|[/\\])(bin|obj)[/\\]/i.test(f)).map((f) => fileIndex.absolute(f)), (f) => rt.readText(f));
  }
  const sourceTypes = collectSourceTypes(p);
  if (!sourceTypes.length) return;
  Object.assign(req, { sourceTypes, projectDirs: p.roots.map((r) => r.root) });
}

let tempDir: string | undefined;
async function ensureTempDir(): Promise<string | undefined> {
  if (tempDir) return tempDir;
  if (!platform().system.capabilities.nativeFs) return undefined;
  try {
    const info = await platform().system.info();
    const d = join(info.appDataDir, 'xaml-preview-tmp');
    await platform().fs.mkdir(d, true);
    tempDir = d;
    void removeOldPreviewPngs(d);
  } catch { /* inline PNGs only */ }
  return tempDir;
}

/** Assembles the render request from the live buffer + the project model. Assemblies only when opted in AND trusted (user is asked once). */
export async function buildRequest(path: string, text: string, view: ViewParams, opts: { askTrust: boolean }): Promise<BuiltRequest> {
  const p = await projectFor(path);
  const deps = new Set<string>();
  const notes: string[] = [];
  const max = pvMaxSize();
  const req: RenderRequest = {
    xamlText: text, xamlPath: path, loadAssemblies: false, trusted: false, assemblyState: 'off', dpi: Math.round(96 * (view.density ?? 1) * view.dpi / 100), background: 'transparent',
    width: view.width ? Math.min(max, view.width) : undefined, height: view.height ? Math.min(max, view.height) : undefined,
    options: { promoteDesignAttributes: pvPromotion(), tolerateUnknownTypes: true, assignUids: true, pngInlineLimitKb: pvThresholdKb(), tempDir: await ensureTempDir() },
  };
  let needsBuild = false;
  const unconfirmed: string[] = [];
  let csproj: string | undefined;
  const depFiles: string[] = [];
  const depend = (f: string): void => {
    deps.add(fkey(f));
    depFiles.push(f);
  };
  const buffers = await unsavedBuffers(p, path);
  if (buffers.length) req.sourceBuffers = buffers;
  if (p) {
    req.projectDir = p.info.root;
    const app = p.res.appFile()?.path;
    if (app) {
      req.appXamlPath = app;
      depend(app);
      try {
        for (const d of appDictionaries(p, app, buffers)) depend(d);
      } catch { notes.push('Could not follow the dictionaries of App.xaml.'); }
    }
    try {
      const dicts = resolveDictionaries(p, path, text, app, buffers);
      if (dicts.length) req.resourceDictionaries = dicts;
      for (const d of dicts) depend(d);
    } catch { notes.push('Could not resolve merged dictionaries; the host resolves them itself.'); }
    csproj = p.info.path;
    try {
      await addSourceTypes(req, p, path, text);
    } catch { notes.push('Project controls could not be listed; they may show as placeholders.'); }
    if (pvLoadAssemblies()) {
      const trusted = (await isAssemblyTrusted(p.info.root)) || (opts.askTrust && (await confirmAssemblyTrust(p.info.root)));
      if (trusted) {
        const dll = await findOutputAssembly(p.info.root, p.info.assembly, p.info.path);
        if (dll) {
          const fx = netFrameworkTfm(dll);
          if (fx) notes.push(`${p.info.assembly} is built for .NET Framework (${fx}). The preview host runs on modern .NET, so some project types may not load; add a netX.0-windows target and build to preview them.`);
          const assemblyDirs = [dirname(dll), ...(await referencingDirs(p.info.path, opts.askTrust, notes, unconfirmed))];
          Object.assign(req, { loadAssemblies: true, trusted: true, assemblyState: undefined, assemblyPaths: [dll], assemblyDirs });
        } else {
          req.assemblyState = 'notBuilt';
          needsBuild = true;
          notes.push('Project assemblies are not built yet.');
        }
      } else {
        req.assemblyState = 'untrusted';
        unconfirmed.push(p.info.assembly);
        notes.push('Project assemblies are not loaded (workspace not confirmed).');
      }
    }
  } else notes.push('No WPF project found for this file; rendering with the file only.');
  return { req, deps, depFiles, needsBuild, csproj, notes, unconfirmed };
}
