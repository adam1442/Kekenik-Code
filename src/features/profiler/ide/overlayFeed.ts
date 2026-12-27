import { platform } from '@/app/services';
import { useWorkspace } from '@/state/workspace.store';
import { profilerHost } from '../host/client';
import { CpuQueries } from '../host/cpuQueries';
import type { Finding } from '../host/insightsQueries';
import type { HotSpotRow, Session } from '../host/protocol';
import { getPaths } from '../session/paths';
import { useSessions } from '../store/sessionsStore';
import { getSetting } from '@/features/settings/api';
import { isCancelled } from '../cpu/asyncUtil';
import { buildOverlay } from './overlayModel';
import { feedControl, useOverlay } from './overlayStore';
import { fileKey } from './pathKey';
import { syncProblems } from './problemsSync';
import { publishGauge } from './statusStore';
import { resolveSource } from './resolverService';

/**
 * Keeps the overlay store equal to the session selected in the Profiler: top methods (Hot spots) + findings (Insights) with
 * source locations resolved to workspace files. Started once by ProfilerPanel; stays active when the window is closed (the
 * overlay is meant to be used while editing), stopped when the plugin is disabled.
 */
let seq = 0;
const IGNORE_KEY = 'kekenik.profiler.ignored:';
/** The folder `ignored` was loaded for: the list is only ever saved back under this one. */
let ignoredRoot = '';
/** Sessions whose analysis the user opened: analysing them again costs nothing the user did not ask for. */
const opened = new Set<string>();
/** Sessions the host had no current analysis for (never built, or built by an older version): loaded once one exists. */
const uncached = new Set<string>();
/** The overlay gives way to every user request; it tries again after this long. */
const RETRY_MS = 1500;
let running: AbortController | null = null;
let retry: ReturnType<typeof setTimeout> | undefined;

function stopLoading(): void {
  running?.abort();
  running = null;
  if (retry) clearTimeout(retry);
}

/** Only a recording that was analysed already: selecting one must not start heavy CPU work by itself. */
const canLoad = (s: Session): boolean => s.state === 'analyzed' || ((s.state === 'saved' || s.state === 'incomplete') && opened.has(s.sessionId));

const isUncached = (e: unknown): boolean => (e as { code?: string } | null)?.code === 'E_NOT_ANALYZED';

function loadIgnored(): void {
  ignoredRoot = useWorkspace.getState().root ?? '';
  let list: string[] = [];
  try { const raw = localStorage.getItem(IGNORE_KEY + ignoredRoot); if (raw) list = JSON.parse(raw) as string[]; } catch { /* not remembered */ }
  useOverlay.getState().setIgnored(list);
}

export async function loadOverlay(session: Session | null): Promise<void> {
  const my = ++seq;
  stopLoading();
  if (!session || !canLoad(session)) { useOverlay.getState().clear(); syncProblems(); return; }
  if (getSetting<boolean>('profiler.editor.overlay') === false && getSetting<boolean>('profiler.problems.show') === false) return;
  try {
    const paths = await getPaths();
    const ref = { sessionId: session.sessionId, ...paths };
    if (my !== seq) return;
    const abort = (running = new AbortController());
    const q = new CpuQueries({ on: (e, cb) => profilerHost.on(e, cb), request: (type, params, o) => profilerHost.request(type, { ...(params as object), cachedOnly: true } as typeof params, { ...o, background: true }) }, ref);
    abort.signal.addEventListener('abort', () => q.cancel());
    /** Failures leave a part of the overlay empty; giving way to the user restarts the whole load. */
    const optional = (e: unknown): null => { if (isCancelled(e) || isUncached(e)) throw e; return null; };
    const hot = await q.hotSpots({ limit: 400, myCodeOnly: true, sort: { key: 'inclusive', desc: true } }).catch(optional);
    const rows: HotSpotRow[] = hot?.rows ?? [];
    let findings: Finding[] = [];
    try { findings = (await profilerHost.request('insights.list', { ...ref, level: 'advanced', suppressed: useOverlay.getState().ignored, cachedOnly: true }, { timeoutMs: 120_000, signal: abort.signal, background: true })).findings; } catch (e) { optional(e); /* the overlay still works with the hot spots only */ }
    if (my !== seq) return;

    // Resolve every host path once (cache inside the resolver); findings without a file are located by type / member.
    const resolved = new Map<string, string | null>();
    const fs = platform().fs;
    const mtimes = new Map<string, number>();
    const hostFiles = new Set<string>([...rows.map((r) => r.method.file), ...findings.flatMap((f) => f.locations.map((l) => l.file))].filter((x): x is string => !!x));
    for (const f of hostFiles) resolved.set(fileKey(f), (await resolveSource({ file: f }))?.path ?? null);
    const enriched: Finding[] = [];
    for (const f of findings) {
      const locations = [];
      for (const l of f.locations) {
        if (l.file || !l.type) { locations.push(l); continue; }
        const r = await resolveSource({ type: l.type, member: l.method });
        if (r) { resolved.set(fileKey(r.path), r.path); locations.push({ ...l, file: r.path, line: r.line ?? l.line }); } else locations.push(l);
      }
      enriched.push({ ...f, locations });
    }
    for (const p of new Set([...resolved.values()].filter((x): x is string => !!x))) { const st = await fs.stat(p).catch(() => null); if (st) mtimes.set(fileKey(p), st.mtimeMs); }
    if (my !== seq) return;
    const startMs = Date.parse(session.createdUtc);
    useOverlay.getState().setData(buildOverlay({
      sessionId: session.sessionId, title: session.title, recordedEndMs: (Number.isFinite(startMs) ? startMs : Date.now()) + (session.durationMs || 0),
      lostEvents: session.lostEvents, rows, findings: enriched, resolved, mtimes,
    }));
    syncProblems();
  } catch (e) {
    if (my !== seq) return;
    if (isCancelled(e)) { retry = setTimeout(() => void loadOverlay(session), RETRY_MS); return; }
    if (isUncached(e)) uncached.add(session.sessionId);
    useOverlay.getState().clear(); syncProblems();
  }
}

/** Idempotent. */
export function ensureOverlayFeed(): void {
  if (feedControl.stop) return;
  loadIgnored();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void loadOverlay(useSessions.getState().selected), 300);
  };
  const unsubSessions = useSessions.subscribe((s, p) => {
    if (s.selected?.sessionId === p.selected?.sessionId && s.selected?.state === p.selected?.state) return;
    schedule();
  });
  const unsubAnalyzed = profilerHost.on('client.analyzed', (id) => {
    if (typeof id !== 'string') return;
    const missed = uncached.delete(id);
    if (!missed && opened.has(id)) return;
    opened.add(id);
    const selected = useSessions.getState().selected;
    // An `analyzed` session is loaded on selection already, unless its cache was missing or old then.
    if (selected?.sessionId === id && (missed || selected.state !== 'analyzed')) schedule();
  });
  const unsubIgnored = useOverlay.subscribe((s, p) => {
    if (s.ignored === p.ignored) return;
    try { localStorage.setItem(IGNORE_KEY + ignoredRoot, JSON.stringify(s.ignored)); } catch { /* ignore */ }
    syncProblems();
  });
  // Another folder: its own ignore list, and nothing of the old recording stays in the editor.
  const unsubWorkspace = useWorkspace.subscribe((s, p) => {
    if (s.root === p.root) return;
    seq++;
    stopLoading();
    opened.clear();
    uncached.clear();
    if (timer) clearTimeout(timer);
    loadIgnored();
    useOverlay.getState().clear();
    syncProblems();
  });
  void loadOverlay(useSessions.getState().selected);
  // Live gauge for the status bar: at most one publish per second, only while a live feed is on.
  let gaugeOff: (() => void) | undefined;
  let lastGauge = 0;
  void import('../store/liveStore').then(({ useLive }) => {
    if (!feedControl.stop) return;
    gaugeOff = useLive.subscribe((s) => {
      const now = Date.now();
      if (s.status !== 'on') { publishGauge({ live: false }); return; }
      if (now - lastGauge < 1000 || !s.latest) return;
      lastGauge = now;
      publishGauge({ live: true, cpu: s.latest.cpuPercent, mb: s.latest.workingSetBytes === null ? null : s.latest.workingSetBytes / 1048576 });
    });
  });
  feedControl.stop = () => { seq++; stopLoading(); unsubAnalyzed(); gaugeOff?.(); publishGauge({ live: false }); if (timer) clearTimeout(timer); unsubSessions(); unsubIgnored(); unsubWorkspace(); feedControl.stop = null; };
}
