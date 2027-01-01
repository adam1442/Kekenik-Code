import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineSources } from '../engine';
import { IndexBuilder, type BuilderDeps } from '../index/builder';
import { CrashGuard, GUARD_FILE } from '../index/crashGuard';
import { heapGuard, isTooBroadRoot, NORMAL_LIMITS, scanLimits, WEAK_LIMITS, type ScanLimits } from '../index/limits';
import { parseFile } from '../index/parseFile';
import { MAX_INLINE_CHARS, WorkerParser, type WorkerLike } from '../index/parserClient';
import { ProjectIndex } from '../index/projectIndex';
import { waitForProject } from '../index/startGate';
import { resolveSmart, type SmartSettings } from '../settings';
import { useSmartStatus } from '../statusStore';
import { SmartStorage } from '../storage';
import { memFs } from './memfs';

vi.mock('../ghost/monacoContribution', () => ({ loaded: true }));
vi.mock('@/features/editor/service/documents', () => ({ getDoc: () => undefined, listDocs: () => [] }));

const MB = 1024 * 1024;
const FLAG = `/data/${GUARD_FILE}`;
const src = (i: number): string => `public class T${i}\n{\n    public int Get${i}() { return ${i}; }\n}\n`;
const project = (n: number) => ({
  readDir: async () => Array.from({ length: n }, (_, i) => ({ name: `T${i}.cs`, path: `/w/app/T${i}.cs`, kind: 'file' as const, size: 100 })),
  readBytes: async (p: string) => new TextEncoder().encode(src(Number(/T(\d+)/.exec(p)![1]))),
});
afterEach(() => { vi.useRealTimers(); useSmartStatus.setState({ index: null, cancelIndex: null }); });

async function startRuntime(opts: { fs?: ReturnType<typeof memFs>; files?: number; ready?: Promise<void> } = {}) {
  const { GhostRuntime } = await import('../ghost/runtime');
  const fs = opts.fs ?? memFs();
  const p = project(opts.files ?? 3);
  const reads: { path: string; flagPresent: boolean }[] = [];
  const crashes = vi.fn();
  let settings: SmartSettings = resolveSmart({ 'smart.projectIndex': true });
  const off = () => () => undefined;
  const sources: EngineSources = { currentRoot: () => '/w/app', onDocOpened: off, onDocSaved: off, onWorkspace: off };
  const monaco = { editor: { getEditors: () => [] }, languages: { registerInlineCompletionsProvider: () => ({ dispose: () => undefined }) } };
  const rt = await GhostRuntime.start({
    monaco: monaco as never, engine: { resetHooks: new Set() } as never, storage: new SmartStorage(fs, '/data'), sources,
    settings: () => settings, powerSave: () => false,
    fs: { readDir: p.readDir, readBytes: (path) => { reads.push({ path, flagPresent: fs.files.has(FLAG) }); return p.readBytes(path); } },
    noteInsertion: () => undefined, onCandidates: () => undefined,
    whenReady: () => opts.ready ?? Promise.resolve(),
    onIndexCrash: () => { crashes(); settings = { ...settings, projectIndex: false }; rt.configure(); },
  });
  return { rt, fs, reads, crashes };
}

describe('project scan in the runtime', () => {
  it('writes the flag before the first read and removes it a while after the scan', async () => {
    vi.useFakeTimers();
    const e = await startRuntime();
    await vi.advanceTimersByTimeAsync(2000);
    expect(e.reads).toHaveLength(3);
    expect(e.reads.every((r) => r.flagPresent)).toBe(true);
    expect(useSmartStatus.getState().index).toMatchObject({ phase: 'done', done: 3, total: 3 });
    expect(e.fs.files.has(FLAG)).toBe(true);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(e.fs.files.has(FLAG)).toBe(false);
    await e.rt.stop();
    expect(useSmartStatus.getState().index).toBeNull();
  });
  it('a flag left by the previous run switches indexing off: nothing is read', async () => {
    vi.useFakeTimers();
    const fs = memFs();
    await new CrashGuard(new SmartStorage(fs, '/data'), { get: () => null, set: () => undefined }).begin();
    const e = await startRuntime({ fs });
    await vi.advanceTimersByTimeAsync(2000);
    expect(e.crashes).toHaveBeenCalledTimes(1);
    expect(e.reads).toHaveLength(0);
    expect(e.rt.index.mode).toBe('file');
    await e.rt.stop();
  });
  it('the crash is still reported when the first scan is replaced at once', async () => {
    vi.useFakeTimers();
    const fs = memFs();
    await new CrashGuard(new SmartStorage(fs, '/data'), { get: () => null, set: () => undefined }).begin();
    let release!: () => void;
    const e = await startRuntime({ fs, ready: new Promise<void>((r) => { release = r; }) });
    useSmartStatus.getState().cancelIndex!(); // aborted before the flag was even read
    await vi.advanceTimersByTimeAsync(100);
    release();
    expect(e.crashes).toHaveBeenCalledTimes(1);
    expect(e.reads).toHaveLength(0);
    await e.rt.stop();
  });
  it('waits for the project, and can be cancelled while it scans', async () => {
    vi.useFakeTimers();
    let ready!: () => void;
    const e = await startRuntime({ files: 500, ready: new Promise<void>((r) => { ready = r; }) });
    await vi.advanceTimersByTimeAsync(5000);
    expect(e.reads).toHaveLength(0);
    expect(useSmartStatus.getState().index?.phase).toBe('waiting');
    ready();
    await vi.advanceTimersByTimeAsync(100);
    useSmartStatus.getState().cancelIndex!();
    const n = e.reads.length;
    expect(n).toBeLessThan(500);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(e.reads.length).toBe(n);
    expect(e.fs.files.has(FLAG)).toBe(false); // a deliberate stop is not a crash
    expect(useSmartStatus.getState().index?.phase).toBe('stopped');
    expect(e.rt.resources().timers).toBe(0);
    await e.rt.stop();
  });
});

describe('scan limits', () => {
  async function scan(over: Partial<BuilderDeps> & { limits?: ScanLimits }, root = '/w/app', files = 20) {
    const index = new ProjectIndex({ maxBytes: 64 * MB });
    let read = 0, limit: string | null = null;
    const builder = new IndexBuilder(index, {
      root: () => root, powerSave: () => false, readDir: project(files).readDir, readText: async () => src(read++),
      onEnd: (l) => { limit = l; }, ...over,
    });
    builder.start();
    await vi.waitFor(() => expect(builder.done).toBe(true));
    return { read, limit, state: index.state };
  }
  it('stops at the file count and at the total size', async () => {
    expect(await scan({ limits: { ...NORMAL_LIMITS, maxFiles: 5 } })).toEqual({ read: 5, limit: 'files', state: 'capped' });
    expect(await scan({ limits: { ...NORMAL_LIMITS, maxTotalBytes: 750 } })).toEqual({ read: 7, limit: 'bytes', state: 'capped' });
  });
  it('stops when the real heap says so', async () => {
    let calls = 0;
    expect(await scan({ memoryExceeded: () => ++calls > 4 })).toMatchObject({ read: 4, limit: 'memory' });
    let used = 100;
    const over = heapGuard(50, () => ({ usedJSHeapSize: used, jsHeapSizeLimit: 1000 }));
    expect(over()).toBe(false);
    used = 151;
    expect(over()).toBe(true);
  });
  it('stops walking an endless tree', async () => {
    let listed = 0;
    const r = await scan({ limits: { ...NORMAL_LIMITS, maxDirs: 10 }, readDir: async (p) => { listed++; return [{ name: 'd', path: `${p}/d`, kind: 'dir' }]; } });
    expect(r.limit).toBe('folders');
    expect(listed).toBe(10);
  });
  it('never scans a drive or a user folder', async () => {
    for (const r of ['C:\\', '/', 'C:\\Users\\me', '/home/me', '\\\\server\\share']) expect(isTooBroadRoot(r), r).toBe(true);
    for (const r of ['C:\\src\\app', 'C:\\Users\\me\\source\\app', '/w']) expect(isTooBroadRoot(r), r).toBe(false);
    expect(await scan({}, 'C:\\')).toMatchObject({ read: 0, limit: 'root' });
  });
  it('uses lower limits on a weak machine', () => {
    expect(scanLimits({ hardwareConcurrency: 4, deviceMemory: 8 })).toBe(WEAK_LIMITS);
    expect(scanLimits({ hardwareConcurrency: 16, deviceMemory: 4 })).toBe(WEAK_LIMITS);
    expect(scanLimits({ hardwareConcurrency: 16, deviceMemory: 8 })).toBe(NORMAL_LIMITS);
  });
  it('waits while the user is typing', async () => {
    vi.useFakeTimers();
    let typing = true, read = 0;
    const b = new IndexBuilder(new ProjectIndex({ maxBytes: 64 * MB }), { root: () => '/w/app', powerSave: () => false, readDir: project(3).readDir, readText: async () => src(read++), busy: () => typing });
    b.start();
    await vi.advanceTimersByTimeAsync(3000);
    expect(read).toBe(0);
    typing = false;
    await vi.advanceTimersByTimeAsync(1000);
    expect(read).toBe(3);
    b.stop();
  });
});

describe('start gate', () => {
  const times = { pollMs: 10, settleMs: 50, noServerMs: 100, maxMs: 1000 };
  const run = (state: () => string) => {
    let done = false;
    void waitForProject({ root: () => '/w', serverState: state }, new AbortController().signal, times).then(() => { done = true; });
    return () => done;
  };
  it('waits for the language server, then a little more', async () => {
    vi.useFakeTimers();
    let state = 'indexing';
    const done = run(() => state);
    await vi.advanceTimersByTimeAsync(500);
    expect(done()).toBe(false);
    state = 'ready';
    await vi.advanceTimersByTimeAsync(40);
    expect(done()).toBe(false);
    await vi.advanceTimersByTimeAsync(40);
    expect(done()).toBe(true);
  });
  it('does not wait for ever for a server that is not coming', async () => {
    vi.useFakeTimers();
    const stopped = run(() => 'stopped');
    const stuck = run(() => 'starting');
    await vi.advanceTimersByTimeAsync(200);
    expect(stopped()).toBe(true);
    expect(stuck()).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(stuck()).toBe(true);
  });
});

describe('worker client', () => {
  const fake = (reply: 'parse' | 'silent') => {
    const w: WorkerLike & { terminated: boolean } = {
      terminated: false, onmessage: null, onerror: null,
      terminate() { this.terminated = true; },
      postMessage(m) {
        const { id, path, text } = m as { id: number; path: string; text: string };
        if (reply === 'parse') queueMicrotask(() => this.onmessage?.({ data: { id, result: structuredClone(parseFile(path, text)) } }));
      },
    };
    return w;
  };
  it('a result that crossed the thread boundary gives the same index as parsing here', async () => {
    const w = fake('parse');
    const parser = new WorkerParser(() => w);
    const a = new ProjectIndex({ maxBytes: 64 * MB }), b = new ProjectIndex({ maxBytes: 64 * MB });
    const text = 'namespace N { public partial class A : B { private int _x; public int Twice(int v) { return v * 2; } } }';
    a.setCs('/w/A.cs', text);
    b.apply(await parser.parse('/w/A.cs', text));
    expect(b.stats()).toEqual(a.stats());
    expect(b.bodies()).toEqual(a.bodies());
    expect(b.membersOf(b.typeNamed('A')[0]).members.map((m) => m.name)).toEqual(['_x', 'Twice']);
    parser.release();
    expect(w.terminated).toBe(true);
  });
  it('a hanging parse takes the worker down, not the editor', async () => {
    vi.useFakeTimers();
    const w = fake('silent');
    const r = new WorkerParser(() => w).parse('/w/A.cs', 'class A {}');
    const check = expect(r).rejects.toThrow('timeout');
    await vi.advanceTimersByTimeAsync(31_000);
    await check;
    expect(w.terminated).toBe(true);
  });
  it('without a worker only small files are parsed on this thread', async () => {
    const parser = new WorkerParser(() => { throw new Error('no workers'); });
    await expect(parser.parse('/w/A.cs', 'class A {}')).resolves.toMatchObject({ kind: 'cs' });
    await expect(parser.parse('/w/B.cs', ' '.repeat(MAX_INLINE_CHARS + 1))).rejects.toThrow('without a worker');
  });
});
