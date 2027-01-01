import type * as M from 'monaco-editor';
import { getDoc, listDocs } from '@/features/editor/service/documents';
import type { SmartEngine, EngineSources, Unsub } from '../engine';
import { decodeBytes } from '@/features/editor/io/encoding';
import { IndexBuilder, MAX_FILE_BYTES } from '../index/builder';
import { CrashGuard } from '../index/crashGuard';
import { heapGuard, scanLimits } from '../index/limits';
import { WorkerParser, type FileParser } from '../index/parserClient';
import { ProjectScan } from '../index/scan';
import { ProjectIndex } from '../index/projectIndex';
import type { SmartSettings } from '../settings';
import type { SmartStorage } from '../storage';
import { fromEditorConfig } from '../style/resolve';
import type { StyleValues } from '../style/model';
import { ArgsSource } from '../sources/args';
import { AssignSource } from '../sources/assign';
import { BodySource } from '../sources/body';
import { LinesSource } from '../sources/lines';
import { GuardSource } from '../sources/guard';
import { MvvmSource } from '../sources/mvvm';
import { NgramSource } from '../sources/ngram';
import { RepeatSource } from '../sources/repeat';
import { BehaviorStats, sanitizeBehavior } from './behavior';
import { buildContext, releaseAnalysis } from './context';
import { createGate, RoslynCandidates } from './gate';
import { useSmartStatus } from '../statusStore';
import { GhostDiagnostics } from './diag';
import { registerGhostProvider, type SelectedItem } from './monaco';
import { GhostOrchestrator } from './orchestrator';
import type { CompletionContext, SuggestionSource } from './types';

const BEHAVIOR_FILE = 'behavior.json';
const INLINE_CONTROLLER_ID = 'editor.contrib.inlineCompletionsController';
const MAX_CHARS = 256_000;
export const MB = 1024 * 1024;

export interface RuntimeDeps {
  monaco: typeof M;
  engine: SmartEngine;
  storage: SmartStorage;
  sources: EngineSources;
  settings(): SmartSettings;
  powerSave(): boolean;
  fs: { readDir(p: string): Promise<{ name: string; path: string; kind: 'file' | 'dir' | 'symlink'; size?: number }[]>; readBytes(p: string): Promise<Uint8Array> };
  noteInsertion(model: M.editor.ITextModel, text: string, startLine: number, endLine: number): void;
  /** Roslyn completion labels, forwarded from the completion adapter hook. */
  onCandidates(sink: ((labels: string[]) => void) | null): void;
  /** Extra sources (layer 2: model-backed). */
  extraSources?(): SuggestionSource[];
  /** Resolves when the project and the language server are ready (default: at once). */
  whenReady?(signal: AbortSignal): Promise<void>;
  /** The previous project scan crashed the app: switch the option off and tell the user. */
  onIndexCrash?(): void;
  /** Test seams. */
  parser?: FileParser;
  guard?: CrashGuard;
}

/** Open / saved files above this size are parsed in the worker: parsing them here would stall typing. */
const ASYNC_PARSE_CHARS = 30_000;
const TYPING_PAUSE_MS = 1500;

/**
 * Everything ghost text needs while `smart.ghostText` is on. `stop()` frees the index, cache, candidates and the behaviour data
 * and removes the Monaco provider, listeners and timers (tests assert this).
 */
export class GhostRuntime {
  index: ProjectIndex;
  readonly candidates = new RoslynCandidates();
  readonly behavior: BehaviorStats;
  readonly orchestrator: GhostOrchestrator;
  /** Why nothing was suggested; filled only while `smart.ghostDebug` is on. */
  readonly diagnostics = new GhostDiagnostics();
  private builder: ProjectScan | null = null;
  private readonly parser: FileParser;
  private readonly guard: CrashGuard;
  private typedAt = 0;
  private parsing = new Set<string>();
  private subs: Unsub[] = [];
  private provider: M.IDisposable | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private styleCache = new Map<string, { at: number; values: StyleValues | null }>();
  private lastIndexed = new Map<string, string>();
  private lastIndexedAt = new Map<string, number>();
  private stopped = false;
  /** behavior.json was written by a newer version / could not be read: keep the statistics in memory, never overwrite the file. */
  private readOnly = false;
  notice: string | null = null;
  private mode: 'project' | 'file';
  private readonly resetHook = (): Promise<void> => this.resetBehavior();

  private constructor(private readonly deps: RuntimeDeps, behavior: BehaviorStats) {
    this.behavior = behavior;
    this.parser = deps.parser ?? new WorkerParser();
    this.guard = deps.guard ?? new CrashGuard(deps.storage);
    this.mode = deps.settings().projectIndex ? 'project' : 'file';
    this.index = this.newIndex();
    const s = (): SmartSettings => deps.settings();
    const gate = createGate({ candidates: this.candidates });
    const sources: SuggestionSource[] = [
      new GuardSource(() => s().patterns), new BodySource(() => s().patterns), new RepeatSource(() => s().patterns), new MvvmSource(() => s().patterns), new NgramSource(() => s().patterns),
      new AssignSource(() => s().patterns), new ArgsSource(() => s().patterns), new LinesSource(() => s().patterns),
    ];
    this.orchestrator = new GhostOrchestrator({
      sources: () => (s().ghostText ? [...sources, ...(deps.extraSources?.() ?? [])] : []),
      style: (ctx) => this.styleFor(ctx.path, ctx.text),
      behavior: () => (s().behaviorLearning ? this.behavior : null),
      gate,
      diag: () => (s().ghostDebug ? this.diagnostics : null),
      delayMs: () => s().ghostDelayMs,
      version: () => this.index.version,
      onFeedback: () => this.scheduleSave(),
    });
  }

  static async start(deps: RuntimeDeps): Promise<GhostRuntime> {
    // Idempotent: normally already loaded by the Monaco loader (before the first editor existed).
    await import('./monacoContribution');
    const loaded = await deps.storage.load(BEHAVIOR_FILE, 'behavior', sanitizeBehavior);
    const rt = new GhostRuntime(deps, new BehaviorStats(loaded.data ?? undefined));
    rt.readOnly = loaded.state === 'newer-schema' || loaded.state === 'io-error';
    rt.attach();
    // Editors created before the contribution was loaded have no inline-completions controller: tell the user instead of failing silently.
    if (deps.monaco.editor.getEditors().some((ed) => !ed.getContribution(INLINE_CONTROLLER_ID))) {
      rt.notice = 'Ghost text appears in editors opened from now on. Reopen the open editor tabs to enable it there.';
      if (useSmartStatus.getState().message === null) useSmartStatus.setState({ message: rt.notice });
    }
    return rt;
  }

  private newIndex(): ProjectIndex { return new ProjectIndex({ maxBytes: this.deps.settings().indexMemoryMb * MB, mode: this.mode }); }

  private attach(): void {
    const { deps } = this;
    this.provider = registerGhostProvider(deps.monaco, {
      orchestrator: this.orchestrator,
      buildContext: (model, pos, trigger, selected) => this.contextFor(model, pos, trigger, selected),
      note: (code) => { if (deps.settings().ghostDebug) this.diagnostics.note('editor', code); },
      onAccepted: (model, text, a, b) => deps.noteInsertion(model, text, a, b),
    });
    deps.onCandidates((labels) => this.candidates.add(labels));
    deps.engine.resetHooks.add(this.resetHook);
    this.configure();
  }

  /** (Re)applies `projectIndex` / memory settings: the index is rebuilt in the right mode, or freed down to the current file. */
  configure(): void {
    if (this.stopped) return;
    const s = this.deps.settings();
    const want: 'project' | 'file' = s.projectIndex ? 'project' : 'file';
    if (want !== this.mode) {
      this.stopIndexing();
      this.index.dispose();
      this.mode = want;
      this.index = this.newIndex();
      this.lastIndexed.clear();
    }
    const wantBytes = s.indexMemoryMb * MB;
    if (wantBytes !== this.index.maxBytes) {
      if (wantBytes > this.index.maxBytes && this.index.state === 'capped') this.rebuildIndex(); // the extra room is only used by scanning again
      else this.index.setMaxBytes(wantBytes);
    }
    if (this.mode === 'project' && !this.builder) {
      const { sources } = this.deps;
      this.builder = this.newScan();
      this.builder.start();
      useSmartStatus.setState({ cancelIndex: () => this.cancelIndexing() });
      this.subs.push(
        sources.onDocSaved((e) => {
          if (this.mode !== 'project' || this.deps.powerSave()) return; // Power Save: no background analysis
          try {
            if (/\.cs$/i.test(e.path)) this.indexText(e.path, e.getText());
            else if (/\.xaml$/i.test(e.path)) this.index.setXaml(e.path, e.getText()); // view ↔ view-model links follow edits
          } catch { /* index trouble must not surface */ }
        }),
        sources.onWorkspace(() => { this.rebuildIndex(); this.configure(); }),
      );
    }
    this.orchestrator.invalidate();
  }

  private newScan(): ProjectScan {
    const { fs, sources } = this.deps;
    const index = this.index;
    return new ProjectScan({
      guard: this.guard,
      whenReady: this.deps.whenReady?.bind(this.deps),
      onStatus: (status) => useSmartStatus.setState({ index: status }),
      onIdle: () => this.parser.release(),
      onCrashDetected: () => this.deps.onIndexCrash?.(),
      createBuilder: (events) => new IndexBuilder(index, {
        root: () => sources.currentRoot(),
        readDir: (p) => fs.readDir(p),
        // the same decoding as when the file is opened in the editor (BOM, UTF-16 with / without BOM, UTF-8, legacy Windows-1256 fallback);
        // the byte limit applies before decoding, the character limit (builder) after it
        readText: async (p) => { const bytes = await fs.readBytes(p); return bytes.length > MAX_FILE_BYTES ? '' : decodeBytes(bytes).text; },
        parse: (path, text) => this.parser.parse(path, text),
        limits: scanLimits(),
        memoryExceeded: heapGuard(this.deps.settings().indexMemoryMb * 3 * MB),
        busy: () => Date.now() - this.typedAt < TYPING_PAUSE_MS,
        powerSave: () => this.deps.powerSave(),
        ...events,
      }),
    });
  }

  /** Stops the running scan (status bar menu); what is already indexed stays usable. */
  cancelIndexing(): void {
    if (!this.builder) return;
    this.builder.stop();
    this.index.markReady();
    useSmartStatus.setState({ index: { phase: 'stopped', done: 0, total: 0, note: 'indexing was stopped' } });
  }

  /** (Re)indexes one open or saved file; big ones go through the worker and arrive a moment later. */
  private indexText(path: string, text: string, stamp?: string, opts: { ngram?: boolean } = {}): void {
    if (text.length <= ASYNC_PARSE_CHARS) { this.index.setCs(path, text, stamp, opts); return; }
    if (this.parsing.has(path)) { this.lastIndexed.delete(path); return; } // sent again with the next request
    const index = this.index;
    this.parsing.add(path);
    this.parser.parse(path, text, { stamp, ngram: opts.ngram })
      .then((parsed) => { if (index === this.index && !this.stopped) index.apply(parsed, opts); })
      .catch(() => undefined)
      .finally(() => this.parsing.delete(path));
  }

  /** Frees every index structure and starts an empty index in the current mode (workspace switch, raised limit after a capped scan). */
  private rebuildIndex(): void {
    this.stopIndexing();
    this.index.dispose();
    this.index = this.newIndex();
    this.lastIndexed.clear();
    this.lastIndexedAt.clear();
  }

  private stopIndexing(): void {
    this.builder?.stop();
    this.builder = null;
    for (const u of this.subs.splice(0)) u();
    useSmartStatus.setState({ index: null, cancelIndex: null });
  }

  private pathOf(model: M.editor.ITextModel): string {
    return listDocs().find((d) => d.model === model)?.path ?? model.uri.fsPath ?? model.uri.path;
  }

  private styleFor(path: string, text: string): StyleValues | null {
    const hit = this.styleCache.get(path);
    const t = Date.now();
    if (hit && t - hit.at < 4000) return hit.values;
    let ec: StyleValues | undefined;
    const doc = getDoc(path);
    if (doc?.props) ec = fromEditorConfig(doc.props.raw, doc.props);
    const values = this.deps.engine.resolve(path, text, ec)?.values ?? null;
    this.styleCache.set(path, { at: t, values });
    if (this.styleCache.size > 30) this.styleCache.delete(this.styleCache.keys().next().value as string);
    return values;
  }

  private contextFor(model: M.editor.ITextModel, pos: M.Position, trigger: 'auto' | 'explicit', selected?: SelectedItem): CompletionContext | null {
    if (this.stopped || model.getValueLength() > MAX_CHARS) return null;
    this.typedAt = Date.now();
    const LF = this.deps.monaco.editor.EndOfLinePreference.LF;
    const text = model.getValue(LF);
    const offset = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: pos.lineNumber, endColumn: pos.column }, LF).length;
    const path = this.pathOf(model);
    // With the completion list open: as if the selected item had been typed. The index below still gets the real text.
    const seen = selected ? text.slice(0, offset - (pos.column - selected.startColumn)) + selected.text + text.slice(offset + (selected.endColumn - pos.column)) : text;
    const at = selected ? offset - (pos.column - selected.startColumn) + selected.text.length : offset;
    const ctx = buildContext({ path, text: seen, offset: at, trigger, styleIndent: this.styleFor(path, text)?.indent });
    if (selected) ctx.listItem = true;
    ctx.docId = model.id;
    if (!ctx.inCode) return null;
    // the model id is part of the stamp: a path that was closed and reopened gets a fresh model whose version restarts at 1
    const stamp = `${model.id}:v${model.getVersionId()}`;
    // Re-indexing the open file costs ~30 ms per 5000 lines (more on a weak CPU). A huge file is refreshed at most every 3 s; the
    // context itself is always built from the live text, only the project-wide view of this one file may be a moment old.
    const nowMs = Date.now();
    const skip = text.length > 120_000 && this.index.has(path) && nowMs - (this.lastIndexedAt.get(path) ?? 0) < 3000;
    // a file the index no longer holds (evicted when another file became the single indexed one) is indexed again even if its version is unchanged
    if ((this.lastIndexed.get(path) !== stamp || !this.index.has(path)) && !skip) {
      this.lastIndexed.set(path, stamp);
      try { this.indexText(path, text, stamp, { ngram: false }); } catch { /* index trouble must not stop completion */ }
      this.lastIndexedAt.set(path, nowMs);
      if (this.lastIndexed.size > 50) this.lastIndexed.delete(this.lastIndexed.keys().next().value as string);
    }
    ctx.project = this.index;
    return ctx;
  }

  resources(): { provider: boolean; listeners: number; timers: number; indexBytes: number; candidates: number; builder: boolean } {
    return { provider: !!this.provider, listeners: this.subs.length, timers: (this.saveTimer ? 1 : 0) + this.orchestrator.resources().timers + (this.builder?.resources().timers ?? 0), indexBytes: this.index.bytes, candidates: this.candidates.size, builder: !!this.builder };
  }

  /** Persists behaviour statistics (debounced by the caller via `scheduleSave`). */
  flush(): Promise<void> {
    const run = this.saving.then(() => this.flushNow());
    this.saving = run.catch(() => undefined); // saves never overlap (an older snapshot finishing last would win on disk)
    return run;
  }
  private saving: Promise<unknown> = Promise.resolve();
  private async flushNow(): Promise<void> {
    if (!this.behavior.dirty || this.readOnly) return;
    this.behavior.dirty = false;
    try { await this.deps.storage.save(BEHAVIOR_FILE, 'behavior', this.behavior.snapshot()); } catch (e) { this.behavior.dirty = true; throw e; }
  }
  scheduleSave(): void {
    if (this.saveTimer || this.stopped) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; void this.flush().catch(() => undefined); }, 15_000);
  }
  async resetBehavior(): Promise<void> {
    await this.saving; // a save in flight would bring the file back after it was removed
    this.behavior.reset();
    this.behavior.dirty = false;
    await this.deps.storage.remove(BEHAVIOR_FILE);
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    if (this.notice && useSmartStatus.getState().message === this.notice) useSmartStatus.setState({ message: null });
    this.provider?.dispose();
    this.provider = null;
    this.deps.onCandidates(null);
    this.deps.engine.resetHooks.delete(this.resetHook);
    this.stopIndexing();
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.orchestrator.dispose();
    this.parser.dispose();
    try { await this.flush(); } catch { /* ignore */ }
    this.index.dispose();
    this.candidates.clear();
    this.styleCache.clear();
    this.lastIndexed.clear();
    this.lastIndexedAt.clear();
    releaseAnalysis();
  }
}
