import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SmartEngine, type DocEvent, type EngineSources } from '../engine';
import { resolveSmart } from '../settings';
import { SCHEMA_VERSION, SmartStorage } from '../storage';
import { memFs } from './memfs';

const DIR = 'D:/برنامه من/Kekenik Code/data/smartcomplete'; // spaces and Persian letters in the application folder
const FILE = `class A\n{\n    void M(int a)\n    {\n${'        if (a > 10 )\n            return;\n'.repeat(6)}    }\n}\n`;

function make(fs = memFs()) {
  const subs = { opened: new Set<(e: DocEvent) => void>(), saved: new Set<(e: DocEvent) => void>(), ws: new Set<(r: string | undefined) => void>() };
  const sources: EngineSources = {
    currentRoot: () => 'D:/پروژه‌ها/My App',
    onDocOpened(cb) { subs.opened.add(cb); return () => subs.opened.delete(cb); },
    onDocSaved(cb) { subs.saved.add(cb); return () => subs.saved.delete(cb); },
    onWorkspace(cb) { subs.ws.add(cb); return () => subs.ws.delete(cb); },
  };
  const engine = new SmartEngine({ storage: new SmartStorage(fs, DIR), sources, settings: () => resolveSmart({}) });
  const doc = (path: string, text = FILE): DocEvent => ({ path, languageId: 'csharp', getText: () => text });
  return { fs, subs, engine, doc };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('robustness: storage failures', () => {
  it('a full disk loses nothing: the failed file stays dirty and the other files are still written', async () => {
    const h = make();
    await h.engine.start();
    h.engine.process({ path: 'D:/پروژه‌ها/My App/A.cs', lang: 'cs', text: FILE, kind: 'saved' });
    h.engine.accepted({ prevToken: '.', position: 'member' }, { label: 'ToString', kind: 2 });
    const realWrite = h.fs.writeBytes;
    let full = true;
    h.fs.writeBytes = async (p, d, o) => { if (full && p.includes('profile.global')) throw new Error('ENOSPC: no space left on device'); return realWrite(p, d, o); };
    await expect(h.engine.flushSnapshot()).rejects.toThrow('ENOSPC');
    expect([...h.fs.files.keys()].some((k) => k.endsWith('accept.json'))).toBe(true); // accept.json made it although global failed
    full = false;
    await h.engine.flushSnapshot(); // the next flush writes the global profile that failed before
    expect([...h.fs.files.keys()].some((k) => k.endsWith('profile.global.json'))).toBe(true);
    await h.engine.stop();
  });

  it('never overwrites a file written by a newer version, and does not throw', async () => {
    const fs = memFs();
    const newer = new TextEncoder().encode(JSON.stringify({ schema: SCHEMA_VERSION + 1, kind: 'style-global', savedAt: 1, sum: 'x', data: { future: true } }));
    fs.files.set(`${DIR}/profile.global.json`, newer);
    const h = make(fs);
    await h.engine.start();
    h.engine.process({ path: 'D:/x/B.cs', lang: 'cs', text: FILE, kind: 'saved' });
    await h.engine.flushSnapshot();
    await h.engine.stop();
    expect(fs.files.get(`${DIR}/profile.global.json`)).toEqual(newer);
    expect(h.engine.lastError).toMatch(/newer version/);
  });

  it('an unreadable file (locked by another program) is not replaced by an empty profile', async () => {
    const fs = memFs();
    await new SmartStorage(fs, DIR).save('profile.global.json', 'style-global', { v: 1, counts: {}, files: 3 });
    const before = fs.files.get(`${DIR}/profile.global.json`)!;
    const realRead = fs.readBytes;
    fs.readBytes = async (p) => { if (p.endsWith('profile.global.json')) throw new Error('EBUSY'); return realRead(p); };
    const h = make(fs);
    await h.engine.start();
    h.engine.process({ path: 'D:/x/B.cs', lang: 'cs', text: FILE, kind: 'saved' });
    await h.engine.stop();
    expect(fs.files.get(`${DIR}/profile.global.json`)).toEqual(before);
  });
});

describe('robustness: on / off cycles', () => {
  it('50 quick start/stop cycles leave no listener, timer or data behind', async () => {
    const h = make();
    for (let i = 0; i < 50; i++) {
      const p = h.engine.start();
      if (i % 3 === 0) { void h.engine.stop(); await p; } else { await p; h.engine.process({ path: `D:/x/${i}.cs`, lang: 'cs', text: FILE, kind: 'saved' }); await h.engine.stop(); }
    }
    await vi.runAllTimersAsync();
    expect(h.engine.resources()).toEqual({ listeners: 0, timers: 0, queued: 0, loaded: false });
    expect(h.subs.opened.size + h.subs.saved.size + h.subs.ws.size).toBe(0);
  });

  it('closing the project while files are queued does not write into the next project', async () => {
    const h = make();
    await h.engine.start();
    for (let i = 0; i < 20; i++) for (const cb of h.subs.opened) cb(h.doc(`D:/پروژه‌ها/My App/F${i}.cs`, FILE + `// ${i}`));
    for (const cb of h.subs.ws) cb(undefined); // project closed
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.engine.resources().queued).toBe(0);
    await h.engine.stop();
    expect(h.engine.resources()).toEqual({ listeners: 0, timers: 0, queued: 0, loaded: false });
  });
});

describe('robustness: ghost text orchestrator', () => {
  const ctxOf = async () => {
    const { buildContext } = await import('../ghost/context');
    const text = 'public class A\n{\n    void M(int a)\n    {\n        if (a == null)\n        |\n    }\n}\n';
    return buildContext({ path: 'A.cs', text: text.replace('|', ''), offset: text.indexOf('|') });
  };
  const src = (tag: () => string, calls: { n: number }) => ({
    id: 'tagged', isEnabled: () => true, cacheTag: tag,
    async *provide(ctx: { partial: string }) { calls.n++; yield { text: `return ${tag()};`, sourceId: 'tagged', pattern: 'x', confidence: 0.9 }; void ctx; },
  });

  it('settle() is only the debounce: cancelling it never reaches the (expensive) context builder', async () => {
    const { GhostOrchestrator } = await import('../ghost/orchestrator');
    const o = new GhostOrchestrator({ sources: () => [], delayMs: () => 180 });
    const ctrl = new AbortController();
    const p = o.settle('auto', ctrl.signal);
    expect(o.resources().timers).toBe(1);
    ctrl.abort();
    await expect(p).resolves.toBe(false);
    expect(o.resources().timers).toBe(0);
    const p2 = o.settle('auto', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(181);
    await expect(p2).resolves.toBe(true);
    o.dispose();
    await expect(o.settle('explicit', new AbortController().signal)).resolves.toBe(false);
  });

  it('a switched model / changed setting never serves the cached answer of the old one', async () => {
    const { GhostOrchestrator } = await import('../ghost/orchestrator');
    let tag = 'model-a';
    const calls = { n: 0 };
    const o = new GhostOrchestrator({ sources: () => [src(() => tag, calls)], delayMs: () => 0, minScore: 0 });
    const ctx = await ctxOf();
    const run = () => o.suggest(ctx, new AbortController().signal, { settled: true });
    const a = await run();
    await run();
    expect(calls.n).toBe(1); // second call came from the cache
    tag = 'model-b';
    const b = await run();
    expect(calls.n).toBe(2);
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
    o.dispose();
  });

  it('an answer that finished after the model was switched is shown but not cached', async () => {
    const { GhostOrchestrator } = await import('../ghost/orchestrator');
    let tag = 'model-a';
    const calls = { n: 0 };
    const switching = { id: 'tagged', isEnabled: () => true, cacheTag: () => tag, async *provide() { calls.n++; tag = 'model-b'; yield { text: 'return 1;', sourceId: 'tagged', pattern: 'x', confidence: 0.9 }; } };
    const o = new GhostOrchestrator({ sources: () => [switching], delayMs: () => 0, minScore: 0 });
    const ctx = await ctxOf();
    await o.suggest(ctx, new AbortController().signal, { settled: true });
    expect(o.resources().cached).toBe(0);
    o.dispose();
  });
});
