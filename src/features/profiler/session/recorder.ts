import { ProfilerError, type ProfilerHostClient } from '../host/client';
import { startRecording, type ActiveRecording } from '../host/recording';
import type { AnalyzeProgressEvent, Session, SessionProgressEvent, SessionStartParams, SessionStateEvent } from '../host/protocol';
import type { LaunchProfile } from '@/features/project/types';
import { dirname } from '@/platform/path';
import { toFailure } from '../model/errors';
import { hasLaunch, projectProfiles, resolveLaunch, type LaunchOptions } from '../model/launchOptions';
import { canStart, isBusy } from '../model/recordingMachine';
import { isLowMemory, lowMemorySettings, shouldExplain, type LowMemorySetting } from '../model/lowMemory';
import { STRINGS } from '../strings';
import { buildSettings, type Preset, type RecordingOptions } from '../model/presets';
import { targetTitle, type ProfileContext, type ProfileTarget } from '../model/targets';
import { useRecording, recordingState } from '../store/recordingStore';
import { UI } from '../strings.ui';

export interface Paths { sessionsDir: string; workspaceKey: string }
export interface ResolvedProject extends ProfileContext { dll: string; cwd: string }

/** Everything the recorder needs from the outside world. Tests pass fakes. */
export interface RecorderDeps {
  client: Pick<ProfilerHostClient, 'request' | 'on' | 'hold' | 'ensureStarted'>;
  paths(): Promise<Paths>;
  resolveProject(t: Extract<ProfileTarget, { kind: 'project' }>, configuration: string): Promise<ResolvedProject>;
  build(p: { projectPath: string; configuration: string; framework: string; title: string }): Promise<boolean>;
  exists(path: string): Promise<boolean>;
  /** Starts the built app in the Run window and resolves with its process id. `onExit` fires when it ends. */
  launchInRunWindow(p: { title: string; dll: string; cwd: string; args?: string[]; env?: Record<string, string>; onExit(): void }): Promise<number>;
  /** The profiles of the project's launchSettings.json. */
  launchProfiles?(projectPath: string): Promise<LaunchProfile[]>;
  now(): number;
  /** Setting `profiler.lowMemoryMode`; default `auto`. */
  lowMemoryMode?(): LowMemorySetting;
  /** The recording has been analyzed (refresh lists, notify…). */
  onReady?(session: Session, recordedIn: Paths): void;
}

export interface StartRequest { target: ProfileTarget; preset: Preset; options: RecordingOptions; configuration: 'Release' | 'Debug'; /** Project targets only. */ launch?: LaunchOptions }

class Cancelled extends Error {}
const ANALYSIS_TIMEOUT_MS = 10 * 60_000;

export class Recorder {
  private active: ActiveRecording | null = null;
  private cancelled = false;
  private analysisAbort: AbortController | null = null;
  private analysing: { sessionId: string; sessionsDir: string; workspaceKey: string } | null = null;
  private offs: (() => void)[] = [];

  constructor(private readonly deps: RecorderDeps) {}

  private get dispatch() { return useRecording.getState().dispatch; }

  private check(): void { if (this.cancelled) throw new Cancelled(); }

  private fail(e: unknown): void {
    if (e instanceof Cancelled) return;
    this.cleanup();
    this.dispatch({ type: 'fail', failure: toFailure(e) });
  }

  private cleanup(): void { this.offs.forEach((f) => f()); this.offs = []; this.active = null; }

  /** Starts a recording of a project (build → launch → record) or of a running process. Never throws: failures become state. */
  async start(req: StartRequest): Promise<void> {
    if (!canStart(recordingState().state)) return;
    this.cancelled = false;
    this.dispatch({ type: 'prepare', title: targetTitle(req.target) });
    try { await this.prepareAndRecord(req); } catch (e) { this.fail(e); }
  }

  private async prepareAndRecord(req: StartRequest): Promise<void> {
    const { client } = this.deps;
    const store = useRecording.getState();
    await client.ensureStarted();
    this.check();
    const paths = await this.deps.paths();
    const attachPid = req.target.kind === 'process' ? req.target.pid : null;
    const env = await client.request('env.check', { dataDir: paths.sessionsDir, ...(attachPid ? { pid: attachPid } : {}) });
    this.check();
    const low = isLowMemory(this.deps.lowMemoryMode?.() ?? 'auto', env.ram);
    const notes = env.warnings.map((w) => `${w.message} ${w.hint}`.trim());
    if (low) notes.push(shouldExplain() ? STRINGS.lowMemory.explain : STRINGS.lowMemory.active);
    store.patch({ notes });

    const built = buildSettings(req.preset, req.options);
    const settings = low ? lowMemorySettings(built) : built;
    const base = { sessionsDir: paths.sessionsDir, workspaceKey: paths.workspaceKey, settings };
    let params: SessionStartParams;

    if (req.target.kind === 'process') {
      params = { mode: 'attach', pid: req.target.pid, exePath: null, args: null, cwd: null, env: null, suspendOnStartup: false, method: null, ...base };
    } else {
      const launch = await this.launchFor(req.target.projectPath, req.launch);
      this.check();
      const ctx = await this.deps.resolveProject(req.target, req.configuration);
      store.patch({ context: ctx, builtRelease: req.configuration === 'Release', debugBuild: req.configuration === 'Debug' });
      this.dispatch({ type: 'step', step: 'building' });
      const ok = await this.deps.build({ projectPath: req.target.projectPath, configuration: ctx.configuration, framework: ctx.framework, title: UI.phase.building });
      this.check();
      if (!ok) throw new ProfilerError('E_BUILD_FAILED', UI.steps.buildFailed);
      if (!(await this.deps.exists(ctx.dll))) throw new ProfilerError('E_NO_OUTPUT', UI.steps.noOutput);
      this.dispatch({ type: 'step', step: 'starting' });
      // A launch profile means "start it like the Run button does": from the project folder (web apps need it).
      const cwd = launch.profile ? dirname(req.target.projectPath) : ctx.cwd;
      // Arguments may be secrets: the host is asked not to copy them into session.json.
      const hidden = launch.args ? { hideArgs: true } : {};
      if (req.preset.launchSuspended) {
        params = { mode: 'launch', pid: null, exePath: ctx.dll, args: launch.args, cwd, env: launch.env, suspendOnStartup: true, method: 'port', ...hidden, ...base };
      } else {
        const extra = { ...(launch.args ? { args: launch.args } : {}), ...(launch.env ? { env: launch.env } : {}) };
        const pid = await this.deps.launchInRunWindow({ title: ctx.name, dll: ctx.dll, cwd, ...extra, onExit: () => this.dispatch({ type: 'targetExited' }) });
        this.check();
        params = { mode: 'attach', pid, exePath: null, args: null, cwd: null, env: null, suspendOnStartup: false, method: null, waitForRuntime: true, ...hidden, ...base };
      }
    }

    const active = await startRecording(client, params, (s) => this.onState(s));
    this.active = active;
    if (this.cancelled) { void active.stop().catch(() => undefined); return; }
    this.dispatch({ type: 'started', sessionId: active.sessionId, pid: active.pid, atMs: this.deps.now() });
    store.patch({ plannedMs: settings.durationSeconds * 1000 });
    this.offs.push(client.on('session.progress', (d) => {
      const p = d as SessionProgressEvent;
      if (p.sessionId === active.sessionId) this.dispatch({ type: 'progress', elapsedMs: p.elapsedMs, fileBytes: p.fileBytes, lostEvents: p.lostEvents });
    }));
    active.finished.then((f) => void this.onFinished(f, paths), (e) => this.fail(e));
  }

  private async launchFor(projectPath: string, o: LaunchOptions | undefined): Promise<{ args: string[] | null; env: Record<string, string> | null; profile: boolean }> {
    if (!o || !hasLaunch(o)) return { args: null, env: null, profile: false };
    let profile: LaunchProfile | undefined;
    if (o.profile) {
      const all = (await this.deps.launchProfiles?.(projectPath)) ?? [];
      profile = projectProfiles(all).find((p) => p.name === o.profile);
      // Starting without it would silently record a differently configured app.
      if (!profile) throw new ProfilerError('E_LAUNCH_PROFILE', UI.launch.missing(o.profile), UI.launch.missingHint);
    }
    return { ...resolveLaunch(o, profile), profile: !!profile };
  }

  private onState(s: SessionStateEvent): void {
    if (s.state === 'stopping') this.dispatch({ type: 'stop' });
    if (s.state === 'recording' || s.state === 'stopping') this.dispatch({ type: 'progress', elapsedMs: s.elapsedMs, fileBytes: s.fileBytes, lostEvents: s.lostEvents });
  }

  private async onFinished(f: SessionStateEvent, paths: Paths): Promise<void> {
    this.offs.forEach((o) => o());
    this.offs = [];
    if (f.state === 'failed') { this.fail(new ProfilerError(f.reason?.code ?? 'E_INTERNAL', f.reason?.message ?? '', f.reason?.hint)); return; }
    let session: Session;
    try {
      session = (await this.deps.client.request('session.open', { sessionId: f.sessionId, sessionsDir: paths.sessionsDir, workspaceKey: paths.workspaceKey })).session;
    } catch (e) { this.fail(e); return; }
    this.dispatch({ type: 'saved', session });
    if (recordingState().state !== 'analyzing') return;
    if (session.target.configuration === 'debug') useRecording.getState().patch({ debugBuild: true });
    await this.analyze(session, paths);
  }

  private async analyze(session: Session, paths: Paths): Promise<void> {
    const { client } = this.deps;
    const abort = (this.analysisAbort = new AbortController());
    const off = client.on('analyze.progress', (d) => {
      const e = d as AnalyzeProgressEvent;
      this.dispatch({ type: 'analyzeProgress', phase: UI.phase.analyze[e.phase] ?? e.phase, percent: e.percent });
    });
    const release = client.hold();
    const ref = (this.analysing = { sessionId: session.sessionId, sessionsDir: paths.sessionsDir, workspaceKey: paths.workspaceKey });
    try {
      const r = await client.request('analyze.start', ref, { signal: abort.signal, timeoutMs: ANALYSIS_TIMEOUT_MS });
      this.dispatch({ type: 'analyzed', session: r.summary });
      this.deps.onReady?.(r.summary, paths);
    } catch (e) {
      if ((e as { code?: string }).code === 'E_CANCELLED') this.dispatch({ type: 'cancel' });
      else this.fail(e);
    } finally {
      off();
      release();
      this.analysisAbort = null;
      this.analysing = null;
      this.cleanup();
    }
  }

  /** Stop button: ends a recording (it is then saved and analyzed) or cancels the preparation. */
  async stop(): Promise<void> {
    const st = recordingState().state;
    if (st === 'preparing') { this.cancelled = true; this.dispatch({ type: 'stop' }); return; }
    if (st !== 'recording') return;
    this.dispatch({ type: 'stop' });
    try { await this.active?.stop(); } catch (e) { if (isBusy(recordingState().state) && recordingState().state !== 'analyzing') this.fail(e); }
  }

  /** The user's "cancel analysis": stops the host's work too, not only the wait for it. */
  cancelAnalysis(): void {
    // A host that does not know the request just keeps working, as before.
    if (this.analysing) void this.deps.client.request('analyze.cancel', this.analysing).catch(() => {});
    this.analysisAbort?.abort();
  }

  /** Back to the start screen (only when nothing is running). */
  reset(): void { this.dispatch({ type: 'reset' }); }
}
