import { analyzeCs, analyzeXaml, isGeneratedPath } from './style/analyze';
import { addObservations, emptyProfile, hasEvidence, sanitizeProfile, type StyleProfile, type StyleValues } from './style/model';
import { profileFromText, resolveStyle, type ResolvedStyle } from './style/resolve';
import { contextFromPrefix, emptyAccept, rankItems, recordAccept, sanitizeAccept, type AcceptStats, type RankContext, type RankItem } from './ranking';
import { SmartStorage, fnv1a, projectKey, type LoadState } from './storage';
import type { SmartSettings } from './settings';

export type Unsub = () => void;
export interface DocEvent { path: string; languageId: string; getText(): string; /** Explicit style from .editorconfig, when known. */ editorconfig?: StyleValues }
export interface EngineSources {
  onDocOpened(cb: (e: DocEvent) => void): Unsub;
  /** Fires after a document that the user edited was saved. */
  onDocSaved(cb: (e: DocEvent) => void): Unsub;
  onWorkspace(cb: (root: string | undefined) => void): Unsub;
  currentRoot(): string | undefined;
}
export interface EngineDeps {
  storage: SmartStorage;
  sources: EngineSources;
  settings(): SmartSettings;
  powerSave?(): boolean;
  now?(): number;
}

interface ProjectData { profile: StyleProfile; seen: Record<string, string> }
interface Job { path: string; lang: 'cs' | 'xaml'; text: string; kind: 'opened' | 'saved'; /** Learning epoch the event was made in; a job from an older epoch (before a reset / project switch) is dropped. */ epoch?: number }

const GLOBAL_FILE = 'profile.global.json';
const ACCEPT_FILE = 'accept.json';
export const MAX_FILE_CHARS = 256_000;
const MAX_SEEN = 1500;
const SAVE_DELAY_MS = 10_000;
export const OPENED_WEIGHT = 0.25;

function sanitizeProject(x: unknown): ProjectData | null {
  if (!x || typeof x !== 'object') return null;
  const o = x as { profile?: unknown; seen?: unknown };
  const profile = sanitizeProfile(o.profile);
  if (!profile) return null;
  const seen: Record<string, string> = {};
  if (o.seen && typeof o.seen === 'object') for (const [k, v] of Object.entries(o.seen as Record<string, unknown>)) if (typeof v === 'string' && /^[0-9a-f]{8}$/.test(k)) seen[k] = v;
  return { profile, seen };
}

export function contextOf(model: { getLineContent(l: number): string }, position: { lineNumber: number; column: number }): RankContext {
  const line = model.getLineContent(position.lineNumber);
  let ws = Math.max(0, Math.min(line.length, position.column - 1));
  while (ws > 0 && /[\p{L}\p{N}_@]/u.test(line[ws - 1])) ws--;
  return contextFromPrefix(line.slice(0, ws));
}

export class SmartEngine {
  private gen = 0;
  /** Bumped by every reset and workspace switch: queued learning work of an earlier epoch must not write into what came after. */
  private epoch = 0;
  /** False from the start of a workspace switch until the new project profile is installed: nothing is attributed to a project meanwhile. */
  private projectReady = true;
  private running = false;
  private subs: Unsub[] = [];
  private learnSubs: Unsub[] = [];
  private global: StyleProfile | null = null;
  private project: { key: string; data: ProjectData } | null = null;
  private accept: AcceptStats | null = null;
  private queue: Job[] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private dirty = { global: false, project: false, accept: false };
  private suggested = new Set<string>();
  readonly loadStates: Record<string, LoadState> = {};
  /** Last error of a background operation (shown in the settings page). */
  lastError: string | null = null;

  constructor(private readonly deps: EngineDeps) {}
  /** Other parts (ghost text behaviour statistics) register here to be cleared by "Reset learned data". */
  readonly resetHooks = new Set<() => void | Promise<void>>();
  /** Shared storage (ghost text keeps its behaviour statistics next to the style profile). */
  get storage(): SmartStorage { return this.deps.storage; }

  get isRunning(): boolean { return this.running; }
  private now(): number { return this.deps.now ? this.deps.now() : Date.now(); }

  /** Everything that could keep the app busy or hold memory; all zero / false after `stop()`. */
  resources(): { listeners: number; timers: number; queued: number; loaded: boolean } {
    return { listeners: this.subs.length + this.learnSubs.length, timers: (this.pumpTimer ? 1 : 0) + (this.saveTimer ? 1 : 0), queued: this.queue.length, loaded: !!(this.global || this.project || this.accept || this.suggested.size) };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    const gen = ++this.gen;
    const { storage, sources } = this.deps;
    const g = await storage.load(GLOBAL_FILE, 'style-global', sanitizeProfile);
    const a = await storage.load(ACCEPT_FILE, 'accept', sanitizeAccept);
    if (gen !== this.gen) return; // stopped while loading
    this.loadStates[GLOBAL_FILE] = g.state;
    this.loadStates[ACCEPT_FILE] = a.state;
    this.global = g.data ?? emptyProfile();
    this.accept = a.data ?? emptyAccept();
    if (g.state === 'reset-corrupt' || g.state === 'recovered-from-backup') this.lastError = `Learned style file was ${g.state === 'reset-corrupt' ? 'corrupt and has been reset' : 'damaged; restored from backup'}.`;
    await this.loadProject(sources.currentRoot(), gen);
    if (gen !== this.gen) return;
    this.subs.push(sources.onWorkspace((root) => { void this.switchProject(root); }));
    this.configure();
    void storage.prune('projects', 40);
  }

  /** Re-reads the settings: learning listeners exist only while `styleLearning` is on. */
  configure(): void {
    if (!this.running) return;
    const s = this.deps.settings();
    if (s.styleLearning && this.learnSubs.length === 0) {
      const { sources } = this.deps;
      this.learnSubs.push(sources.onDocOpened((e) => this.ingest(e, 'opened')), sources.onDocSaved((e) => this.ingest(e, 'saved')));
    } else if (!s.styleLearning && this.learnSubs.length) {
      for (const u of this.learnSubs.splice(0)) u();
      this.queue.length = 0;
      if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = null; }
    }
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    this.gen++;
    for (const u of [...this.subs.splice(0), ...this.learnSubs.splice(0)]) u();
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.pumpTimer = this.saveTimer = null;
    this.queue.length = 0;
    try { await this.flushSnapshot(); } catch (e) { this.lastError = String(e); }
    this.global = null;
    this.project = null;
    this.accept = null;
    this.suggested.clear();
  }

  // ── learning ──
  private ingest(e: DocEvent, kind: Job['kind']): void {
    if (!this.running || !this.global) return;
    if (this.deps.powerSave?.()) return; // Power Save = paused: events are not queued
    const p = e.path.toLowerCase();
    const lang = e.languageId === 'csharp' || p.endsWith('.cs') ? 'cs' : p.endsWith('.xaml') || e.languageId === 'xaml' ? 'xaml' : null;
    if (!lang || isGeneratedPath(e.path)) return;
    let text: string;
    try { text = e.getText(); } catch { return; }
    if (text.length > MAX_FILE_CHARS || isGeneratedPath(e.path, text)) return;
    if (this.queue.length > 50) this.queue.shift();
    this.queue.push({ path: e.path, lang, text, kind, epoch: this.epoch });
    if (!this.pumpTimer) this.pumpTimer = setTimeout(() => this.pump(), 50);
  }

  private pump(): void {
    this.pumpTimer = null;
    if (!this.running) return;
    // Power Save switched on after the job was queued: the analysis is paused, and the queued texts are released (not kept in memory).
    // Pause is not shutdown: listeners stay, and learning resumes with the next event once Power Save is off.
    if (this.deps.powerSave?.()) { this.queue.length = 0; return; }
    const job = this.queue.shift();
    if (job && (job.epoch === undefined || job.epoch === this.epoch)) { try { this.process(job); } catch (e) { this.lastError = String(e); } }
    if (this.queue.length) this.pumpTimer = setTimeout(() => this.pump(), 20);
  }

  /** Public for tests and for the (future) layers that want to feed text explicitly. */
  process(job: Job): void {
    if (!this.global) return;
    const proj = this.projectReady ? this.project?.data : undefined;
    const pk = fnv1a(job.path.replace(/\\/g, '/').toLowerCase());
    const hash = fnv1a(job.text);
    if (proj && proj.seen[pk] === hash) return;
    if (proj) {
      proj.seen[pk] = hash;
      const keys = Object.keys(proj.seen);
      if (keys.length > MAX_SEEN) for (const k of keys.slice(0, keys.length - MAX_SEEN + 200)) delete proj.seen[k];
    }
    const discount = (line: string): boolean => this.suggested.has(fnv1a(line));
    const obs = job.lang === 'cs' ? analyzeCs(job.text, { discount }) : analyzeXaml(job.text);
    const w = job.kind === 'saved' ? 1 : OPENED_WEIGHT;
    if (proj) { addObservations(proj.profile, obs, { weight: w, decay: 0.95 }); this.dirty.project = true; }
    addObservations(this.global, obs, { weight: w * 0.6, decay: 0.98 });
    this.dirty.global = true;
    this.scheduleSave();
  }

  /** Layers that insert text (ghost text, patterns, model) call this so their own output is learned with a small weight. */
  noteSuggestedText(text: string): void {
    if (!this.running) return;
    for (const l of text.split(/\r?\n/)) { const t = l.trim(); if (t.length > 3) this.suggested.add(fnv1a(t)); }
    if (this.suggested.size > 2000) { const keep = [...this.suggested].slice(-1000); this.suggested = new Set(keep); }
  }

  // ── ranking ──
  /** Re-orders `suggestions` (sortText / preselect only). Returns the context so the caller can remember it per item for `accepted`. */
  rank(model: { getLineContent(l: number): string }, position: { lineNumber: number; column: number }, suggestions: RankItem[]): RankContext | null {
    if (!this.accept) return null;
    const ctx = contextOf(model, position);
    rankItems(suggestions, ctx, this.accept, { now: this.now() });
    return ctx;
  }
  /** Called when the user accepts a suggestion from the completion list. */
  accepted(ctx: RankContext, item: RankItem): void {
    if (!this.accept) return;
    recordAccept(this.accept, ctx, item, this.now());
    this.dirty.accept = true;
    this.scheduleSave();
  }

  // ── style access ──
  resolve(filePath?: string, text?: string, editorconfig?: StyleValues): ResolvedStyle {
    void filePath;
    return resolveStyle({ editorconfig, file: text ? profileFromText(text) : null, project: this.project?.data.profile, global: this.global });
  }
  snapshot(): { global: StyleProfile | null; project: StyleProfile | null; projectKey: string | null; acceptedItems: number; loadStates: Record<string, LoadState>; lastError: string | null; learned: boolean } {
    return {
      global: this.global, project: this.project?.data.profile ?? null, projectKey: this.project?.key ?? null, acceptedItems: this.accept ? Object.keys(this.accept.items).length : 0,
      loadStates: { ...this.loadStates }, lastError: this.lastError, learned: hasEvidence(this.global) || hasEvidence(this.project?.data.profile),
    };
  }

  /**
   * Clearing is a boundary. In memory it happens at once (learning work queued before it is dropped, observations made after it are
   * learned normally); the files are removed after any save in flight, in the same chain, so a late save can neither overwrite nor
   * bring back what was cleared.
   */
  reset(scope: 'all' | 'global' | 'project' | 'accept' = 'all'): Promise<void> {
    const { storage } = this.deps;
    if (scope !== 'accept') {
      this.epoch++;
      this.queue.length = 0;
      if (this.pumpTimer) { clearTimeout(this.pumpTimer); this.pumpTimer = null; }
    }
    if (scope === 'all' || scope === 'global') { this.global = emptyProfile(); this.dirty.global = false; }
    if ((scope === 'all' || scope === 'project') && this.project) { this.project.data = { profile: emptyProfile(), seen: {} }; this.dirty.project = false; }
    if (scope === 'all' || scope === 'accept') { this.accept = emptyAccept(); this.dirty.accept = false; }
    this.suggested.clear();
    const projectFile = this.project ? `projects/${this.project.key}.json` : null;
    const run = this.saving.then(async () => {
      if (scope === 'all' || scope === 'global') await storage.remove(GLOBAL_FILE);
      if (scope === 'all' || scope === 'project') {
        if (projectFile) await storage.remove(projectFile);
        if (scope === 'all') for (const f of await storage.list('projects')) await storage.remove(f);
      }
      if (scope === 'all' || scope === 'accept') await storage.remove(ACCEPT_FILE);
      if (scope === 'all') for (const h of [...this.resetHooks]) { try { await h(); } catch (e) { this.lastError = String(e); } }
    });
    this.saving = run.catch(() => undefined);
    return run;
  }

  exportJson(): string {
    return JSON.stringify({ app: 'Kekenik Code', kind: 'smart-completion-style', exportedAt: new Date(this.now()).toISOString(), note: 'Counters only; no source code.', global: this.global, project: this.project ? { key: this.project.key, profile: this.project.data.profile } : null, acceptedItems: this.accept ? Object.keys(this.accept.items).length : 0 }, null, 2);
  }

  // ── persistence ──
  private async loadProject(root: string | undefined, gen: number, seq?: number): Promise<void> {
    if (!root) { this.project = null; this.projectReady = true; return; }
    const key = projectKey(root);
    const r = await this.deps.storage.load(`projects/${key}.json`, 'style-project', sanitizeProject);
    if (gen !== this.gen || (seq !== undefined && seq !== this.switchSeq)) return;
    this.loadStates[`projects/${key}.json`] = r.state;
    this.project = { key, data: r.data ?? { profile: emptyProfile(), seen: {} } };
    this.projectReady = true;
  }

  private switchSeq = 0;
  private async switchProject(root: string | undefined): Promise<void> {
    if (!this.running) return;
    const gen = this.gen;
    // Quick A → B → C: the load of B may finish after the load of C; only the newest switch may install its project.
    const seq = ++this.switchSeq;
    this.epoch++;
    this.projectReady = false;
    try { await this.flushSnapshot(); } catch (e) { this.lastError = String(e); }
    if (seq !== this.switchSeq) return;
    this.queue.length = 0;
    this.project = null; // files read while the new project loads must not be counted for the old one
    await this.loadProject(root, gen, seq);
  }

  private scheduleSave(): void {
    if (this.saveTimer || !this.running) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; void this.flushSnapshot().catch((e) => { this.lastError = String(e); }); }, SAVE_DELAY_MS);
  }

  /** The save in flight (or the last one). Saves never overlap: an older snapshot finishing after a newer one would win on disk. */
  private saving: Promise<unknown> = Promise.resolve();

  /** Writes everything that changed. Safe to call at any time; calls run one after another. */
  flushSnapshot(): Promise<void> {
    const run = this.saving.then(() => this.flushNow());
    this.saving = run.catch(() => undefined);
    return run;
  }

  private async flushNow(): Promise<void> {
    const { storage } = this.deps;
    const d = { ...this.dirty };
    this.dirty = { global: false, project: false, accept: false };
    // Each file on its own: a full disk or a locked file must neither lose the other files nor the data of the failed one (it stays dirty
    // and is written again after the next observation; nothing retries in a loop).
    const jobs: { flag: keyof typeof d; file: string; kind: string; data: unknown }[] = [];
    if (d.global && this.global) jobs.push({ flag: 'global', file: GLOBAL_FILE, kind: 'style-global', data: this.global });
    if (d.project && this.project) jobs.push({ flag: 'project', file: `projects/${this.project.key}.json`, kind: 'style-project', data: this.project.data });
    if (d.accept && this.accept) jobs.push({ flag: 'accept', file: ACCEPT_FILE, kind: 'accept', data: this.accept });
    let failure: unknown = null;
    for (const j of jobs) {
      // A file written by a newer version, or one that could not be read at all, is never overwritten with a thinner copy of ours.
      const st = this.loadStates[j.file];
      if (st === 'newer-schema' || st === 'io-error') {
        this.lastError = `${j.file} was ${st === 'newer-schema' ? 'written by a newer version of the application' : 'not readable'}; learning for it is kept in memory only.`;
        continue;
      }
      try { await storage.save(j.file, j.kind, j.data); } catch (e) { this.dirty[j.flag] = true; failure = e; }
    }
    if (failure) throw failure;
  }
}
