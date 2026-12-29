/** L-02: git's stderr is decoded as a stream (a multi-byte letter split across chunks survives) and capped without re-joining every chunk. */
import { afterEach, describe, expect, it, vi } from 'vitest';

type Cb<T> = (v: T) => void;
const h = vi.hoisted(() => ({
  stderrCb: null as null | ((c: Uint8Array) => void),
  exit: null as null | ((code: number | null) => void),
  send: null as null | (() => Promise<void>),
}));

vi.mock('@/app/services', () => ({
  platform: () => ({
    process: {
      spawn: async () => {
        const exited = new Promise<number | null>((r) => { h.exit = r; });
        return {
          id: '1',
          write: async () => {},
          kill: async () => {},
          onStdout: () => () => {},
          onStderr: (cb: Cb<Uint8Array>) => { h.stderrCb = cb; return () => {}; },
          onExit: () => () => {},
          exited,
        };
      },
    },
  }),
}));

import { gitRun } from '../cli/runner';

const enc = new TextEncoder();
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
afterEach(() => { h.stderrCb = null; h.exit = null; });

async function run(feed: (push: (b: Uint8Array) => void) => void, onStderr?: (t: string) => void): Promise<string> {
  const p = gitRun('/repo-' + Math.random(), ['fetch'], { onStderr });
  await tick();
  feed((b) => h.stderrCb!(b));
  h.exit!(0);
  return (await p).stderr;
}

describe('git stderr decoding (L-02)', () => {
  it('keeps a Persian letter that is split between two chunks', async () => {
    const bytes = enc.encode('fatal: فایل «سلام» پیدا نشد');
    const s = enc.encode('س'); // 2 bytes
    const at = indexOfSub(bytes, s) + 1; // between the two bytes of «س»
    const seen: string[] = [];
    const out = await run((push) => { push(bytes.slice(0, at)); push(bytes.slice(at)); }, (t) => seen.push(t));
    expect(out).toBe('fatal: فایل «سلام» پیدا نشد');
    expect(out).not.toContain('\uFFFD');
    expect(seen.join('')).toBe(out);
  });

  it('survives every possible split point, even one byte at a time', async () => {
    const text = 'خطا: ✓ 😀 ک ی';
    const bytes = enc.encode(text);
    for (let i = 1; i < bytes.length; i++) {
      expect(await run((push) => { push(bytes.slice(0, i)); push(bytes.slice(i)); })).toBe(text);
    }
    expect(await run((push) => { for (const b of bytes) push(Uint8Array.of(b)); })).toBe(text);
  });

  it('flushes an incomplete trailing sequence instead of losing it silently', async () => {
    const out = await run((push) => push(enc.encode('ab س').slice(0, 5)));
    expect(out.startsWith('ab ')).toBe(true);
  });

  it('stops collecting after about 200 000 characters', async () => {
    const line = enc.encode('Receiving objects: ' + 'x'.repeat(80) + '\r');
    const out = await run((push) => { for (let i = 0; i < 5000; i++) push(line); });
    expect(out.length).toBeGreaterThanOrEqual(200_000);
    expect(out.length).toBeLessThan(200_000 + line.length + 1);
  });
});

function indexOfSub(a: Uint8Array, b: Uint8Array): number {
  outer: for (let i = 0; i + b.length <= a.length; i++) {
    for (let j = 0; j < b.length; j++) if (a[i + j] !== b[j]) continue outer;
    return i;
  }
  return -1;
}
