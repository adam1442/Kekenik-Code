import { create } from 'zustand';
import { normalizeKey } from '@/platform/path';
import type { TimeRange } from '../host/protocol';
import { hasLaunch, NO_LAUNCH, type LaunchOptions } from '../model/launchOptions';
import { DEFAULT_OPTIONS, type PresetId, type RecordingOptions } from '../model/presets';
import { sameRange } from '../ui/kit/chartMath';

export type ViewId = 'overview' | 'live' | 'cpu' | 'memory' | 'gc' | 'events' | 'threads' | 'freezes' | 'insights' | 'sessions';
export type Mode = 'simple' | 'advanced';

/** Rail order (UX_SPEC). `simple` = also shown in Simple mode. */
export const RAIL: readonly { id: ViewId; simple: boolean; key: string }[] = [
  { id: 'overview', simple: true, key: '1' }, { id: 'live', simple: true, key: '2' }, { id: 'cpu', simple: true, key: '3' }, { id: 'memory', simple: true, key: '4' },
  { id: 'gc', simple: false, key: '5' }, { id: 'events', simple: false, key: '6' }, { id: 'threads', simple: false, key: '7' }, { id: 'freezes', simple: true, key: '8' },
  { id: 'insights', simple: true, key: '9' }, { id: 'sessions', simple: true, key: '0' },
];
export const railFor = (mode: Mode): typeof RAIL => (mode === 'advanced' ? RAIL : RAIL.filter((r) => r.simple));

export interface ExplainTopic { id: string; title: string; what: string; why?: string; fix?: string; /** Selects a tiny inline sketch in the drawer. */ illustration?: 'hotspots' | 'calltree' | 'flame' }

export interface UiState {
  view: ViewId;
  mode: Mode | null; // null = follow the setting `profiler.mode`
  preset: PresetId;
  options: RecordingOptions;
  configuration: 'Release' | 'Debug';
  targetKey: string | null;
  manualPid: number | null;
  /** Advanced launch options by `launchKey(project)`; only projects that have any. */
  launch: Record<string, LaunchOptions>;
  explainOpen: boolean;
  explain: ExplainTopic | null;
  setView(v: ViewId): void;
  setMode(m: Mode): void;
  setPreset(p: PresetId): void;
  setOptions(o: Partial<RecordingOptions>): void;
  setConfiguration(c: 'Release' | 'Debug'): void;
  setTarget(key: string | null, manualPid?: number | null): void;
  setLaunch(projectPath: string, o: Partial<LaunchOptions>): void;
  showExplain(t: ExplainTopic | null): void;
  toggleExplain(): void;
}

const PREFIX = 'kekenik.profiler.ui:';
let wsKey = '';
export const launchKey = (projectPath: string): string => normalizeKey(projectPath);

const workspaceKeyOf = (root: string | undefined): string => (root ?? '').replace(/\\/g, '/').toLowerCase();

/** The launch options of a project, also when a recording starts before the panel has loaded this workspace's preferences. */
export function savedLaunch(root: string | undefined, projectPath: string): LaunchOptions | undefined {
  const ws = workspaceKeyOf(root);
  if (ws === wsKey) return useProfilerUi.getState().launch[launchKey(projectPath)];
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(PREFIX + ws);
    return raw ? readLaunch((JSON.parse(raw) as { launch?: unknown }).launch)[launchKey(projectPath)] : undefined;
  } catch { return undefined; }
}

/** Last view / mode / preset are remembered per workspace (localStorage; a failure only means "not remembered"). */
export function loadPrefs(root: string | undefined): void {
  wsKey = workspaceKeyOf(root);
  try {
    const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(PREFIX + wsKey);
    const p = raw ? (JSON.parse(raw) as Partial<Pick<UiState, 'view' | 'mode' | 'preset' | 'configuration' | 'targetKey' | 'launch'>>) : {};
    useProfilerUi.setState({
      view: RAIL.some((r) => r.id === p.view) ? p.view! : 'overview',
      mode: p.mode === 'simple' || p.mode === 'advanced' ? p.mode : null,
      preset: p.preset ?? 'find',
      configuration: p.configuration === 'Debug' ? 'Debug' : 'Release',
      targetKey: p.targetKey ?? null,
      launch: readLaunch(p.launch),
    });
  } catch { /* corrupt entry: defaults */ }
}

/** Stored text is untrusted: keep only well-formed entries. */
const readLaunch = (saved: unknown): Record<string, LaunchOptions> => Object.fromEntries(
  Object.entries((saved ?? {}) as Record<string, Partial<LaunchOptions> | null>)
    .map(([k, v]) => [k, { args: String(v?.args ?? ''), env: String(v?.env ?? ''), profile: String(v?.profile ?? '') }] as const)
    .filter(([, v]) => hasLaunch(v)),
);

const persist = (): void => {
  try {
    if (typeof localStorage === 'undefined') return;
    const { view, mode, preset, configuration, targetKey, launch } = useProfilerUi.getState();
    localStorage.setItem(PREFIX + wsKey, JSON.stringify({ view, mode, preset, configuration, targetKey, ...(Object.keys(launch).length ? { launch } : {}) }));
  } catch { /* quota or privacy mode */ }
};

export const useProfilerUi = create<UiState>((set) => ({
  view: 'overview', mode: null, preset: 'find', options: { ...DEFAULT_OPTIONS }, configuration: 'Release', targetKey: null, manualPid: null, launch: {}, explainOpen: true, explain: null,
  setView: (view) => { set({ view }); persist(); },
  setMode: (mode) => { set({ mode }); persist(); },
  setPreset: (preset) => { set({ preset }); persist(); },
  setOptions: (o) => set((s) => ({ options: { ...s.options, ...o } })),
  setConfiguration: (configuration) => { set({ configuration }); persist(); },
  setTarget: (targetKey, manualPid) => { set((s) => ({ targetKey, manualPid: manualPid === undefined ? s.manualPid : manualPid })); persist(); },
  setLaunch: (projectPath, o) => {
    set((s) => {
      const key = launchKey(projectPath);
      const next = { ...NO_LAUNCH, ...s.launch[key], ...o };
      const launch = { ...s.launch };
      // Cleared fields leave nothing behind in storage.
      if (hasLaunch(next)) launch[key] = next; else delete launch[key];
      return { launch };
    });
    persist();
  },
  showExplain: (explain) => set(explain ? { explain, explainOpen: true } : { explain: null }),
  toggleExplain: () => set((s) => ({ explainOpen: !s.explainOpen })),
}));

/** The shared brush of the master timeline: every view honours it. `Esc` clears it. */
export const useTimeRange = create<{ range: TimeRange | null; set(r: TimeRange | null): void; clear(): void }>((set, get) => ({
  range: null,
  set: (range) => { if (!sameRange(get().range, range)) set({ range }); },
  clear: () => { if (get().range) set({ range: null }); },
}));
