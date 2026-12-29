import { getSetting } from '@/features/settings/api';
import { isPowerSave } from '@/features/resources/powerSave';
import { applyStaticFindings, clearStatic, setStaticStatus, useBindingErrors, type StaticState } from './store';

/**
 * Keeps the static findings of the Binding Errors window up to date. A cheap timer compares a signature of the XAML project
 * service (project versions + ready flags); when it changed and then stayed the same for one more tick (the user stopped typing)
 * the XAML is analysed again. Nothing runs without a WPF project, in Power Save Mode, or when `bindingErrors.staticAnalysis` is off.
 */
const TICK_MS = 2000;
let timer: ReturnType<typeof setInterval> | undefined;
let lastSig = '';
let scannedSig = '';
let generation = 0;
let running = false;

type RuntimeMod = typeof import('../xaml/project/runtime/service');
let runtimeMod: RuntimeMod | null = null;
const runtime = async (): Promise<RuntimeMod> => (runtimeMod ??= await import('../xaml/project/runtime/service'));

function signature(rt: NonNullable<ReturnType<RuntimeMod['getRuntime']>>): string {
  return rt.allProjects().map((p) => `${p.info.path}:${p.version}:${p.ready ? 1 : 0}`).join('|');
}

/** Sets the state only when it changes (the timer calls this every tick). */
function setState(state: StaticState): void {
  if (useBindingErrors.getState().staticStatus.state !== state) setStaticStatus({ state });
}

async function scan(force: boolean): Promise<void> {
  if (running) return;
  const mod = await runtime();
  const rt = mod.getRuntime();
  if (!getSetting<boolean>('bindingErrors.staticAnalysis')) {
    scannedSig = '';
    clearStatic();
    setState('off');
    return;
  }
  if (!rt || rt.allProjects().length === 0) {
    if (scannedSig !== '-') { scannedSig = '-'; clearStatic(); }
    setState('no-project');
    return;
  }
  const sig = signature(rt);
  if (!force && (sig !== lastSig || sig === scannedSig)) { lastSig = sig; return; }
  if (!rt.allProjects().some((p) => p.ready)) { setState('indexing'); return; }
  running = true;
  const my = ++generation;
  scannedSig = sig;
  lastSig = sig;
  setStaticStatus({ state: 'scanning' });
  const t0 = performance.now();
  try {
    const { scanProjects } = await import('./staticScan');
    const r = await scanProjects(rt, { maxFiles: getSetting<number>('bindingErrors.maxXamlFiles') || 800, cancelled: () => my !== generation });
    if (my === generation) {
      applyStaticFindings(r.findings, { state: r.ready < r.total ? 'indexing' : 'done', files: r.files, at: Date.now(), ms: Math.round(performance.now() - t0) });
    }
  } catch (e) {
    console.warn('[bindingErrors] static analysis failed', e);
    setStaticStatus({ state: 'done' });
  } finally {
    if (my === generation) running = false;
  }
}

/** Runs the analysis now (Rescan button, settings change). */
export function rescanNow(): Promise<void> {
  generation++;
  running = false;
  return scan(true);
}

export function startStaticMonitor(): () => void {
  if (timer) return () => undefined;
  const tick = (): void => {
    if (isPowerSave()) return;
    void scan(false);
  };
  timer = setInterval(tick, TICK_MS);
  // The first look happens a little after startup, once the XAML service has begun indexing.
  const first = setTimeout(tick, 1500);
  return () => {
    clearTimeout(first);
    if (timer) clearInterval(timer);
    timer = undefined;
    generation++;
    lastSig = '';
    scannedSig = '';
    running = false;
    clearStatic();
    useBindingErrors.setState({ staticStatus: { state: 'off', files: 0, at: 0, ms: 0 } });
  };
}
