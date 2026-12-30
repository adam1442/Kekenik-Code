import { create } from 'zustand';
import { setSetting } from '@/features/settings/api';
import { useSettings } from '@/state/settings.store';
import { deleteModelFile, runConnectionTest, switchModel, type ActionEnv, type TestReport, type TestStep } from './actions';
import type { AiLocalStatus, AiProgress, AiServerStatus, Catalog, LocalBackend, LocalModelFile, StartOptions } from './backend';
import { SpeedMeter } from './format';
import { localAiWanted } from './policy';
import { getLocalSettings } from './settings';
import { TauriLocalBackend } from './tauriBackend';

export interface PanelState {
  status: AiLocalStatus | null;
  catalog: Catalog | null;
  local: LocalModelFile[];
  progress: Record<string, AiProgress>;
  server: AiServerStatus | null;
  error: string | null;
  testing: boolean;
  report: TestReport | null;
  steps: TestStep[];
  /** Bytes per second of running downloads, by target. */
  speeds: Record<string, number>;
  /** Working set of the model process (null = not running / unknown). */
  rss: number | null;
  /** A model switch / delete is in progress. */
  busy: boolean;
}

/** State of the settings panel. Native events are listened to only while the panel is open (`attach` / detach). */
export const usePanel = create<PanelState>(() => ({ status: null, catalog: null, local: [], progress: {}, server: null, error: null, testing: false, report: null, steps: [], speeds: {}, rss: null, busy: false }));

let backend: LocalBackend | null = null;
const be = (): LocalBackend => (backend ??= new TauriLocalBackend());
export const setPanelBackend = (b: LocalBackend | null): void => { backend = b; };

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export async function refresh(): Promise<void> {
  try {
    const b = be();
    const [status, catalog, local] = await Promise.all([b.status(), usePanel.getState().catalog ? Promise.resolve(usePanel.getState().catalog as Catalog) : b.catalog(), b.listModels()]);
    const progress: Record<string, AiProgress> = {};
    for (const d of status.downloads) progress[d.target] = d;
    usePanel.setState({ status, catalog, local, progress, server: status.server, error: null });
  } catch (e) {
    usePanel.setState({ error: `Local models need the desktop app (${msg(e)})` });
  }
}

/**
 * Starts listening; returns the function that stops it and releases the backend. The two registrations are independent: one failing
 * does not affect the other, and each one that completes after the panel was closed is released at once (never left behind).
 */
export function attach(): () => void {
  const off: (() => void)[] = [];
  let dead = false;
  const keep = (reg: Promise<() => void>): void => { void reg.then((u) => { if (dead) u(); else off.push(u); }, () => undefined); };
  void refresh();
  const b = be();
  keep(b.onDownload((p) => {
    if (dead) return; // an event that was already on its way when the panel closed
    usePanel.setState((s) => {
      const progress = { ...s.progress };
      const speeds = { ...s.speeds };
      if (p.state === 'ready' || p.state === 'cancelled') { delete progress[p.target]; delete speeds[p.target]; meters.delete(p.target); }
      else {
        progress[p.target] = p;
        if (p.state === 'downloading') { const m = meters.get(p.target) ?? meters.set(p.target, new SpeedMeter()).get(p.target)!; speeds[p.target] = m.push(p.receivedBytes, Date.now()); }
        else delete speeds[p.target];
      }
      return { progress, speeds };
    });
    if (p.state === 'ready' || p.state === 'failed' || p.state === 'cancelled') void refresh();
  }));
  keep(b.onServer((server) => { if (!dead) usePanel.setState({ server }); }));
  return () => { dead = true; for (const f of off.splice(0)) f(); backend?.dispose(); backend = null; };
}

const meters = new Map<string, SpeedMeter>();

const run = async (f: () => Promise<unknown>): Promise<void> => {
  try { await f(); usePanel.setState({ error: null }); } catch (e) { usePanel.setState({ error: msg(e) }); }
};
export const installEngine = (): Promise<void> => run(() => be().downloadEngine());
export const downloadModel = (id: string): Promise<void> => run(() => be().downloadModel(id));
export const cancelDownload = (target: string): Promise<void> => run(() => be().cancelDownload(target));
export const importModel = (path: string): Promise<void> => run(() => be().importModel(path));
export const stopServer = (): Promise<void> => run(async () => { await be().stop(); usePanel.setState({ rss: null }); await refresh(); });
/** The explicit Start button: a deliberate user action, deliberately NOT subject to `localAiWanted` (that policy gates only *automatic* starts: `selectModel`, the lazy runtime). */
export const startServer = (o: StartOptions): Promise<void> => run(async () => { usePanel.setState({ server: { ...(usePanel.getState().server ?? emptyServer), state: 'starting', message: 'Loading the model...' } }); await be().start(o); await refresh(); });
export const verifyModel = (id: string): Promise<void> => run(() => be().verifyModel(id));
export const openModelsDir = (): Promise<void> => run(() => be().openModelsDir());

const env = (): ActionEnv => ({
  backend: be(),
  settings: getLocalSettings,
  set: (k, v) => { setSetting(k, v); },
  raw: (k) => useSettings.getState().values[k],
  now: () => performance.now(),
  autoStart: () => localAiWanted(useSettings.getState().values),
});

/** Stops the old model completely, starts the new one (when the feature is on). No application restart. */
export const selectModel = (file: string): Promise<void> => run(async () => {
  usePanel.setState({ busy: true });
  try { await switchModel(env(), file); } finally { usePanel.setState({ busy: false, rss: null }); await refresh(); }
});
export const removeModel = (file: string): Promise<void> => run(async () => {
  usePanel.setState({ busy: true });
  try { await deleteModelFile(env(), file); } finally { usePanel.setState({ busy: false, rss: null }); await refresh(); }
});

let testAbort: AbortController | null = null;
export const cancelTest = (): void => testAbort?.abort();
export async function testConnection(): Promise<void> {
  testAbort = new AbortController();
  usePanel.setState({ testing: true, report: null, steps: [], error: null });
  try {
    const report = await runConnectionTest(env(), (st) => usePanel.setState((s) => ({ steps: [...s.steps, st] })), testAbort.signal);
    usePanel.setState({ report });
  } catch (e) { usePanel.setState({ error: msg(e) }); }
  usePanel.setState({ testing: false });
  testAbort = null;
  void refresh();
}

/** Memory of the model process; polled by the panel only while a model is running and the panel is open. */
export async function pollProcess(): Promise<void> {
  try { const i = await be().processInfo(); usePanel.setState({ rss: i.pid ? i.rssBytes : null }); } catch { usePanel.setState({ rss: null }); }
}
const emptyServer: AiServerStatus = { state: 'stopped', modelFile: null, restarts: 0, message: null, error: null, errorKind: null, logPath: null, pid: null };
