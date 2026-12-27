import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizeKey } from '@/platform/path';
import { parseXaml } from '../parser/parse';
import { SessionManager, type ManagerEnv, type Range1 } from './manager';
import type { ElementInfo, RenderResult, SourceSpan } from './protocol';
import { trackIndex } from './rangeTracking';
import type { ViewParams } from './requestBuilder';
import { carryUids } from './selection';
import { createSessionStore, getSession, patchSession, sessionKey } from './sessions';
import { buildIndex } from './store';
import { baseSize, exportSize, stageSizes, viewGeometry } from './viewMath';
import { zoomStepView } from './zoom';

const pos = (t: string, o: number): { line: number; col: number } => ({ line: t.slice(0, o).split('\n').length, col: o - t.lastIndexOf('\n', o - 1) });

/** Source map as the host would make it: uids are positional. */
function spans(text: string): SourceSpan[] {
  return parseXaml(text, 0).elements.map((e, i) => {
    const a = pos(text, e.range.start);
    const b = pos(text, e.range.end);
    const t = pos(text, e.startTag.end);
    return { uid: `u${i}`, startLine: a.line, startCol: a.col, endLine: b.line, endCol: b.col, tagEndLine: t.line, tagEndCol: t.col };
  });
}
const index = (text: string) => buildIndex(spans(text).map((s) => ({ uid: s.uid, type: 'X', x: 0, y: 0, w: 1, h: 1 }) as unknown as ElementInfo), spans(text));
const snap = (text: string) => ({ text, index: index(text) });

/** Ranges that move like editor decorations: every change is one replacement `[at, removed, inserted]`. */
function fakeEditor(initial: string) {
  let text = initial;
  let marks: [number, number][] = [];
  return {
    get text() { return text; },
    edit(at: number, removed: number, inserted: string) {
      const end = at + removed;
      const move = (o: number, start: boolean): number => (o < at || (o === at && !start) ? o : o >= end ? o - removed + inserted.length : at);
      marks = marks.map(([a, b]) => [move(a, true), move(b, false)]);
      text = text.slice(0, at) + inserted + text.slice(end);
    },
    track: (ranges: Range1[]) => {
      const off = (line: number, col: number): number => text.split('\n').slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0) + col - 1;
      marks = ranges.map((r) => [off(r.startLine, r.startCol), off(r.endLine, r.endCol)]);
      return {
        current: (): Range1[] => marks.map(([a, b]) => {
          const s = pos(text, a);
          const e = pos(text, b);
          return { startLine: s.line, startCol: s.col, endLine: e.line, endCol: e.col };
        }),
        dispose: () => {},
      };
    },
  };
}

const xaml = (body: string) => `<Window>\n  <StackPanel>\n${body}  </StackPanel>\n</Window>`;
const A = '    <Button Content="a"/>\n';
const B = '    <Button Content="b"/>\n';
const NAMED = '    <TextBox x:Name="box"/>\n';

describe('XP-17 the selection survives a render', () => {
  const carry = (from: string, uid: string, to: string, tracked: ReturnType<typeof index> | null = null) => carryUids([uid], snap(from), snap(to), tracked)[0];

  it('follows x:Name to another position', () => {
    expect(carry(xaml(A + NAMED), 'u3', xaml(NAMED + A))).toBe('u2');
  });
  it('uses the tag path for unnamed elements and gives up when the element is gone', () => {
    expect(carry(xaml(A + B), 'u3', xaml(A.replace('"a"', '"zz"') + B))).toBe('u3');
    expect(carry(xaml(A + B), 'u3', xaml(A))).toBeNull();
  });
  it('prefers the tracked position over the tag path when a sibling is inserted before', () => {
    const from = xaml(B);
    const to = xaml(A + B);
    const ed = fakeEditor(from);
    const t = trackIndex(index(from), from, ed.text, ed.track)!;
    ed.edit(from.indexOf(B), 0, A);
    expect(ed.text).toBe(to);
    expect(carry(from, 'u2', to, t.live(ed.text))).toBe('u3');
  });
});

describe('XP-18 ranges move with edits', () => {
  it('keeps an element whose own tag was edited, and drops a deleted one', () => {
    const from = xaml(A + B);
    const ed = fakeEditor(from);
    const t = trackIndex(index(from), from, ed.text, ed.track)!;
    ed.edit(from.indexOf('"a"') + 3, 0, ' Width="10"'); // the prefix / suffix translation alone loses this element
    expect(t.live(ed.text).spans.get('u2')).toMatchObject({ startLine: 3, startCol: 5 });
    expect(t.live(ed.text).spans.get('u3')).toMatchObject({ startLine: 4, startCol: 5 });
    ed.edit(ed.text.indexOf('    <Button'), A.length + ' Width="10"'.length, '');
    expect(ed.text).toBe(xaml(B));
    const live = t.live(ed.text).spans;
    expect([live.has('u2'), live.get('u3')?.startLine]).toEqual([false, 3]);
  });
  it('drops an element deleted exactly, even when a twin follows it', () => {
    const from = '<G><A/><A/></G>';
    const ed = fakeEditor(from);
    const t = trackIndex(index(from), from, ed.text, ed.track)!;
    ed.edit(3, 4, '');
    expect([...t.live(ed.text).spans.keys()].sort()).toEqual(['u0', 'u2']);
  });
});

describe('XP-19 / XP-20 size and zoom', () => {
  const image = { pixelWidth: 1600, pixelHeight: 1200, scale: 2, layoutWidth: 800, layoutHeight: 600, cssScale: 1 };
  it('shows and exports the layout size however many pixels were rendered', () => {
    expect(baseSize(image)).toEqual({ w: 800, h: 600, cssPerDip: 1 });
    expect(exportSize(image)).toEqual({ width: 800, height: 600 });
    expect(exportSize({ ...image, scale: 1, pixelWidth: 800, pixelHeight: 600 })).toBeNull();
    expect(exportSize({ ...image, cssScale: 1.25, scale: 2.5 })).toEqual({ width: 1000, height: 750 });
  });
  it('zooms from the effective zoom in Fit mode', () => {
    const reg = createSessionStore();
    const mgr = new SessionManager(env().env, reg);
    const off = mgr.attach('/ws/Z.xaml', 'split');
    const key = sessionKey('/ws/Z.xaml');
    patchSession(key, { image: image as never, zoomMode: 'fit', zoom: 1 }, reg);
    stageSizes.set(key, { w: 448, h: 348 });
    const fit = viewGeometry({ w: 448, h: 348 }, { w: 800, h: 600 }, { zoomMode: 'fit', zoom: 1, panX: 0, panY: 0 }).z;
    expect(fit).toBeLessThan(0.6);
    zoomStepView(mgr, '/ws/Z.xaml', 1, reg);
    const z = getSession(key, reg)!.zoom;
    expect(z).toBeGreaterThan(fit);
    expect(z).toBeLessThan(1); // the stored zoom (1) would give more than 1
    off();
    stageSizes.delete(key);
  });
});

function env(o: { density?: number; powerSave?: boolean; elapsedMs?: number } = {}) {
  const views: ViewParams[] = [];
  let text = '<Window Width="800" Height="600"/>';
  let edited: (p: string) => void = () => undefined;
  let saved: (p: string) => void = () => undefined;
  let version = 1;
  const noop = () => () => {};
  const e: ManagerEnv = {
    docs: {
      getText: () => text, version: () => version, isLarge: () => false, activePath: () => '/ws/Main.xaml',
      onActive: noop, onContent: (cb) => ((edited = cb), () => {}), onSaved: (cb) => ((saved = cb), () => {}), onDisposed: noop, onStructureHover: noop, watchCaret: noop,
      reveal: async () => {}, publishMarkers: () => {},
    },
    host: {
      render: async (): Promise<RenderResult> => ({ ok: true, pngBase64: 'AA==', pixelWidth: 1, pixelHeight: 1, scale: 1, elapsedMs: o.elapsedMs ?? 5 }),
      hitTest: async () => null, closeSession: async () => true, cancel: async () => true, onRestarted: noop, setVisible: () => {}, hasCapability: () => true,
    },
    build: async (path, t, view) => (views.push(view), { req: { xamlText: t, xamlPath: path, dpi: 96 * (view.density ?? 1), loadAssemblies: false }, deps: new Set<string>(), needsBuild: false, notes: [] }),
    depKey: normalizeKey,
    mtime: async () => 1,
    density: () => o.density ?? 1,
    settings: () => ({ enabled: true, refresh: 'onTypeDebounced', debounceMs: 100, powerSave: o.powerSave ?? false, defaults: { presetW: 800, presetH: 600, dpi: 100, background: 'checker', showHover: true }, liveCapMb: 48 }),
    store: { get: async () => undefined, set: async () => {} },
    workspaceRoot: () => '/ws', now: () => 1, readBytes: async () => new Uint8Array(),
    urlApi: { create: () => 'blob:x', revoke: () => {} },
  };
  return { env: e, views, save: () => saved('/ws/Main.xaml'), type: (t: string) => { text = t; version++; edited('/ws/Main.xaml'); } };
}

describe('render density and typing on slow machines', () => {
  afterEach(() => vi.useRealTimers());
  const start = async (o: Parameters<typeof env>[0]) => {
    vi.useFakeTimers();
    const r = env(o);
    const mgr = new SessionManager(r.env, createSessionStore());
    const off = mgr.attach('/ws/Main.xaml', 'split');
    await vi.advanceTimersByTimeAsync(10);
    return { ...r, mgr, off };
  };

  it('renders at the screen scaling (at most 2x), 1x in Power Save', async () => {
    for (const [o, want] of [[{ density: 1.5 }, 1.5], [{ density: 3 }, 2], [{ density: 1.5, powerSave: true }, 1]] as const) {
      const r = await start(o);
      expect(r.views[0].density).toBe(want);
      r.off();
    }
  });

  it('uses 1x while typing and full quality after a pause', async () => {
    const r = await start({ density: 2 });
    r.type('<Window Width="800" Height="600" Title="1"/>');
    await vi.advanceTimersByTimeAsync(150);
    expect(r.views.map((v) => v.density)).toEqual([2, 1]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(r.views.map((v) => v.density)).toEqual([2, 1, 2]);
    r.type('<Window Width="800" Height="600" Title="2"/>');
    await vi.advanceTimersByTimeAsync(150);
    r.off(); // leaving the tab cancels the pending sharp render
    expect(r.mgr.resources().timers).toBeLessThanOrEqual(1); // only the preference write
    await vi.advanceTimersByTimeAsync(3000);
    expect(r.views).toHaveLength(4);
  });

  it('a save renders sharp at once and drops the pending typing render', async () => {
    const r = await start({ density: 2 });
    r.type('<Window Width="800" Height="600" Title="1"/>');
    r.save();
    await vi.advanceTimersByTimeAsync(5000);
    expect(r.views.map((v) => v.density)).toEqual([2, 2]);
    r.off();
  });

  it('waits at least as long as the last render took', async () => {
    const r = await start({ elapsedMs: 900 });
    r.type('<Window Width="800" Height="600" Title="1"/>');
    await vi.advanceTimersByTimeAsync(800);
    expect(r.views).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(r.views).toHaveLength(2);
    r.off();
  });
});
