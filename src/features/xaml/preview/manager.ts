import { debounce, type Debounced } from '@/core/async';
import { isUnder } from '@/platform/path';
import { parseXaml } from '../parser/parse';
import { elementAt, findAttribute } from '../parser/queries';
import { decodedBytes, ImageBudget, type UrlApi } from './imageBudget';
import { planIsolate, unshiftError, unshiftSpan, type IsolateShift } from './isolate';
import type { HitTestResult, RenderRequest, RenderResult } from './protocol';
import { confirmAction, placeholderAction } from './placeholderAction';
import type { BuiltRequest, ViewParams } from './requestBuilder';
import { RenderScheduler, type JobToken, type Priority } from './scheduler';
import {
  getSession, moveSession, newSession, patchSession, pickView, putSession, removeSession, sessionKey, usePreviewSessions, type SessionState, type SessionStore,
} from './sessions';
import { trackIndex, type Range1, type TrackedIndex, type TrackFn } from './rangeTracking';
import { carryUids } from './selection';
import { remapIndex } from './spanRemap';

export type { Range1 };
import { buildIndex, uidAtPoint, uidAtPosition, type PreviewIndex } from './store';
import { defaultView, ViewPrefs, type KV, type ViewDefaults, type ViewSettings } from './viewPrefs';

/**
 * SessionManager (W4) — replaces the old singleton `PreviewController`.
 *
 * One `SessionState` per XAML document (registry in `sessions.ts`), reference-counted per view role:
 *   `split` = the pane docked to an editor tab, `tool` = the “XAML Preview” tool window (follows the active editor or is pinned).
 * A session nobody shows is SUSPENDED: no typing timer, no queued/in-flight request (cancelled on the host too), its picture is released
 * (`ImageBudget`: blob kept cold, URL revoked). While no view at all is mounted the manager holds no editor listeners and no timers.
 *
 * Everything outside the manager is injected through `ManagerEnv` (documents, host, request builder, settings, store) so the whole
 * thing runs headless against a fake host (scripts/xaml-preview-sessions-checks.ts).
 */
export type Role = 'split' | 'tool';
export type RefreshReason = 'manual' | 'save' | 'type' | 'open' | 'dependency' | 'external' | 'built' | 'restart' | 'settings' | 'settle';
export type RefreshMode = 'onSave' | 'onTypeDebounced' | 'manual';
export const OWNER = 'xaml-preview';
/** Timeouts in a row after which a session is no longer re-rendered automatically. */
export const MAX_TIMEOUTS = 2;
export const PAUSED_NOTICE = 'Rendering timed out twice in a row, so automatic re-rendering is paused. Press Retry, or raise “Render timeout” in Settings ▸ Editor ▸ XAML Preview.';
/** These always reach the host, even when nothing in the request changed. */
const FORCED: ReadonlySet<RefreshReason> = new Set(['manual', 'built', 'restart']);
/** Outcomes that the same input reproduces; timeouts, crashes, i/o and memory errors are always tried again. */
const REPEATABLE_ERRORS: ReadonlySet<string> = new Set(['xml', 'parse', 'type', 'resource', 'unsupported']);
export const isXamlPath = (p: string | null | undefined): p is string => !!p && /\.xaml$/i.test(p);
/** Pictures and fonts: not listed by name anywhere, so any change below the project counts. */
const ASSET = /\.(png|jpe?g|gif|bmp|tiff?|ico|cur|ani|wdp|hdp|jxr|ttf|otf|ttc)$/i;
const FS_DEBOUNCE_MS = 300;
export const hostSessionId = (key: string): string => `kk:${key}`;

type Unsub = () => void;
export interface MarkerSpec { kind: string; message: string; line?: number; col?: number }

export interface DocSource {
  /** Current buffer text, undefined when the document is not open. */
  getText(path: string): string | undefined;
  /** Monotonic buffer version (Monaco `getVersionId`); lets a resumed session know whether it is out of date. */
  version(path: string): number | undefined;
  isLarge(path: string): boolean;
  activePath(): string | null;
  onActive(cb: () => void): Unsub;
  onContent(cb: (path: string) => void): Unsub;
  /** dirty → clean transition (file saved). */
  onSaved(cb: (path: string) => void): Unsub;
  /** The document model was disposed (last tab closed). */
  onDisposed(cb: (path: string) => void): Unsub;
  onStructureHover(cb: (h: { path: string; line: number; col: number } | null) => void): Unsub;
  /** Caret of the ACTIVE editor (re-binds itself when the active editor changes); fires once with the current position. */
  watchCaret(cb: (path: string, line: number, col: number) => void): Unsub;
  /** Opens `path` if needed, selects + reveals the range, focuses the editor. */
  reveal(path: string, range: Range1): Promise<void>;
  publishMarkers(path: string, marker: MarkerSpec | null): void;
  /** Ranges that move with the edits of the open document (Monaco decorations). */
  track?(path: string, ranges: Range1[]): ReturnType<TrackFn>;
}

export interface HostPort {
  render(req: RenderRequest): Promise<RenderResult>;
  hitTest(x: number, y: number, sessionId?: string): Promise<HitTestResult | null>;
  closeSession(id: string): Promise<boolean>;
  cancel(t: { targetId?: number; sessionId?: string }): Promise<boolean>;
  onRestarted(cb: (byUser?: boolean) => void): Unsub;
  setVisible(v: boolean): void;
  hasCapability(c: string): boolean;
}

export interface ManagerSettings { enabled: boolean; refresh: RefreshMode; debounceMs: number; powerSave: boolean; defaults: ViewDefaults; liveCapMb: number }

export interface ManagerEnv {
  docs: DocSource;
  host: HostPort;
  build(path: string, text: string, view: ViewParams, o: { askTrust: boolean }): Promise<BuiltRequest>;
  depKey(path: string): string;
  /** Modification time of a file on disk, null when it does not exist. */
  mtime(path: string): Promise<number | null>;
  /** A successful build finished (any origin). */
  onBuilt?(cb: () => void): Unsub;
  /** Files changed on disk, by this editor or anything else (git, other tools). */
  onFsChange?(cb: (paths: string[]) => void): Unsub;
  settings(): ManagerSettings;
  /** Screen pixels per CSS pixel (Windows scaling); absent = 1. */
  density?(): number;
  store: KV | null;
  /** Shared persistence (the editor-side layout store uses the same instance); default: a private one over `store`. */
  prefs?: ViewPrefs;
  workspaceRoot(): string | undefined;
  readBytes(path: string): Promise<Uint8Array>;
  urlApi: UrlApi;
  now(): number;
  buildProject?(csproj: string): Promise<void>;
  /** Shown as a one-off notification (never required). */
  info?(message: string): void;
}

interface LastRender { input: string; files: [string, number | null][]; hadImage: boolean; status: 'ok' | 'error'; notice: string | null }

interface Meta {
  key: string;
  path: string;
  refs: Record<Role, number>;
  deps: Set<string>;
  /** Control files the host read for source expansion in the last render. */
  sources: Set<string>;
  /** Dictionary files the host reported for the last render. */
  loaded: Set<string>;
  lastBuilt: BuiltRequest | null;
  typeTimer: ReturnType<typeof setTimeout> | null;
  /** Full quality render after a pause in typing. */
  settleTimer: ReturnType<typeof setTimeout> | null;
  /** Editor-tracked source ranges of the shown picture. */
  track: TrackedIndex | null;
  /** Needs a render the next time it is visible. */
  dirty: boolean;
  reason: RefreshReason;
  renderedVersion: number | undefined;
  /** Buffer text / version the current source map was made from, and its translation to a newer buffer. */
  shown: { text: string; version: number | undefined } | null;
  remapped: { from: PreviewIndex; text: string; to: PreviewIndex } | null;
  /** What the last completed render was made of; an identical request is not sent again. */
  last: LastRender | null;
  /** A manual refresh, finished build or host restart is waiting: render even an identical request. */
  force: boolean;
  /** A render was sent, so the host holds (or is building) a visual tree for this session. */
  hosted: boolean;
  userTouched: boolean;
  /** Render timeouts in a row. */
  timeouts: number;
  ready: Promise<void>;
}

/** View fields that change what the host draws (→ re-render); the others are purely client side. */
export const RENDER_FIELDS: readonly (keyof ViewSettings)[] = ['sizeMode', 'presetW', 'presetH', 'customW', 'customH', 'landscape', 'dpi', 'theme', 'flow', 'culture'];
const MAX_RENDER_PIXELS = 4096;
const SETTLE_MIN_MS = 1500;
const MAX_ADAPTIVE_DEBOUNCE_MS = 5000;
const TEXT_ATTRS = ['Text', 'Content', 'Header', 'Title', 'Watermark', 'ToolTip'];

function b64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function hasDocSize(text: string): boolean {
  const root = parseXaml(text, 0).root;
  if (!root) return false;
  const has = (n: string): boolean => !!findAttribute(root, n)?.value;
  return (has('Width') && has('Height')) || (has('d:DesignWidth') && has('d:DesignHeight'));
}

export function sizeFor(text: string, s: Pick<ViewSettings, 'sizeMode' | 'landscape' | 'customW' | 'customH' | 'presetW' | 'presetH'>): { width?: number; height?: number } {
  const fit = (w: number, h: number): { width: number; height: number } => (s.landscape ? { width: Math.max(w, h), height: Math.min(w, h) } : { width: Math.min(w, h), height: Math.max(w, h) });
  if (s.sizeMode === 'content') return {};
  if (s.sizeMode === 'custom') return fit(s.customW, s.customH);
  if (s.sizeMode === 'doc' && hasDocSize(text)) return {};
  return fit(s.presetW, s.presetH);
}

/** 0-based offset → 1-based line/col and back (shared by reveal + isolate). */
export function posAt(text: string, offset: number): { line: number; col: number } {
  let line = 1;
  let ls = 0;
  for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) { line++; ls = i + 1; }
  return { line, col: offset - ls + 1 };
}
export function offsetOf(text: string, line: number, col: number): number {
  let off = 0;
  for (let l = 1; l < line; l++) {
    const n = text.indexOf('\n', off);
    if (n < 0) return text.length;
    off = n + 1;
  }
  return Math.min(text.length, off + col - 1);
}

export class SessionManager {
  readonly images: ImageBudget;
  readonly prefs: ViewPrefs;
  readonly scheduler: RenderScheduler;
  private readonly meta = new Map<string, Meta>();
  private total = 0;
  /** The one hidden session whose tree the host may keep (quick tab switching); older ones are closed. */
  private parked: string | null = null;
  private globalOffs: Unsub[] = [];
  private lifeOffs: Unsub[] = [];
  private suppressCaretUntil = 0;
  private readonly changedOnDisk = new Set<string>();
  private fsTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly caretSync: Debounced<[string, number, number]>;

  constructor(private readonly env: ManagerEnv, private readonly reg: SessionStore = usePreviewSessions) {
    this.prefs = env.prefs ?? new ViewPrefs(env.store, 600, env.now);
    this.images = new ImageBudget({
      liveCapBytes: env.settings().liveCapMb * 1024 * 1024, urlApi: env.urlApi,
      onChange: (key, image) => {
        const s = getSession(key, this.reg);
        if (!s) return;
        patchSession(key, { image, imageLive: !!image, notice: image ? s.notice : 'Picture released to stay within the preview memory cap — press Refresh to show it again.' }, this.reg);
      },
    });
    this.scheduler = new RenderScheduler((key, prio, token) => this.runJob(key, prio, token), (key) => void this.env.host.cancel({ sessionId: hostSessionId(key) }));
    this.caretSync = debounce((p: string, l: number, c: number) => this.applyCaret(p, l, c), 100);
  }

  // ── lifecycle ─────────────────────────────────────────────────────────

  private visible(m: Meta): boolean {
    return m.refs.split + m.refs.tool > 0;
  }
  isAttached(path: string): boolean {
    const m = this.meta.get(sessionKey(path));
    return !!m && this.visible(m);
  }

  private ensure(path: string): Meta {
    const key = sessionKey(path);
    let m = this.meta.get(key);
    if (m) return m;
    // two cheap subscriptions that live exactly as long as there is a session (no timers): document disposal, and saves — a save of App.xaml
    // / a dictionary must mark HIDDEN dependants dirty even while no view is mounted, otherwise every tab switch would have to re-render.
    if (this.meta.size === 0) this.lifeOffs = [
      this.env.docs.onDisposed((p) => this.onDisposed(p)),
      this.env.docs.onSaved((p) => this.onSaved(p)),
      // Also while no view is mounted: hidden dependants of an edited dictionary must know.
      this.env.docs.onContent((p) => this.onContent(p)),
      ...(this.env.onFsChange ? [this.env.onFsChange((p) => this.onFsChange(p))] : []),
    ];
    const defaults = defaultView(this.env.settings().defaults);
    const saved = this.prefs.isLoaded ? this.prefs.getView(path, defaults) : null;
    putSession(newSession(path, saved ?? defaults), this.reg);
    const created: Meta = {
      key, path, refs: { split: 0, tool: 0 }, deps: new Set(), sources: new Set(), loaded: new Set(), lastBuilt: null, typeTimer: null, settleTimer: null, track: null, dirty: false, reason: 'open', renderedVersion: undefined, shown: null, remapped: null, last: null, force: false, hosted: false, userTouched: false, timeouts: 0,
      ready: Promise.resolve(),
    };
    created.ready = this.prefs.load(this.env.workspaceRoot()).then(() => {
      if (created.userTouched || !this.meta.has(created.key)) return;
      const v = this.prefs.getView(created.path, defaults);
      if (v) patchSession(created.key, v, this.reg);
    });
    this.meta.set(key, created);
    m = created;
    return m;
  }

  /** A view (split pane / tool window) starts showing `path`. Returns the detach function (idempotent). */
  attach(path: string, role: Role): Unsub {
    const m = this.ensure(path);
    m.refs[role]++;
    if (++this.total === 1) this.startGlobal();
    if (m.refs.split + m.refs.tool === 1) this.resume(m.key);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      m.refs[role]--;
      if (!this.visible(m)) this.suspend(m.key);
      if (--this.total === 0) this.stopGlobal();
    };
  }

  private startGlobal(): void {
    const d = this.env.docs;
    const st = this.env.settings();
    this.images.liveCap = (st.powerSave ? Math.min(16, st.liveCapMb) : st.liveCapMb) * 1024 * 1024;
    this.env.host.setVisible(true);
    this.globalOffs = [
      d.onActive(() => this.onActive()),
      this.env.host.onRestarted((byUser) => this.onRestart(byUser)),
      ...(this.env.onBuilt ? [this.env.onBuilt(() => this.onBuilt())] : []),
      d.onStructureHover((h) => this.onStructureHover(h)),
      d.watchCaret((p, l, c) => this.caretSync(p, l, c)),
    ];
    this.images.setActive(this.activeKey());
  }

  private stopGlobal(): void {
    for (const o of this.globalOffs) o();
    this.globalOffs = [];
    this.caretSync.cancel();
    this.scheduler.cancelAll();
    for (const m of this.meta.values()) this.clearTypeTimer(m);
    this.env.host.setVisible(false);
  }

  private resume(key: string): void {
    const m = this.meta.get(key);
    const s = getSession(key, this.reg);
    if (!m || !s) return;
    if (this.parked === key) this.parked = null;
    const img = this.images.setVisible(key, true);
    patchSession(key, { suspended: false, ...(img ? { image: img, imageLive: true } : {}) }, this.reg);
    const version = this.env.docs.version(m.path);
    const edited = version !== undefined && m.renderedVersion !== undefined && version !== m.renderedVersion;
    // Manual mode: showing a tab again renders only when there is nothing to show (or a render was asked for while hidden).
    const render = this.effectiveMode(m.path) === 'manual'
      ? m.dirty || s.status === 'idle' || s.status === 'rendering' || (!img && !s.error)
      : m.dirty || edited || !img || s.status === 'idle' || s.status === 'rendering' || s.stale;
    if (render) this.request(key, 'open');
    else if (s.error && !edited) this.env.docs.publishMarkers(m.path, { kind: s.error.kind, message: s.error.message, line: s.error.line, col: s.error.col });
  }

  private suspend(key: string): void {
    const m = this.meta.get(key);
    if (!m) return;
    this.clearTypeTimer(m);
    this.scheduler.cancel(key);
    this.images.setVisible(key, false);
    const s = getSession(key, this.reg);
    patchSession(key, { suspended: true, image: null, imageLive: false, hoverUid: null, outlineUid: null, status: s?.error ? 'error' : s?.status === 'rendering' ? 'idle' : (s?.status ?? 'idle') }, this.reg);
    this.env.docs.publishMarkers(m.path, null);
    if (m.hosted) this.park(key);
  }

  /** The newest hidden tree stays; the one before it is freed. A later click uses the editor's own hit test. */
  private park(key: string): void {
    const old = this.parked;
    this.parked = key;
    if (!old || old === key) return;
    const m = this.meta.get(old);
    if (m) m.hosted = false;
    void this.env.host.closeSession(hostSessionId(old));
  }

  private clearTypeTimer(m: Meta): void {
    if (m.typeTimer) clearTimeout(m.typeTimer);
    m.typeTimer = null;
    this.clearSettle(m);
  }

  private clearSettle(m: Meta): void {
    if (m.settleTimer) clearTimeout(m.settleTimer);
    m.settleTimer = null;
  }

  /** The picture was rendered with fewer pixels because the user was typing: sharpen it once they stop. */
  private armSettle(m: Meta): void {
    this.clearSettle(m);
    if (m.typeTimer || !this.visible(m)) return;
    m.settleTimer = setTimeout(() => {
      m.settleTimer = null;
      this.request(m.key, 'settle');
    }, Math.max(SETTLE_MIN_MS, this.debounceFor(m) * 2));
  }

  /** A slow PC is not asked for renders faster than it can make them (bounded: a cold first render must not stall typing). */
  private debounceFor(m: Meta): number {
    const last = getSession(m.key, this.reg)?.elapsedMs ?? 0;
    return Math.max(this.env.settings().debounceMs, Math.min(last, MAX_ADAPTIVE_DEBOUNCE_MS));
  }

  /** Render pixels per CSS pixel: the screen's scaling up to 2x, 1x in Power Save Mode, and never past the picture memory cap. */
  private fullDensity(cssScale: number, width: number | undefined, height: number | undefined): number {
    if (this.env.settings().powerSave) return 1;
    const screen = Math.min(2, this.env.density?.() || 1);
    if (screen <= 1 || !width || !height) return screen;
    // Also stay within the host's pixel limit per side, which would otherwise lower the DPI with a warning.
    const fits = Math.min(Math.sqrt(this.images.liveCap / (width * height * 4)), MAX_RENDER_PIXELS / Math.max(width, height)) / cssScale;
    return Math.max(1, Math.min(screen, fits));
  }

  /** Tab closed / file deleted: nothing of the session may survive (host slot, picture, URL, timers, queue). */
  closeSession(path: string): void {
    const key = sessionKey(path);
    const m = this.meta.get(key);
    if (!m) return;
    this.clearTypeTimer(m);
    this.scheduler.cancel(key);
    this.images.drop(key);
    m.track?.dispose();
    m.track = null;
    if (this.parked === key) this.parked = null;
    this.env.docs.publishMarkers(m.path, null);
    removeSession(key, this.reg);
    this.meta.delete(key);
    void this.env.host.closeSession(hostSessionId(key));
    if (this.meta.size === 0) {
      for (const o of this.lifeOffs) o();
      this.lifeOffs = [];
      if (this.fsTimer) clearTimeout(this.fsTimer);
      this.fsTimer = null;
      this.changedOnDisk.clear();
    }
  }

  /** File renamed/moved: the session (state, picture, preferences) follows; the host slot is re-created by the next render. */
  rename(oldPath: string, newPath: string): void {
    this.prefs.rename(oldPath, newPath);
    const a = sessionKey(oldPath);
    const b = sessionKey(newPath);
    const m = this.meta.get(a);
    if (!m || a === b) return;
    this.clearTypeTimer(m);
    this.scheduler.cancel(a);
    void this.env.host.closeSession(hostSessionId(a));
    this.env.docs.publishMarkers(m.path, null);
    this.meta.delete(a);
    m.track?.dispose();
    m.track = null;
    m.shown = null;
    m.key = b;
    m.path = newPath;
    m.renderedVersion = undefined;
    m.last = null;
    m.hosted = false;
    if (this.parked === a) this.parked = null;
    this.meta.set(b, m);
    moveSession(a, b, newPath, this.reg);
    this.images.move(a, b);
    if (this.visible(m)) this.request(b, 'open');
    else m.dirty = true;
  }

  // ── scheduling ────────────────────────────────────────────────────────

  private activeKey(): string | null {
    const p = this.env.docs.activePath();
    return p && isXamlPath(p) ? sessionKey(p) : null;
  }
  private prio(key: string): Priority {
    return key === this.activeKey() ? 'active' : 'background';
  }

  effectiveMode(path: string): RefreshMode {
    const st = this.env.settings();
    if (st.refresh !== 'onTypeDebounced') return st.refresh;
    return st.powerSave || this.env.docs.isLarge(path) ? 'onSave' : st.refresh;
  }

  /** Asks for a render. Hidden sessions only remember that they are dirty. */
  request(key: string, reason: RefreshReason): void {
    const m = this.meta.get(key);
    if (!m) return;
    if (reason !== 'type') this.clearTypeTimer(m);
    m.reason = reason;
    // This render already takes the current text: a pending typing render would only replace it with a softer copy.
    if (reason === 'save' || reason === 'manual') this.clearTypeTimer(m);
    if (FORCED.has(reason)) m.force = true;
    if (reason === 'manual') m.timeouts = 0;
    else if (m.timeouts >= MAX_TIMEOUTS) return this.showPaused(key);
    if (!this.visible(m)) {
      m.dirty = true;
      patchSession(key, { stale: true }, this.reg);
      return;
    }
    if (!this.env.settings().enabled) {
      patchSession(key, { status: 'offline', stale: true, notice: 'XAML preview is disabled in Settings ▸ Editor ▸ XAML Preview.' }, this.reg);
      return;
    }
    patchSession(key, { status: 'rendering', notice: null, paused: false }, this.reg);
    this.scheduler.request(key, this.prio(key), reason === 'type' || reason === 'save' || reason === 'external' || reason === 'settle');
  }

  private showPaused(key: string): void {
    const s = getSession(key, this.reg);
    if (s) patchSession(key, { paused: true, stale: true, notice: PAUSED_NOTICE, ...(s.status === 'rendering' || s.status === 'idle' ? { status: 'offline' } : {}) }, this.reg);
  }

  refresh(path: string, reason: RefreshReason = 'manual'): void {
    this.request(sessionKey(path), reason);
  }

  private onActive(): void {
    const ak = this.activeKey();
    this.images.setActive(ak);
    this.scheduler.reprioritize((k) => this.prio(k));
    const m = ak ? this.meta.get(ak) : undefined;
    if (ak && m && this.visible(m)) {
      const s = getSession(ak, this.reg);
      if (m.dirty || s?.status === 'idle') this.request(ak, 'open');
    }
  }

  private onContent(path: string): void {
    const key = sessionKey(path);
    const own = this.meta.get(key);
    if (own && this.visible(own)) this.typed(own);
    if (!isXamlPath(path)) return;
    const dk = this.env.depKey(path);
    for (const m of this.meta.values()) {
      if (m.key === key || !this.dependsOn(m, dk) || this.effectiveMode(m.path) !== 'onTypeDebounced') continue;
      if (this.visible(m)) this.typed(m);
      else m.dirty = true;
    }
  }

  /** The buffer a visible session is made of changed. */
  private typed(m: Meta): void {
    patchSession(m.key, { stale: true }, this.reg);
    if (this.effectiveMode(m.path) !== 'onTypeDebounced') return;
    this.clearTypeTimer(m);
    m.typeTimer = setTimeout(() => {
      m.typeTimer = null;
      this.request(m.key, 'type');
    }, this.debounceFor(m));
  }

  private dependsOn(m: Meta, dk: string): boolean {
    return m.deps.has(dk) || m.sources.has(dk) || m.loaded.has(dk);
  }

  private onSaved(path: string): void {
    if (!this.env.settings().enabled) return;
    const key = sessionKey(path);
    const own = this.meta.get(key);
    if (own && this.visible(own) && this.effectiveMode(path) !== 'manual') this.request(key, 'save');
    const dk = this.env.depKey(path);
    for (const m of this.meta.values()) {
      if (m.key === key || !this.dependsOn(m, dk)) continue;
      this.autoRequest(m, 'dependency');
    }
  }

  private onDisposed(path: string): void {
    this.closeSession(path);
    // Unsaved changes may have been discarded with the tab; an unchanged request is not sent again.
    const dk = this.env.depKey(path);
    for (const m of this.meta.values()) if (this.dependsOn(m, dk)) this.autoRequest(m, 'dependency');
  }

  private onFsChange(paths: string[]): void {
    if (!this.env.settings().enabled) return;
    for (const p of paths) this.changedOnDisk.add(p);
    this.fsTimer ??= setTimeout(() => this.flushFsChanges(), FS_DEBOUNCE_MS);
  }

  private flushFsChanges(): void {
    this.fsTimer = null;
    const paths = [...this.changedOnDisk];
    this.changedOnDisk.clear();
    const keys = new Set(paths.map((p) => this.env.depKey(p)));
    const assets = paths.filter((p) => ASSET.test(p));
    for (const m of this.meta.values()) {
      const req = m.lastBuilt?.req;
      const roots = [req?.projectDir, ...(req?.projectDirs ?? [])].filter((r): r is string => !!r);
      const asset = assets.some((p) => roots.some((r) => isUnder(r, p, true)));
      // The previewed file itself: an editor reload does not count as a save. (Manual mode: the reload already marks it stale.)
      const files = [...m.deps, ...m.sources, ...m.loaded, ...(this.effectiveMode(m.path) === 'manual' ? [] : [this.env.depKey(m.path)])];
      // `startsWith`: a whole folder was removed or renamed.
      if (!asset && !files.some((f) => keys.has(f) || [...keys].some((k) => f.startsWith(`${k}/`)))) continue;
      // The request and the tracked mtimes do not mention pictures: render even though they look unchanged.
      if (asset) m.force = true;
      this.autoRequest(m, 'external');
    }
  }

  /** A render nobody asked for (dependency saved, build, host restart). Manual mode only marks the picture as out of date. */
  private autoRequest(m: Meta, reason: 'dependency' | 'external' | 'built' | 'restart'): void {
    // Set here too: hidden and Manual sessions render later with another reason.
    if (FORCED.has(reason)) m.force = true;
    if (this.effectiveMode(m.path) === 'manual') patchSession(m.key, { stale: true }, this.reg);
    else if (this.visible(m)) this.request(m.key, reason);
    else m.dirty = true;
  }

  /** New assemblies on disk: render again (a host that holds old ones answers with a restart hint, which re-renders once more). */
  private onBuilt(): void {
    for (const m of this.meta.values()) {
      if (!m.lastBuilt || !(m.lastBuilt.needsBuild || m.lastBuilt.req.loadAssemblies)) continue;
      this.autoRequest(m, 'built');
    }
  }

  private onRestart(byUser?: boolean): void {
    for (const m of this.meta.values()) {
      if (byUser) m.timeouts = 0;
      m.hosted = false; // the new process holds no trees
      if (this.parked === m.key) this.parked = null;
      this.autoRequest(m, 'restart');
    }
  }

  // ── render job ────────────────────────────────────────────────────────

  private async runJob(key: string, prio: Priority, token: JobToken): Promise<void> {
    const m = this.meta.get(key);
    if (!m) return;
    await m.ready;
    if (token.cancelled || !this.meta.has(key)) return;
    // A replay queued while the render that just timed out was in flight.
    if (m.timeouts >= MAX_TIMEOUTS) return this.showPaused(key);
    const path = m.path;
    const text = this.env.docs.getText(path);
    const s = getSession(key, this.reg);
    if (text === undefined || !s) return;
    if (!this.env.settings().enabled) return void patchSession(key, { status: 'offline', stale: true, notice: 'XAML preview is disabled in Settings ▸ Editor ▸ XAML Preview.' }, this.reg);
    this.clearSettle(m);
    const reason = m.reason;
    patchSession(key, { status: 'rendering', notice: null }, this.reg);
    const version = this.env.docs.version(path);
    m.renderedVersion = version;
    m.dirty = false;

    let send = text;
    let shift: IsolateShift | null = null;
    let isolateNote: string | null = null;
    if (s.isolateAt) {
      const plan = planIsolate(text, offsetOf(text, s.isolateAt.line, s.isolateAt.col) + 1);
      if (plan.ok) {
        send = plan.text;
        shift = plan.shift;
        isolateNote = `Isolated: ${plan.element.type}`;
      } else patchSession(key, { isolateAt: null, isolateLabel: null }, this.reg);
    }
    let built: BuiltRequest;
    const cssScale = s.dpi / 100;
    const size = sizeFor(send, s);
    const full = this.fullDensity(cssScale, size.width ?? s.image?.layoutWidth, size.height ?? s.image?.layoutHeight);
    const density = reason === 'type' ? Math.min(1, full) : full;
    try {
      built = await this.env.build(path, send, { ...size, dpi: s.dpi, density, background: 'transparent' }, { askTrust: reason !== 'type' && reason !== 'external' && reason !== 'settle' });
    } catch (e) {
      if (!token.cancelled) patchSession(key, { status: 'offline', notice: `Could not prepare the render request: ${e instanceof Error ? e.message : String(e)}` }, this.reg);
      return;
    }
    if (token.cancelled || !this.meta.has(key)) return;
    m.deps = built.deps;
    m.lastBuilt = built;
    const req: RenderRequest = {
      ...built.req, sessionId: hostSessionId(key), priority: prio,
      ...(s.flow !== 'default' ? { flowDirection: s.flow } : {}), ...(s.culture ? { language: s.culture } : {}), ...(s.theme !== 'default' ? { theme: s.theme } : {}),
    };
    const input = JSON.stringify({ ...req, sessionId: undefined, priority: undefined });
    const paths = [built.csproj, req.appXamlPath, ...(req.resourceDictionaries ?? []), ...(req.assemblyPaths ?? []), ...(built.depFiles ?? [])].filter((p): p is string => !!p);
    const known = new Map(await this.mtimes([...paths, ...(m.last?.files.map(([p]) => p) ?? [])]));
    if (token.cancelled || !this.meta.has(key)) return;
    if (!m.force && m.last && this.unchanged(key, m.last, input, known)) {
      if (density < full) this.armSettle(m);
      return this.keep(key, m, m.last, { text, version });
    }
    patchSession(key, { buildCsproj: built.needsBuild ? (built.csproj ?? null) : null }, this.reg);
    const forced = m.force;
    m.force = false;
    m.hosted = true;
    const res = await this.env.host.render(req);
    // Counted even when the result is obsolete: a newer request does not make the timeout less real.
    if (!res.cancelled) m.timeouts = res.error?.kind === 'timeout' ? m.timeouts + 1 : 0;
    if (res.cancelled || token.cancelled || !this.meta.has(key)) {
      m.force ||= forced;
      return;
    }
    m.last = null;
    if (!res.offline) {
      m.sources = new Set((res.sourceFiles ?? []).map((f) => this.env.depKey(f)));
      // A failed request without the field (internal error) keeps what is known.
      if (res.ok || res.dependencyFiles) m.loaded = new Set((res.dependencyFiles ?? []).map((f) => this.env.depKey(f)));
      const action = confirmAction(built.unconfirmed) ?? placeholderAction(res.placeholders, built);
      patchSession(key, { action, ...(action?.kind === 'build' && built.csproj ? { buildCsproj: built.csproj } : {}) }, this.reg);
    }
    await this.apply(key, m, res, built, shift, isolateNote, token, { text, version, cssScale });
    if (density < full && res.ok && !token.cancelled && this.meta.has(key)) this.armSettle(m);
    const s2 = getSession(key, this.reg);
    const repeatable = !res.offline && !res.restart && (res.ok ? s2?.status === 'ok' : REPEATABLE_ERRORS.has(res.error?.kind ?? ''));
    if (repeatable && s2) {
      const sources = await this.mtimes([...(res.sourceFiles ?? []), ...(res.dependencyFiles ?? [])]);
      const files = new Map([...sources, ...paths.map((p): [string, number | null] => [p, known.get(p) ?? null])]);
      for (const [p] of sources) if (known.has(p)) files.set(p, known.get(p) ?? null);
      m.last = { input, files: [...files], hadImage: !!s2.image, status: res.ok ? 'ok' : 'error', notice: s2.notice };
    }
    if (m.timeouts >= MAX_TIMEOUTS && this.meta.has(key)) this.showPaused(key);
  }

  private mtimes(paths: readonly string[]): Promise<[string, number | null][]> {
    return Promise.all([...new Set(paths)].map(async (p): Promise<[string, number | null]> => [p, await this.env.mtime(p).catch(() => null)]));
  }

  private unchanged(key: string, last: LastRender, input: string, now: ReadonlyMap<string, number | null>): boolean {
    const s = getSession(key, this.reg);
    return !!s && last.input === input && (!last.hadImage || !!s.image) && (last.status === 'error') === !!s.error && last.files.every(([p, t]) => now.get(p) === t);
  }

  /** Nothing changed since the last render: what is on screen (picture or error) already is the answer. */
  private keep(key: string, m: Meta, last: LastRender, source: { text: string; version: number | undefined }): void {
    const s = getSession(key, this.reg);
    if (!s) return;
    if (m.shown?.text === source.text) m.shown = source;
    const outdated = this.outdated(m, source);
    const e = s.error;
    if (e && this.visible(m) && !outdated) this.env.docs.publishMarkers(m.path, { kind: e.kind, message: e.message, line: e.line, col: e.col });
    patchSession(key, { status: last.status, stale: !!e || outdated, notice: last.notice }, this.reg);
  }

  private async apply(key: string, m: Meta, res: RenderResult, built: BuiltRequest, shift: IsolateShift | null, isolateNote: string | null, token: JobToken, source: { text: string; version: number | undefined; cssScale: number }): Promise<void> {
    const reg = this.reg;
    const notes = [...(isolateNote ? [isolateNote] : []), ...built.notes].join(' ') || null;
    if (res.offline) {
      return void patchSession(key, { status: 'offline', stale: true, notice: res.error?.message ?? 'The preview host is not available.' }, reg);
    }
    const warnings = res.warnings ?? [];
    if (!res.ok) {
      const e = unshiftError(res.error ?? { kind: 'internal', message: 'Render failed.' }, shift);
      // An error position of older text would underline the wrong place: the follow-up render publishes the right one.
      if (this.visible(m) && !this.outdated(m, source)) this.env.docs.publishMarkers(m.path, { kind: e.kind, message: e.message, line: e.line, col: e.col });
      return void patchSession(key, { status: 'error', error: e, warnings, stale: true, elapsedMs: res.elapsedMs, notice: notes }, reg);
    }
    let bytes: Uint8Array | null = null;
    try {
      bytes = res.pngBase64 ? b64(res.pngBase64) : res.pngPath ? await this.env.readBytes(res.pngPath) : null;
    } catch (e) {
      return void patchSession(key, { status: 'offline', stale: true, notice: `Could not read the rendered image: ${e instanceof Error ? e.message : String(e)}` }, reg);
    }
    if (token.cancelled || !this.meta.has(key)) return;
    if (!bytes) return void patchSession(key, { status: 'error', error: { kind: 'internal', message: 'The host returned no image.' } }, reg);
    const meta = { pixelWidth: res.pixelWidth ?? 0, pixelHeight: res.pixelHeight ?? 0, scale: res.scale ?? 1, layoutWidth: res.layoutWidth ?? 0, layoutHeight: res.layoutHeight ?? 0, rootType: res.rootType ?? '', cssScale: source.cssScale };
    const image = this.images.put(key, new Blob([bytes as BlobPart], { type: 'image/png' }), meta, this.visible(m));
    const prev = getSession(key, reg);
    const index = buildIndex(res.elements ?? [], (res.sourceMap ?? []).map((sp) => unshiftSpan(sp, shift)));
    this.env.docs.publishMarkers(m.path, null);
    // XP-17: find the selected / caret element of the old picture in the new one.
    let selectedUid: string | null = null;
    let caretUid: string | null = null;
    if (prev?.index && m.shown) {
      const tracked = this.env.docs.getText(m.path) === source.text ? this.liveIndex(m.path) : null;
      [selectedUid, caretUid] = carryUids([prev.selectedUid, prev.caretUid], { text: m.shown.text, index: prev.index }, { text: source.text, index }, tracked);
    }
    m.shown = source;
    m.remapped = null;
    m.track?.dispose();
    const now = this.env.docs.getText(m.path);
    const track = this.env.docs.track?.bind(this.env.docs);
    m.track = track && now !== undefined ? trackIndex(index, source.text, now, (ranges) => track(m.path, ranges)) : null;
    patchSession(key, {
      status: 'ok', stale: this.outdated(m, source), error: null, warnings, elapsedMs: res.elapsedMs, rootType: res.rootType ?? '', notice: notes, elements: res.elements ?? [], index, hoverUid: null, outlineUid: null,
      selectedUid, caretUid, image, imageLive: !!image, ...(!image && this.visible(m) ? { notice: 'Picture released to stay within the preview memory cap — press Refresh to show it again.' } : {}), imageBytes: decodedBytes(meta), imageKb: Math.round(bytes.length / 102.4) / 10, lastRenderAt: this.env.now(), renderCount: (prev?.renderCount ?? 0) + 1,
    }, reg);
  }

  // ── selection / caret ────────────────────────────────────────────────

  /** Has the buffer changed since `source` was read from it? */
  private outdated(m: Meta, source: { text: string; version: number | undefined }): boolean {
    if (source.version !== undefined && this.env.docs.version(m.path) === source.version) return false;
    const now = this.env.docs.getText(m.path);
    return now !== undefined && now !== source.text;
  }

  /** The source map of the shown picture in CURRENT buffer positions (elements that cannot be located any more are left out). */
  liveIndex(path: string): PreviewIndex | null {
    const key = sessionKey(path);
    const m = this.meta.get(key);
    const index = getSession(key, this.reg)?.index ?? null;
    if (!m || !index || !m.shown || !this.outdated(m, m.shown)) return index;
    const text = this.env.docs.getText(m.path) ?? m.shown.text;
    if (m.track) return m.track.live(text);
    if (m.remapped?.from !== index || m.remapped.text !== text) m.remapped = { from: index, text, to: remapIndex(index, m.shown.text, text) };
    return m.remapped.to;
  }

  private applyCaret(path: string, line: number, col: number): void {
    if (this.env.now() < this.suppressCaretUntil) return;
    const key = sessionKey(path);
    const s = getSession(key, this.reg);
    if (!s || s.suspended) return;
    const uid = uidAtPosition(this.liveIndex(path), line, col);
    if (uid !== s.caretUid) patchSession(key, { caretUid: uid }, this.reg);
  }

  /** Feeds a caret position directly (tests). */
  caretAt(path: string, line: number, col: number): void {
    this.applyCaret(path, line, col);
  }

  private onStructureHover(h: { path: string; line: number; col: number } | null): void {
    const target = h ? sessionKey(h.path) : null;
    for (const m of this.meta.values()) {
      const s = getSession(m.key, this.reg);
      if (!s) continue;
      if (m.key === target && h) patchSession(m.key, { outlineUid: uidAtPosition(this.liveIndex(m.path), h.line, h.col) }, this.reg);
      else if (s.outlineUid) patchSession(m.key, { outlineUid: null }, this.reg);
    }
  }

  /** Click in the preview → select the element's source range (Ctrl = opening tag only, double-click = text-like attribute value). */
  async clickAt(path: string, xDip: number, yDip: number, mode: 'element' | 'tag' | 'attribute', cycle = false): Promise<void> {
    const key = sessionKey(path);
    const s = getSession(key, this.reg);
    if (!s?.index) return;
    const local = uidAtPoint(s.elements, xDip, yDip);
    const index = this.liveIndex(path);
    const hit = await this.env.host.hitTest(xDip, yDip, hostSessionId(key));
    const chain = (hit?.chain?.length ? hit.chain : local.chain).filter((u) => index?.spans.has(u));
    let uid = [hit?.uid, ...chain].find((u) => !!u && index?.spans.has(u)) ?? null;
    if (cycle && chain.length > 1) {
      const i = s.selectedUid ? chain.indexOf(s.selectedUid) : -1;
      if (i >= 0) uid = chain[(i + 1) % chain.length];
    }
    if (uid) await this.reveal(path, uid, mode);
  }

  async reveal(path: string, uid: string, mode: 'element' | 'tag' | 'attribute'): Promise<void> {
    const key = sessionKey(path);
    const span = this.liveIndex(path)?.spans.get(uid);
    const text = this.env.docs.getText(path);
    if (!span || text === undefined) return;
    let r: Range1 = { startLine: span.startLine, startCol: span.startCol, endLine: mode === 'element' ? span.endLine : (span.tagEndLine ?? span.endLine), endCol: mode === 'element' ? span.endCol : (span.tagEndCol ?? span.endCol) };
    if (mode === 'attribute') {
      try {
        const el = elementAt(parseXaml(text, 0), offsetOf(text, span.startLine, span.startCol) + 1);
        const attr = el ? TEXT_ATTRS.map((n) => findAttribute(el, n)).find((a) => !!a) : undefined;
        if (attr) {
          const a = posAt(text, attr.valueRange.start);
          const b = posAt(text, attr.valueRange.end);
          r = { startLine: a.line, startCol: a.col, endLine: b.line, endCol: b.col };
        }
      } catch { /* keep the element range */ }
    }
    this.suppressCaretUntil = this.env.now() + 400;
    await this.env.docs.reveal(path, r);
    patchSession(key, { selectedUid: uid, caretUid: uid }, this.reg);
  }

  /** Source text of an element of the last render (context menu “Copy element XAML”). */
  elementText(path: string, uid: string): string | null {
    const span = this.liveIndex(path)?.spans.get(uid);
    const text = this.env.docs.getText(path);
    if (!span || text === undefined) return null;
    return text.slice(offsetOf(text, span.startLine, span.startCol), offsetOf(text, span.endLine, span.endCol));
  }

  /** Selects without moving the editor (hover/inspector use). */
  select(path: string, uid: string | null): void {
    patchSession(sessionKey(path), { selectedUid: uid }, this.reg);
  }

  // ── view settings ─────────────────────────────────────────────────────

  setView(path: string, patch: Partial<ViewSettings>): void {
    const key = sessionKey(path);
    const m = this.meta.get(key);
    const before = getSession(key, this.reg);
    if (!m || !before) return;
    m.userTouched = true;
    patchSession(key, patch, this.reg);
    const after = getSession(key, this.reg);
    if (!after || after === before) return;
    this.prefs.setView(m.path, pickView(after));
    if (RENDER_FIELDS.some((f) => f in patch && before[f] !== after[f])) this.request(key, 'settings');
  }

  setPan(path: string, x: number, y: number): void {
    patchSession(sessionKey(path), { panX: x, panY: y }, this.reg);
  }

  /** Re-render only the element at the source position as the root (null = back to the whole document). */
  isolate(path: string, at: { line: number; col: number; label?: string } | null): void {
    const key = sessionKey(path);
    patchSession(key, { isolateAt: at ? { line: at.line, col: at.col } : null, isolateLabel: at?.label ?? null, selectedUid: null, hoverUid: null }, this.reg);
    this.request(key, 'settings');
  }

  async buildThenPreview(path: string): Promise<void> {
    const proj = getSession(sessionKey(path), this.reg)?.buildCsproj;
    if (proj && this.env.buildProject) await this.env.buildProject(proj);
    this.refresh(path, 'manual');
  }

  // ── introspection (tests, Services window, leak checks) ───────────────

  getBuilt(path: string): BuiltRequest | null {
    return this.meta.get(sessionKey(path))?.lastBuilt ?? null;
  }
  dependencies(path: string): ReadonlySet<string> {
    const m = this.meta.get(sessionKey(path));
    return new Set([...(m?.deps ?? []), ...(m?.sources ?? [])]);
  }
  isDirty(path: string): boolean {
    return !!this.meta.get(sessionKey(path))?.dirty;
  }
  /** Live resources held by the manager: must be 0/0/0 after every view is detached and every session closed. */
  resources(): { sessions: number; timers: number; listeners: number; views: number } {
    let timers = (this.prefs.pending ? 1 : 0) + (this.fsTimer ? 1 : 0);
    if (this.images.hasTimer()) timers++;
    for (const m of this.meta.values()) timers += (m.typeTimer ? 1 : 0) + (m.settleTimer ? 1 : 0);
    return { sessions: this.meta.size, timers, listeners: this.globalOffs.length + this.lifeOffs.length, views: this.total };
  }

  dispose(): void {
    for (const k of [...this.meta.keys()]) {
      const m = this.meta.get(k);
      if (m) m.refs = { split: 0, tool: 0 };
      this.closeSession(k);
    }
    this.total = 0;
    this.stopGlobal();
    this.images.flushRevokes();
    this.prefs.flush();
  }
}
