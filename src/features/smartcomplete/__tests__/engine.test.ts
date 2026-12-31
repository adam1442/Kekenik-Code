import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SmartEngine, type DocEvent, type EngineSources } from '../engine';
import { SmartStorage, SCHEMA_VERSION, fnv1a } from '../storage';
import { SMART_DEFS, resolveSmart, type SmartSettings } from '../settings';
import { addObservations, convertName, decide, emptyProfile, sanitizeProfile, FILE_THRESHOLD, GLOBAL_THRESHOLD } from '../style/model';
import { analyzeCs } from '../style/analyze';
import { applyStyle } from '../style/apply';
import { fromEditorConfig, profileFromText, resolveStyle } from '../style/resolve';
import { emptyAccept, rankItems, recordAccept, contextFromPrefix, sanitizeAccept, type RankItem } from '../ranking';
import { filterProtectedEdits, protectInsertedLines, clearProtectedLines, smartRankHook, setRankImpl } from '../hook';
import { memFs } from './memfs';

const DIR = 'C:/app/data/smartcomplete';
const ON: SmartSettings = resolveSmart({});

function harness(over: Partial<SmartSettings> = {}, fs = memFs()) {
  const subs = { opened: new Set<(e: DocEvent) => void>(), saved: new Set<(e: DocEvent) => void>(), ws: new Set<(r: string | undefined) => void>() };
  const sources: EngineSources = {
    currentRoot: () => 'C:/work/proj',
    onDocOpened(cb) { subs.opened.add(cb); return () => subs.opened.delete(cb); },
    onDocSaved(cb) { subs.saved.add(cb); return () => subs.saved.delete(cb); },
    onWorkspace(cb) { subs.ws.add(cb); return () => subs.ws.delete(cb); },
  };
  const settings = { ...ON, ...over };
  const engine = new SmartEngine({ storage: new SmartStorage(fs, DIR), sources, settings: () => settings });
  const doc = (path: string, text: string): DocEvent => ({ path, languageId: 'csharp', getText: () => text });
  return { fs, subs, engine, doc, settings };
}

const FILE_NL = `class A\n{\n    void M(int a)\n    {\n${'        if (a > 10 )\n            return;\n'.repeat(6)}    }\n}\n`;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); clearProtectedLines(); setRankImpl(null); });

describe('storage: versioned, atomic, recoverable', () => {
  it('round-trips with schema + checksum and writes atomically', async () => {
    const fs = memFs();
    const st = new SmartStorage(fs, DIR);
    const p = emptyProfile();
    addObservations(p, { 'brace.decl': { nl: 5 } });
    await st.save('profile.global.json', 'style-global', p);
    expect(fs.writes.at(-1)?.atomic).toBe(true);
    const env = JSON.parse(new TextDecoder().decode(fs.files.get(`${DIR}/profile.global.json`)!));
    expect(env.schema).toBe(SCHEMA_VERSION);
    const r = await st.load('profile.global.json', 'style-global', sanitizeProfile);
    expect(r.state).toBe('ok');
    expect(r.data?.counts['brace.decl']?.nl).toBe(5);
  });
  it('recovers from a corrupt main file using the backup and quarantines the broken file', async () => {
    const fs = memFs();
    const st = new SmartStorage(fs, DIR, () => 111);
    const p = emptyProfile();
    addObservations(p, { indent: { s4: 7 } });
    await st.save('a.json', 'style-global', p);
    addObservations(p, { indent: { s4: 7 } });
    await st.save('a.json', 'style-global', p); // now a.json.bak holds the first version
    fs.files.set(`${DIR}/a.json`, new TextEncoder().encode('{"schema":1, broken'));
    const r = await st.load('a.json', 'style-global', sanitizeProfile);
    expect(r.state).toBe('recovered-from-backup');
    expect(r.data?.counts.indent?.s4).toBeCloseTo(7);
    expect([...fs.files.keys()].some((k) => k.includes('.corrupt-111'))).toBe(true);
  });
  it('detects checksum mismatch and truncated JSON, then starts empty without throwing', async () => {
    const fs = memFs();
    const st = new SmartStorage(fs, DIR);
    const p = emptyProfile();
    addObservations(p, { indent: { s4: 7 } });
    await st.save('a.json', 'style-global', p);
    const env = JSON.parse(new TextDecoder().decode(fs.files.get(`${DIR}/a.json`)!));
    env.data.counts.indent.s4 = 999; // tampered
    fs.files.set(`${DIR}/a.json`, new TextEncoder().encode(JSON.stringify(env)));
    expect((await st.load('a.json', 'style-global', sanitizeProfile)).state).toBe('reset-corrupt');
    fs.files.set(`${DIR}/b.json`, new TextEncoder().encode('{"schema":1,"kind":"style-global","sum":"x","data":{'));
    expect((await st.load('b.json', 'style-global', sanitizeProfile)).data).toBeNull();
    fs.files.set(`${DIR}/c.json`, new Uint8Array([0, 255, 3, 4]));
    expect((await st.load('c.json', 'style-global', sanitizeProfile)).state).toBe('reset-corrupt');
    expect((await st.load('missing.json', 'style-global', sanitizeProfile)).state).toBe('missing');
  });
  it('never overwrites a good backup with a corrupt main file and leaves newer-schema files alone', async () => {
    const fs = memFs();
    const st = new SmartStorage(fs, DIR);
    await st.save('a.json', 'k', { v: 1 });
    await st.save('a.json', 'k', { v: 2 });
    fs.files.set(`${DIR}/a.json`, new TextEncoder().encode('garbage'));
    await st.save('a.json', 'k', { v: 3 });
    const bak = JSON.parse(new TextDecoder().decode(fs.files.get(`${DIR}/a.json.bak`)!));
    expect(bak.data.v).toBe(1);
    const newer = JSON.stringify({ schema: SCHEMA_VERSION + 1, kind: 'k', savedAt: 1, sum: fnv1a('{"x":1}'), data: { x: 1 } });
    fs.files.set(`${DIR}/n.json`, new TextEncoder().encode(newer));
    expect((await st.load('n.json', 'k', (x) => x)).state).toBe('newer-schema');
    expect(fs.files.has(`${DIR}/n.json`)).toBe(true);
  });
  it('stores only counters, never code text', async () => {
    const h = harness();
    await h.engine.start();
    h.engine.process({ path: 'C:/work/proj/Secret.cs', lang: 'cs', kind: 'saved', text: 'class TopSecretCustomerPasswordHandler { void LaunchMissiles() { if (a) { return; } } }' });
    await h.engine.flushSnapshot();
    const blob = [...h.fs.files.values()].map((b) => new TextDecoder().decode(b)).join('\n');
    expect(blob).not.toMatch(/Secret|Customer|Missiles|Password/);
    await h.engine.stop();
  });
});

describe('source priority and evidence', () => {
  const prof = (dim: 'single.guard' | 'brace.decl', opt: string, n: number) => { const p = emptyProfile(); p.counts[dim] = { [opt]: n }; return p; };
  it('.editorconfig > file > project > global > default', () => {
    const file = prof('single.guard', 'sameLine', 6);
    const project = prof('single.guard', 'nextLine', 20);
    const global = prof('single.guard', 'braced', 50);
    expect(resolveStyle({ editorconfig: { 'single.guard': 'braced' }, file, project, global }).values['single.guard']).toBe('braced');
    expect(resolveStyle({ editorconfig: { 'single.guard': 'braced' }, file, project, global }).from['single.guard']).toBe('editorconfig');
    expect(resolveStyle({ file, project, global }).from['single.guard']).toBe('file');
    expect(resolveStyle({ project, global }).from['single.guard']).toBe('project');
    expect(resolveStyle({ global }).from['single.guard']).toBe('global');
    expect(resolveStyle({}).values['single.guard']).toBeUndefined();
    expect(resolveStyle({}, { defaults: true }).from['single.guard']).toBe('default');
  });
  it('thin or contested evidence is not applied', () => {
    expect(decide({ nextLine: 2 }, FILE_THRESHOLD)).toBeNull();
    expect(decide({ nextLine: 10, braced: 9 }, GLOBAL_THRESHOLD)).toBeNull();
    expect(decide({ nextLine: 30, braced: 2 }, GLOBAL_THRESHOLD)?.value).toBe('nextLine');
    const r = resolveStyle({ file: prof('single.guard', 'sameLine', 2), global: prof('single.guard', 'braced', 40) });
    expect(r.from['single.guard']).toBe('global');
    expect(applyStyle('void M() { if (a) { return; } }', { 'single.guard': undefined as never })).toBe('void M() { if (a) { return; } }');
  });
  it('current file style beats project / global when it is clear', () => {
    const fileProf = profileFromText(FILE_NL);
    const r = resolveStyle({ file: fileProf, global: prof('single.guard', 'braced', 100) });
    expect(r.values['single.guard']).toBe('nextLine');
    expect(r.values['paren.control']).toBe('trailing');
  });
  it('maps .editorconfig rules, including naming rules', () => {
    const v = fromEditorConfig({
      csharp_new_line_before_open_brace: 'none', csharp_new_line_before_else: 'false', csharp_prefer_braces: 'false:suggestion', indent_style: 'space', indent_size: '2',
      'dotnet_naming_rule.priv.symbols': 'privfields', 'dotnet_naming_rule.priv.style': 'underscore',
      'dotnet_naming_symbols.privfields.applicable_kinds': 'field', 'dotnet_naming_symbols.privfields.applicable_accessibilities': 'private',
      'dotnet_naming_style.underscore.required_prefix': 'm_', 'dotnet_naming_style.underscore.capitalization': 'camel_case',
    });
    expect(v['brace.decl']).toBe('same');
    expect(v['else.line']).toBe('same');
    expect(v.indent).toBe('s2');
    expect(v['name.field']).toBe('m_camel');
    const r = resolveStyle({ editorconfig: v, file: profileFromText(FILE_NL) });
    expect(r.values['single.guard']).toBe('nextLine'); // "no braces" from editorconfig, placement from the file
  });
});

describe('field naming', () => {
  it('detects and reproduces _x, m_x and x', () => {
    for (const [src, want] of [['_a', '_camel'], ['m_a', 'm_camel'], ['a', 'camel']] as const) {
      const code = `class A\n{\n    private int ${src};\n    private string ${src}2;\n    private bool ${src}3;\n}\n`.replace(/m_a2/g, 'm_b').replace(/m_a3/g, 'm_c');
      const o = analyzeCs(code.repeat(1));
      const top = Object.entries(o['name.field'] ?? {}).sort((x, y) => y[1] - x[1])[0]?.[0];
      expect(top).toBe(want);
    }
    expect(convertName('_userName', 'm_camel')).toBe('m_userName');
    expect(convertName('m_userName', 'camel')).toBe('userName');
    expect(convertName('MaxItems', 'UPPER')).toBe('MAX_ITEMS');
    expect(convertName('MAX_ITEMS', 'Pascal')).toBe('MaxItems');
  });
});

describe('self-reinforcement and decay', () => {
  it('lines the app suggested count much less than lines the user wrote', async () => {
    const h = harness();
    await h.engine.start();
    h.engine.noteSuggestedText('if (a > 10 ) return;');
    const sug = `class A\n{\n    void M(int a)\n    {\n${'        if (a > 10 ) return;\n'.repeat(5)}    }\n}\n`;
    const own = `class A\n{\n    void M(int a)\n    {\n${'        if (a > 10)\n        {\n            return;\n        }\n'.repeat(5)}    }\n}\n`;
    h.engine.process({ path: 'C:/work/proj/A.cs', lang: 'cs', kind: 'saved', text: sug });
    h.engine.process({ path: 'C:/work/proj/B.cs', lang: 'cs', kind: 'saved', text: own });
    const g = h.engine.snapshot().project!.counts['single.guard']!;
    expect(g.sameLine).toBeLessThan(g.braced / 3);
    await h.engine.stop();
  });
  it('a changed habit gradually takes over (decay)', () => {
    const p = emptyProfile();
    for (let i = 0; i < 10; i++) addObservations(p, { 'single.guard': { braced: 5 } });
    expect(decide(p.counts['single.guard'], GLOBAL_THRESHOLD)?.value).toBe('braced');
    for (let i = 0; i < 40; i++) addObservations(p, { 'single.guard': { sameLine: 5 } });
    expect(decide(p.counts['single.guard'], GLOBAL_THRESHOLD)?.value).toBe('sameLine');
  });
  it('opened-but-unedited files weigh less than saved edits; bin/obj and generated files are ignored', async () => {
    const h = harness();
    await h.engine.start();
    for (const cb of h.subs.opened) cb(h.doc('C:/work/proj/obj/Debug/X.cs', FILE_NL));
    for (const cb of h.subs.opened) cb(h.doc('C:/work/proj/Foo.g.cs', FILE_NL));
    for (const cb of h.subs.opened) cb({ path: 'C:/work/proj/Gen.cs', languageId: 'csharp', getText: () => `// <auto-generated/>\n${FILE_NL}` });
    expect(h.engine.resources().queued).toBe(0);
    for (const cb of h.subs.opened) cb(h.doc('C:/work/proj/A.cs', FILE_NL));
    await vi.advanceTimersByTimeAsync(200);
    const opened = h.engine.snapshot().project!.counts['single.guard']!.nextLine;
    for (const cb of h.subs.saved) cb(h.doc('C:/work/proj/B.cs', FILE_NL.replace('M(', 'N(')));
    await vi.advanceTimersByTimeAsync(200);
    const both = h.engine.snapshot().project!.counts['single.guard']!.nextLine;
    expect(both - opened).toBeGreaterThan(opened * 2.5);
    await h.engine.stop();
  });
  it('does not re-learn an unchanged file', async () => {
    const h = harness();
    await h.engine.start();
    const job = { path: 'C:/work/proj/A.cs', lang: 'cs' as const, kind: 'saved' as const, text: FILE_NL };
    h.engine.process(job);
    const a = JSON.stringify(h.engine.snapshot().project);
    h.engine.process(job);
    expect(JSON.stringify(h.engine.snapshot().project)).toBe(a);
    await h.engine.stop();
  });
});

describe('switched off = nothing running', () => {
  it('stop() removes every listener and timer and frees memory; start() again works', async () => {
    const h = harness();
    await h.engine.start();
    expect(h.subs.opened.size + h.subs.saved.size + h.subs.ws.size).toBe(3);
    for (const cb of h.subs.saved) cb(h.doc('C:/work/proj/A.cs', FILE_NL));
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await h.engine.stop();
    expect(h.subs.opened.size + h.subs.saved.size + h.subs.ws.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.engine.resources()).toEqual({ listeners: 0, timers: 0, queued: 0, loaded: false });
    expect(h.engine.snapshot().global).toBeNull();
    await h.engine.start();
    expect(h.engine.isRunning).toBe(true);
    await h.engine.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
  it('stop() during start() leaves nothing behind', async () => {
    const h = harness();
    const s = h.engine.start();
    const t = h.engine.stop();
    await Promise.all([s, t]);
    expect(h.subs.opened.size + h.subs.saved.size + h.subs.ws.size).toBe(0);
    expect(h.engine.resources().loaded).toBe(false);
  });
  it('turning style learning off removes the document listeners only', async () => {
    const h = harness();
    await h.engine.start();
    h.settings.styleLearning = false;
    h.engine.configure();
    expect(h.subs.opened.size + h.subs.saved.size).toBe(0);
    expect(h.subs.ws.size).toBe(1);
    h.settings.styleLearning = true;
    h.engine.configure();
    expect(h.subs.opened.size + h.subs.saved.size).toBe(2);
    await h.engine.stop();
  });
  it('persists on stop and restores on the next start; reset deletes files', async () => {
    const fs = memFs();
    const h = harness({}, fs);
    await h.engine.start();
    h.engine.process({ path: 'C:/work/proj/A.cs', lang: 'cs', kind: 'saved', text: FILE_NL });
    await h.engine.stop();
    expect([...fs.files.keys()].some((k) => k.endsWith('profile.global.json'))).toBe(true);
    const h2 = harness({}, fs);
    await h2.engine.start();
    expect(h2.engine.snapshot().project?.counts['single.guard']?.nextLine).toBeGreaterThan(0);
    await h2.engine.reset('all');
    expect([...fs.files.keys()].filter((k) => k.endsWith('.json'))).toHaveLength(0);
    await h2.engine.stop();
  });
  it('a corrupt data file never prevents start', async () => {
    const fs = memFs();
    fs.files.set(`${DIR}/profile.global.json`, new TextEncoder().encode('\u0000\u0000not json'));
    fs.files.set(`${DIR}/accept.json`, new TextEncoder().encode('{"schema":1,"kind":"accept","sum":"00000000","data":{}}'));
    const h = harness({}, fs);
    await h.engine.start();
    expect(h.engine.isRunning).toBe(true);
    expect(h.engine.snapshot().lastError).toMatch(/corrupt/);
    await h.engine.stop();
  });
  it('the master switch default is on and every dependent row hides when it is off', () => {
    expect(SMART_DEFS.find((d) => d.key === 'smart.enabled')?.default).toBe(true);
    for (const d of SMART_DEFS.filter((x) => x.key !== 'smart.enabled')) expect(d.visibleWhen?.((k) => (k === 'smart.enabled' ? false : true))).toBe(false);
  });
});

describe('ranking', () => {
  const mkItems = (n: number): RankItem[] => Array.from({ length: n }, (_, i) => ({ label: `Item${i}`, kind: 1, sortText: `Item${String(i).padStart(4, '0')}` }));
  it('boosts habitual items per context without removing or adding any', () => {
    const stats = emptyAccept();
    const memberCtx = contextFromPrefix('foo.');
    const stmtCtx = contextFromPrefix('    ');
    expect(memberCtx.position).toBe('member');
    expect(stmtCtx.position).toBe('statement');
    for (let i = 0; i < 6; i++) recordAccept(stats, memberCtx, { label: 'Item500', kind: 1 }, 1000);
    for (let i = 0; i < 4; i++) recordAccept(stats, stmtCtx, { label: 'Item7', kind: 1 }, 1000);
    const items = mkItems(1000);
    const labels = items.map((i) => i.label);
    rankItems(items, memberCtx, stats, { now: 1000 });
    expect(items.map((i) => i.label)).toEqual(labels);
    const sorted = [...items].sort((a, b) => (a.sortText ?? '').localeCompare(b.sortText ?? ''));
    expect(sorted[0].label).toBe('Item500');
    expect(sorted[1].label).toBe('Item7'); // global frequency still helps a little
    expect(items.find((i) => i.label === 'Item500')?.preselect).toBe(true);
    expect(items.filter((i) => i.preselect)).toHaveLength(1);
    expect(items.find((i) => i.label === 'Item3')?.sortText).toBe('Item0003');
  });
  it('does not override a server preselect with a weak signal and is recency-aware', () => {
    const stats = emptyAccept();
    const c = contextFromPrefix('x = ');
    recordAccept(stats, c, { label: 'Old', kind: 1 }, 0);
    const items: RankItem[] = [{ label: 'Old', kind: 1 }, { label: 'Server', kind: 1, preselect: true }];
    rankItems(items, c, stats, { now: 365 * 24 * 3600 * 1000 });
    expect(items[0].sortText).toBeUndefined(); // decayed below the threshold
    expect(items[1].preselect).toBe(true);
  });
  it('stays well under 10 ms for 1000 items', () => {
    vi.useRealTimers();
    const stats = emptyAccept();
    const c = contextFromPrefix('this.');
    for (let i = 0; i < 300; i++) recordAccept(stats, c, { label: `Item${i * 3}`, kind: 1 }, Date.now());
    let best = Infinity;
    for (let r = 0; r < 7; r++) {
      const items = mkItems(1000);
      const t0 = performance.now();
      rankItems(items, c, stats);
      best = Math.min(best, performance.now() - t0);
    }
    expect(best).toBeLessThan(10);
  });
  it('sanitizes damaged acceptance data and the hook swallows errors', () => {
    expect(sanitizeAccept({ items: { zz: { n: 1, t: 1 }, '0000000a': { n: -3, t: 1 } }, ctx: {} })?.items).toEqual({});
    expect(sanitizeAccept('x')).toBeNull();
    setRankImpl(() => { throw new Error('boom'); });
    const s = [{ label: 'a' }];
    expect(smartRankHook({ id: 'm', getVersionId: () => 1, getLineContent: () => '' }, { lineNumber: 1, column: 1 }, s)).toBe(s);
  });
});

describe('style guard (format-on-type must not rewrite an accepted suggestion)', () => {
  it('drops on-type edits that touch protected lines, for a few edits only', () => {
    let version = 5;
    const model = { id: 'm1', getVersionId: () => version, getLineContent: () => '' };
    const edits = [{ range: { startLineNumber: 3, endLineNumber: 3 } }, { range: { startLineNumber: 20, endLineNumber: 20 } }];
    expect(filterProtectedEdits(model, edits)).toHaveLength(2);
    protectInsertedLines(model, 2, 5);
    expect(filterProtectedEdits(model, edits)).toEqual([edits[1]]);
    version += 7;
    expect(filterProtectedEdits(model, edits)).toHaveLength(2);
  });
});
