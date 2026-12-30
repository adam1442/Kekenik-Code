import { create } from 'zustand';
import type { AiLocalStatus, AiProgress, AiServerStatus, Catalog, LocalBackend, LocalModelFile, StartOptions, TestResult } from './backend';
import { TauriLocalBackend } from './tauriBackend';

export interface PanelState {
  status: AiLocalStatus | null;
  catalog: Catalog | null;
  local: LocalModelFile[];
  progress: Record<string, AiProgress>;
  server: AiServerStatus | null;
  error: string | null;
  testing: boolean;
  testResult: TestResult | null;
}

/** State of the settings panel. Native events are listened to only while the panel is open (`attach` / detach). */
export const usePanel = create<PanelState>(() => ({ status: null, catalog: null, local: [], progress: {}, server: null, error: null, testing: false, testResult: null }));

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

/** Starts listening; returns the function that stops it and releases the backend. */
export function attach(): () => void {
  let off: (() => void)[] = [];
  let dead = false;
  void refresh();
  void Promise.all([
    be().onDownload((p) => {
      usePanel.setState((s) => {
        const progress = { ...s.progress };
        if (p.state === 'ready' || p.state === 'cancelled') delete progress[p.target];
        else progress[p.target] = p;
        return { progress };
      });
      if (p.state === 'ready' || p.state === 'failed' || p.state === 'cancelled') void refresh();
    }),
    be().onServer((server) => usePanel.setState({ server })),
  ]).then((u) => { if (dead) u.forEach((f) => f()); else off = u; }).catch(() => undefined);
  return () => { dead = true; off.forEach((f) => f()); off = []; backend?.dispose(); backend = null; };
}

const run = async (f: () => Promise<unknown>): Promise<void> => {
  try { await f(); usePanel.setState({ error: null }); } catch (e) { usePanel.setState({ error: msg(e) }); }
};
export const installEngine = (): Promise<void> => run(() => be().downloadEngine());
export const downloadModel = (id: string): Promise<void> => run(() => be().downloadModel(id));
export const cancelDownload = (target: string): Promise<void> => run(() => be().cancelDownload(target));
export const importModel = (path: string): Promise<void> => run(() => be().importModel(path));
export const stopServer = (): Promise<void> => run(async () => { await be().stop(); await refresh(); });
export const startServer = (o: StartOptions): Promise<void> => run(async () => { usePanel.setState({ server: { ...(usePanel.getState().server ?? emptyServer), state: 'starting', message: 'Loading the model...' } }); await be().start(o); await refresh(); });
export async function testModel(o: StartOptions): Promise<void> {
  usePanel.setState({ testing: true, testResult: null });
  try { usePanel.setState({ testResult: await be().test(o) }); } catch (e) { usePanel.setState({ error: msg(e) }); }
  usePanel.setState({ testing: false });
  void refresh();
}
const emptyServer: AiServerStatus = { state: 'stopped', modelFile: null, restarts: 0, message: null, error: null, errorKind: null, logPath: null };
