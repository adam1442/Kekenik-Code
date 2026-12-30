import type * as M from 'monaco-editor';
import { platformReady } from '@/app/services';
import { docEvents, getDocState, listDocs, type Doc } from '@/features/editor/service/documents';
import { onMonacoLoaded } from '@/features/editor/monaco/loader';
import { join } from '@/platform/path';
import { useSettings } from '@/state/settings.store';
import { useWorkspace } from '@/state/workspace.store';
import { SmartEngine, type DocEvent, type EngineSources } from './engine';
import { setRankImpl, setCandidateSink, clearProtectedLines, protectInsertedLines } from './hook';
import type { GhostRuntime } from './ghost/runtime';
import type { RankContext } from './ranking';
import { getSmartSettings, onSmartChanged, type SmartSettings } from './settings';
import { useSmartStatus } from './statusStore';
import { SmartStorage } from './storage';
import type { StyleValues } from './style/model';
import { fromEditorConfig, type ResolvedStyle } from './style/resolve';
import { aiExtraSources } from '@/features/ai/hook';

/**
 * Wires the engine into the real application. Loaded lazily (dynamic import from `register.ts`) and only while
 * `smart.enabled` is on; `disableSmart()` removes every listener / timer / hook and frees the learned data from memory.
 */

let engine: SmartEngine | null = null;
let starting: Promise<void> | null = null;
let stopping: Promise<void> | null = null;
let rankSubs: { dispose(): void }[] = [];
let monacoSub: { dispose(): void } | null = null;
let settingsOff: (() => void) | null = null;
let ghost: GhostRuntime | null = null;
let ghostLoad: { dispose(): void } | null = null;
let ghostGen = 0;
/** Ghost runtimes that are still saving their data. Off → on must not start a new runtime (which reads that data) before they are done. */
const ghostStops = new Set<Promise<void>>();
const settleGhostStops = (): Promise<unknown> => Promise.allSettled([...ghostStops]);
let ghostEnv: { fs: Awaited<typeof platformReady>['fs']; sources: EngineSources } | null = null;
const ctxByItem = new WeakMap<object, RankContext>();

export const getEngine = (): SmartEngine | null => engine;

/** Style for `path` (priority: .editorconfig > current file > project > global). `null` while Smart Completion is off. Pass the file text for best results. */
export function resolveStyleFor(path: string, text?: string, editorconfig?: StyleValues): ResolvedStyle | null {
  return engine ? engine.resolve(path, text, editorconfig) : null;
}
/** Layers that insert text call this after inserting, so (a) their output is learned with a small weight and (b) format-on-type leaves it alone once. */
export function noteInsertion(model: { id: string; getVersionId(): number; getLineContent(l: number): string }, text: string, startLine: number, endLine: number): void {
  engine?.noteSuggestedText(text);
  protectInsertedLines(model, startLine, endLine);
}

const toEvent = (doc: Doc): DocEvent => ({
  path: doc.path,
  languageId: doc.model.getLanguageId(),
  getText: () => doc.model.getValue(),
  editorconfig: doc.props ? fromEditorConfig(doc.props.raw, doc.props) : undefined,
});

function realSources(): EngineSources {
  return {
    currentRoot: () => useWorkspace.getState().root,
    onWorkspace(cb) {
      return useWorkspace.subscribe((s, prev) => { if (s.root !== prev.root) cb(s.root); });
    },
    onDocOpened(cb) {
      const off = docEvents.opened.event((d) => cb(toEvent(d)));
      // documents that were already open when the feature was switched on, spread out so startup is not blocked
      const t = setTimeout(() => { for (const d of listDocs()) cb(toEvent(d)); }, 3000);
      return () => { clearTimeout(t); off(); };
    },
    onDocSaved(cb) {
      const edited = new Set<string>();
      const off = docEvents.dirtyChanged.event((d) => {
        const dirty = getDocState(d.path)?.dirty;
        if (dirty) edited.add(d.key);
        else if (dirty === false && edited.delete(d.key)) cb(toEvent(d));
      });
      return () => { edited.clear(); off(); };
    },
  };
}

function installRanking(on: boolean): void {
  for (const s of rankSubs.splice(0)) s.dispose();
  monacoSub?.dispose();
  monacoSub = null;
  setRankImpl(null);
  if (!on || !engine) return;
  const eng = engine;
  setRankImpl((model, pos, suggestions) => {
    const ctx = eng.rank(model, pos, suggestions);
    if (ctx) for (const s of suggestions) ctxByItem.set(s, ctx);
  });
  monacoSub = onMonacoLoaded((monaco: typeof M) => {
    const attach = (ed: M.editor.ICodeEditor): void => {
      const sc = ed.getContribution('editor.contrib.suggestController') as unknown as { onDidSelect?: (cb: (e: { item?: { completion?: object } }) => void) => { dispose(): void } } | null;
      if (typeof sc?.onDidSelect !== 'function') return;
      rankSubs.push(sc.onDidSelect((e) => {
        const completion = e.item?.completion;
        const ctx = completion ? ctxByItem.get(completion) : undefined;
        if (ctx && completion) eng.accepted(ctx, completion as never);
      }));
    };
    monaco.editor.getEditors().forEach(attach);
    rankSubs.push(monaco.editor.onDidCreateEditor(attach));
  });
}

/** Ghost text (orchestrator + sources + project index) lives in its own lazily imported chunk and exists only while `smart.ghostText` is on. */
function teardownGhost(): void {
  ghostGen++;
  ghostLoad?.dispose();
  ghostLoad = null;
  setCandidateSink(null);
  const g = ghost;
  ghost = null;
  if (g) stopGhost(g);
}
function stopGhost(g: GhostRuntime): void {
  const p: Promise<void> = g.stop().catch(() => undefined).finally(() => { ghostStops.delete(p); });
  ghostStops.add(p);
}
function applyGhost(s: SmartSettings): void {
  if (!s.ghostText || !engine || !ghostEnv) { teardownGhost(); return; }
  if (ghost || ghostLoad) { ghost?.configure(); return; }
  const gen = ++ghostGen;
  const env = ghostEnv;
  const eng = engine;
  ghostLoad = onMonacoLoaded((monaco: typeof M) => {
    void (async () => {
      const rt = await import('./ghost/runtime');
      await settleGhostStops(); // an older runtime may still be writing `behavior.json`
      if (gen !== ghostGen || engine !== eng) return;
      const g = await rt.GhostRuntime.start({
        monaco, engine: eng, storage: eng.storage, sources: env.sources, settings: getSmartSettings,
        powerSave: () => useSettings.getState().values['system.powerSave'] === true,
        fs: env.fs,
        noteInsertion: (model, text, a, b) => noteInsertion({ id: model.id, getVersionId: () => model.getVersionId(), getLineContent: (l) => model.getLineContent(l) }, text, a, b),
        // a superseded runtime (switched off / on while it was starting) must neither install nor wipe the sink of the current one
        onCandidates: (sink) => { if (gen === ghostGen) setCandidateSink(sink); },
        extraSources: aiExtraSources,
      });
      if (gen !== ghostGen) { stopGhost(g); return; }
      ghost = g;
    })().catch((e) => { eng.lastError = `Ghost text could not start: ${e instanceof Error ? e.message : String(e)}`; });
  });
}
/** Statistics of what the user does with ghost text can be cleared independently of the style profile. */
export async function resetGhostBehavior(): Promise<void> { await ghost?.resetBehavior(); }
export const getGhost = (): GhostRuntime | null => ghost;

function applySettings(s: SmartSettings): void {
  if (!engine) return;
  engine.configure();
  installRanking(s.ranking);
  applyGhost(s);
}

async function doEnable(): Promise<void> {
  if (engine || starting) return starting ?? undefined;
  starting = (async () => {
    // Off → on in quick succession: the old engine must have written its data before the new one reads it.
    if (stopping) await stopping.catch(() => undefined);
    if (engine) return;
    useSmartStatus.setState({ state: 'starting', message: null });
    try {
      const p = await platformReady;
      const info = await p.system.info();
      const dir = join(info.appDataDir, 'smartcomplete');
      const sources = realSources();
      ghostEnv = { fs: p.fs, sources };
      const eng = new SmartEngine({
        storage: new SmartStorage(p.fs, dir),
        sources,
        settings: getSmartSettings,
        powerSave: () => useSettings.getState().values['system.powerSave'] === true,
      });
      engine = eng;
      await eng.start();
      if (engine !== eng) return; // disabled while starting
      applySettings(getSmartSettings());
      settingsOff = onSmartChanged(applySettings);
      useSmartStatus.setState({ state: 'on', portable: info.portable, engineAllowed: info.portable === true, dataDir: dir, message: info.portable ? null : 'The application folder is not writable, so learned data lives in the fallback data folder (%APPDATA%). Engine downloads stay disabled in this mode.' });
    } catch (e) {
      // Half-started: nothing may stay subscribed or scheduled.
      const failed = engine;
      engine = null;
      settingsOff?.();
      settingsOff = null;
      installRanking(false);
      teardownGhost();
      ghostEnv = null;
      await failed?.stop().catch(() => undefined);
      useSmartStatus.setState({ state: 'error', message: `Smart Completion could not start: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      starting = null;
    }
  })();
  return starting;
}

/** Removes every listener, hook and timer and frees learned data from memory (files on disk are kept). */
function doDisable(): Promise<void> {
  if (stopping) return stopping;
  const p = teardown().finally(() => { if (stopping === p) stopping = null; });
  stopping = p;
  return p;
}

async function teardown(): Promise<void> {
  if (starting) await starting.catch(() => undefined);
  settingsOff?.();
  settingsOff = null;
  installRanking(false);
  teardownGhost();
  ghostEnv = null;
  clearProtectedLines();
  const eng = engine;
  engine = null;
  await settleGhostStops();
  if (eng) await eng.stop();
  useSmartStatus.setState({ state: 'off', engineAllowed: false, message: null });
}

/**
 * Public entry points. Calls are executed strictly in the order they were made, each after the previous one has finished:
 * on → off → on (a quick toggle while the first start is still reading its files) must end ON, and off → on → off must end OFF.
 * Without this, the second `on` joined the start that the `off` was about to tear down and the last call was lost.
 */
let opChain: Promise<unknown> = Promise.resolve();
const serial = (fn: () => Promise<void>): Promise<void> => {
  const p = opChain.then(fn, fn);
  opChain = p.catch(() => undefined);
  return p;
};
export const enableSmart = (): Promise<void> => serial(doEnable);
export const disableSmart = (): Promise<void> => serial(doDisable);
