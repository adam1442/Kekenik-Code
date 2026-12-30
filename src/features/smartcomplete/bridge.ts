import type * as M from 'monaco-editor';
import { platformReady } from '@/app/services';
import { docEvents, getDocState, listDocs, type Doc } from '@/features/editor/service/documents';
import { onMonacoLoaded } from '@/features/editor/monaco/loader';
import { join } from '@/platform/path';
import { useSettings } from '@/state/settings.store';
import { useWorkspace } from '@/state/workspace.store';
import { SmartEngine, type DocEvent, type EngineSources } from './engine';
import { setRankImpl, clearProtectedLines, protectInsertedLines } from './hook';
import type { RankContext } from './ranking';
import { getSmartSettings, onSmartChanged, type SmartSettings } from './settings';
import { useSmartStatus } from './statusStore';
import { SmartStorage } from './storage';
import type { StyleValues } from './style/model';
import { fromEditorConfig, type ResolvedStyle } from './style/resolve';

/**
 * Wires the engine into the real application. Loaded lazily (dynamic import from `register.ts`) and only while
 * `smart.enabled` is on; `disableSmart()` removes every listener / timer / hook and frees the learned data from memory.
 */

let engine: SmartEngine | null = null;
let starting: Promise<void> | null = null;
let rankSubs: { dispose(): void }[] = [];
let monacoSub: { dispose(): void } | null = null;
let settingsOff: (() => void) | null = null;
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

function applySettings(s: SmartSettings): void {
  if (!engine) return;
  engine.configure();
  installRanking(s.ranking);
}

export async function enableSmart(): Promise<void> {
  if (engine || starting) return starting ?? undefined;
  starting = (async () => {
    useSmartStatus.setState({ state: 'starting', message: null });
    try {
      const p = await platformReady;
      const info = await p.system.info();
      const dir = join(info.appDataDir, 'smartcomplete');
      const eng = new SmartEngine({
        storage: new SmartStorage(p.fs, dir),
        sources: realSources(),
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
      engine = null;
      useSmartStatus.setState({ state: 'error', message: `Smart Completion could not start: ${e instanceof Error ? e.message : String(e)}` });
    } finally {
      starting = null;
    }
  })();
  return starting;
}

/** Removes every listener, hook and timer and frees learned data from memory (files on disk are kept). */
export async function disableSmart(): Promise<void> {
  if (starting) await starting.catch(() => undefined);
  settingsOff?.();
  settingsOff = null;
  installRanking(false);
  clearProtectedLines();
  const eng = engine;
  engine = null;
  if (eng) await eng.stop();
  useSmartStatus.setState({ state: 'off', engineAllowed: false, message: null });
}
