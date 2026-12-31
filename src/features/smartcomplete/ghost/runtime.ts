import type * as M from 'monaco-editor';
import { getDoc, listDocs } from '@/features/editor/service/documents';
import type { SmartEngine, EngineSources, Unsub } from '../engine';
import { decodeBytes } from '@/features/editor/io/encoding';
import { IndexBuilder, MAX_FILE_BYTES } from '../index/builder';
import { ProjectIndex } from '../index/projectIndex';
import type { SmartSettings } from '../settings';
import type { SmartStorage } from '../storage';
import { fromEditorConfig } from '../style/resolve';
import type { StyleValues } from '../style/model';
import { BodySource } from '../sources/body';
import { GuardSource } from '../sources/guard';
import { MvvmSource } from '../sources/mvvm';
import { NgramSource } from '../sources/ngram';
import { RepeatSource } from '../sources/repeat';
import { BehaviorStats, sanitizeBehavior } from './behavior';
import { buildContext, releaseAnalysis } from './context';
import { createGate, RoslynCandidates } from './gate';
import { useSmartStatus } from '../statusStore';
import { registerGhostProvider } from './monaco';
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
}

/**
 * Everything ghost text needs while `smart.ghostText` is on. `stop()` frees the index, cache, candidates and the behaviour data
 * and removes the Monaco provider, listeners and timers (tests assert this).
 */
export class GhostRuntime {
  index: ProjectIndex;
  readonly candidates = new RoslynCandidates();
  readonly behavior: BehaviorStats;
  readonly orchestrator: GhostOrchestrator;
  private builder: IndexBuilder | null = null;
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
    this.mode = deps.settings().projectIndex ? 'project' : 'file';
    this.index = this.newIndex();
    const s = (): SmartSettings => deps.settings();
    const gate = createGate({ candidates: this.candidates });
    const sources: SuggestionSource[] = [
      new GuardSource(() => s().patterns), new BodySource(() => s().patterns), new RepeatSource(() => s().patterns), new MvvmSource(() => s().patterns), new NgramSource(() => s().patterns),
    ];
    this.orchestrator = new GhostOrchestrator({
      sources: () => (s().ghostText ? [...sources, ...(deps.extraSources?.() ?? [])] : []),
      style: (ctx) => this.styleFor(ctx.path, ctx.text),
      behavior: () => (s().behaviorLearning ? this.behavior : null),
      gate,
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
      buildContext: (model, pos, trigger) => this.contextFor(model, pos, trigger),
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
      const { fs, sources } = this.deps;
      this.builder = new IndexBuilder(this.index, {
        root: () => sources.currentRoot(),
        readDir: (p) => fs.readDir(p),
        // the same decoding as when the file is opened in the editor (BOM, UTF-16 with / without BOM, UTF-8, legacy Windows-1256 fallback);
        // the byte limit applies before decoding, the character limit (builder) after it
        readText: async (p) => { const bytes = await fs.readBytes(p); return bytes.length > MAX_FILE_BYTES ? '' : decodeBytes(bytes).text; },
        powerSave: () => this.deps.powerSave(),
      });
      this.builder.start();
      this.subs.push(
        sources.onDocSaved((e) => {
          if (this.mode !== 'project' || this.deps.powerSave()) return; // Power Save: no background analysis
          try {
            if (/\.cs$/i.test(e.path)) this.index.setCs(e.path, e.getText());
            else if (/\.xaml$/i.test(e.path)) this.index.setXaml(e.path, e.getText()); // view ↔ view-model links follow edits
          } catch { /* index trouble must not surface */ }
        }),
        sources.onWorkspace(() => { this.rebuildIndex(); this.configure(); }),
      );
    }
    this.orchestrator.invalidate();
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

  private contextFor(model: M.editor.ITextModel, pos: M.Position, trigger: 'auto' | 'explicit'): CompletionContext | null {
    if (this.stopped || model.getValueLength() > MAX_CHARS) return null;
    const LF = this.deps.monaco.editor.EndOfLinePreference.LF;
    const text = model.getValue(LF);
    const offset = model.getValueInRange({ startLineNumber: 1, startColumn: 1, endLineNumber: pos.lineNumber, endColumn: pos.column }, LF).length;
    const path = this.pathOf(model);
    const ctx = buildContext({ path, text, offset, trigger, styleIndent: this.styleFor(path, text)?.indent });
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
      try { this.index.setCs(path, text, stamp, { ngram: false }); } catch { /* index trouble must not stop completion */ }
      this.lastIndexed.set(path, stamp);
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
    try { await this.flush(); } catch { /* ignore */ }
    this.index.dispose();
    this.candidates.clear();
    this.styleCache.clear();
    this.lastIndexed.clear();
    this.lastIndexedAt.clear();
    releaseAnalysis();
  }
}
