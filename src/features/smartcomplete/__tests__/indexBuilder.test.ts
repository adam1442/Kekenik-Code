import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeText, type EncodingId } from '@/features/editor/io/encoding';
import type { EngineSources } from '../engine';
import { IndexBuilder, MAX_FILES } from '../index/builder';
import { ProjectIndex } from '../index/projectIndex';
import { resolveSmart } from '../settings';
import { SmartStorage } from '../storage';
import { ALLMAN } from './ghostHarness';
import { memFs } from './memfs';

vi.mock('../ghost/monacoContribution', () => ({ loaded: true }));
vi.mock('@/features/editor/service/documents', () => ({ getDoc: () => undefined, listDocs: () => [] }));

type Entry = { name: string; path: string; kind: 'file' | 'dir' | 'symlink'; size?: number };
const MB = 1024 * 1024;
const files = (n: number, dir = 'D:/p'): Entry[] => Array.from({ length: n }, (_, i) => ({ name: `F${i}.cs`, path: `${dir}/F${i}.cs`, kind: 'file' as const, size: 10 }));
afterEach(() => vi.useRealTimers());

function builder(over: { readDir?: (p: string) => Promise<Entry[]>; powerSave?: () => boolean } = {}) {
  vi.useFakeTimers();
  const index = new ProjectIndex({ maxBytes: 64 * MB });
  const calls = { readDir: 0, readText: 0 };
  const b = new IndexBuilder(index, {
    root: () => 'D:/p',
    readDir: async (p) => { calls.readDir++; return over.readDir ? over.readDir(p) : []; },
    readText: async (p) => { calls.readText++; return `public class T${p.replace(/\W/g, '')} { }`; },
    powerSave: over.powerSave ?? (() => false),
  });
  return { b, index, calls };
}

describe('SC-11: the file limit and stop() hold inside a directory and after an await', () => {
  it('one directory with more than MAX_FILES entries queues at most MAX_FILES', async () => {
    const { b } = builder({ readDir: async () => files(MAX_FILES + 100) });
    b.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(b.resources().queued).toBeLessThanOrEqual(MAX_FILES);
    expect(b.resources().queued).toBe(MAX_FILES);
    b.stop();
  });

  it('a readDir answer that arrives after stop() creates no queue and no timers', async () => {
    let answer: (e: Entry[]) => void = () => undefined;
    const { b } = builder({ readDir: () => new Promise<Entry[]>((r) => { answer = r; }) });
    b.start();
    await vi.advanceTimersByTimeAsync(0);
    b.stop();
    answer(files(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(b.resources()).toEqual({ timers: 0, queued: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stop() during the yield between directories leaves no timer behind', async () => {
    const { b } = builder({ readDir: async (p) => (p === 'D:/p' ? [{ name: 'sub', path: 'D:/p/sub', kind: 'dir' }, ...files(2)] : files(1, p)) });
    b.start();
    await vi.advanceTimersByTimeAsync(0);
    b.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(b.resources()).toEqual({ timers: 0, queued: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('SC-12: Power Save pauses the walk and the analysis; leaving it resumes without duplicates', () => {
  it('starting in Power Save reads no directory', async () => {
    const { b, calls } = builder({ readDir: async () => files(3), powerSave: () => true });
    b.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(calls.readDir).toBe(0);
    expect(calls.readText).toBe(0);
    b.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('after leaving Power Save the walk and the indexing run, each file once', async () => {
    let ps = true;
    const { b, index, calls } = builder({ readDir: async () => files(3), powerSave: () => ps });
    b.start();
    await vi.advanceTimersByTimeAsync(6000);
    expect(calls.readDir).toBe(0);
    ps = false;
    await vi.advanceTimersByTimeAsync(6000);
    expect(calls.readDir).toBe(1);
    expect(calls.readText).toBe(3);
    expect(index.cs.stats().files).toBe(3);
    b.stop();
  });

  it('Power Save switched on while a file is being read: no analysis, the file stays queued and is indexed later', async () => {
    let ps = false;
    let release: (t: string) => void = () => undefined;
    vi.useFakeTimers();
    const index = new ProjectIndex({ maxBytes: 64 * MB });
    let reads = 0;
    const b = new IndexBuilder(index, {
      root: () => 'D:/p', readDir: async () => files(1), powerSave: () => ps,
      readText: () => { reads++; return new Promise<string>((r) => { release = r; }); },
    });
    b.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(reads).toBe(1);
    ps = true;
    release('public class Late { }');
    await vi.advanceTimersByTimeAsync(50);
    expect(index.cs.stats().files).toBe(0);
    expect(b.resources().queued).toBe(1);
    ps = false;
    await vi.advanceTimersByTimeAsync(6000);
    release('public class Late { }');
    await vi.advanceTimersByTimeAsync(50);
    expect(index.typeNamed('Late')).toHaveLength(1);
    b.stop();
  });
});

describe('SC-13: the background index decodes files like the editor does', () => {
  const SRC = 'public class Customer { public string Name { get; set; } }\n// مشتری\n';
  async function indexed(bytes: Uint8Array): Promise<{ named: number; names: string[] }> {
    const { GhostRuntime } = await import('../ghost/runtime');
    const sub = (): (() => void) => () => undefined;
    const sources: EngineSources = { currentRoot: () => 'D:/p', onDocOpened: sub, onDocSaved: sub, onWorkspace: sub };
    vi.useFakeTimers();
    const rt = await GhostRuntime.start({
      monaco: { editor: { getEditors: () => [] }, languages: { registerInlineCompletionsProvider: () => ({ dispose() {} }) } } as never,
      engine: { resolve: () => ({ values: ALLMAN }), resetHooks: new Set() } as never,
      storage: new SmartStorage(memFs(), 'C:/d/sc'), sources, settings: () => ({ ...resolveSmart({}), projectIndex: true }), powerSave: () => false,
      fs: { readDir: async () => [{ name: 'Customer.cs', path: 'D:/p/Customer.cs', kind: 'file', size: bytes.length }], readBytes: async () => bytes },
      noteInsertion: () => undefined, onCandidates: () => undefined,
    });
    await vi.advanceTimersByTimeAsync(300);
    const r = { named: rt.index.typeNamed('Customer').length, names: rt.index.typeNamed('Customer').map((t) => t.name) };
    await rt.stop();
    return r;
  }
  const enc = (id: EncodingId, bom: boolean, text = SRC): Uint8Array => encodeText(text, id, bom).bytes;
  const cases: [string, Uint8Array][] = [
    ['UTF-8', enc('utf-8', false)],
    ['UTF-8 with BOM', enc('utf-8', true)],
    ['UTF-16LE with BOM', enc('utf-16le', true)],
    ['UTF-16BE with BOM', enc('utf-16be', true)],
    ['UTF-16LE without BOM', enc('utf-16le', false)],
    ['UTF-16BE without BOM', enc('utf-16be', false)],
    ['Windows-1256 (Persian comment)', enc('windows-1256', false)],
  ];
  for (const [label, bytes] of cases) it(`indexes ${label} files`, async () => { expect((await indexed(bytes)).named).toBe(1); });

  it('a file above the byte limit is not decoded', async () => {
    const big = new Uint8Array(1_200_000).fill(32);
    expect((await indexed(big)).named).toBe(0);
  });
});
