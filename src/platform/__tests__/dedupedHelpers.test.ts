import { describe, expect, it, vi } from 'vitest';
import { ExitLatch } from '../tauri/exitLatch';
import { lineCol, snippetAt } from '../textPosition';
import { downloadText, pickTextFile } from '@/ui/fileTransfer';
import { groupBy, toggled } from '@/features/build/groupRows';

/** D-05: the helpers that replaced copy-pasted code in process.ts/pty.ts, bindingErrors, the Build/Problems panels and the settings pages. */
describe('ExitLatch (process.ts and pty.ts)', () => {
  it('tells subscribers once, in order, and ignores a second exit', () => {
    const l = new ExitLatch();
    const seen: Array<[string, number | null]> = [];
    l.onExit((c) => seen.push(['a', c]));
    l.onExit((c) => seen.push(['b', c]));
    expect(l.done).toBe(false);
    expect(l.fire(3)).toBe(true);
    expect(l.fire(9)).toBe(false);
    expect(l.done).toBe(true);
    expect(seen).toEqual([['a', 3], ['b', 3]]);
  });
  it('an unsubscribed callback is not called', () => {
    const l = new ExitLatch();
    const cb = vi.fn();
    l.onExit(cb)();
    l.fire(0);
    expect(cb).not.toHaveBeenCalled();
  });
  it('a late subscriber is called on a microtask with the code (also null), never synchronously', async () => {
    const l = new ExitLatch();
    l.fire(null);
    const cb = vi.fn();
    l.onExit(cb);
    expect(cb).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(cb).toHaveBeenCalledWith(null);
  });
});

describe('lineCol / snippetAt', () => {
  const text = 'ab\nسلام دنیا\r\n  third line  \nlast';
  it('is 1-based and counts UTF-16 units', () => {
    expect(lineCol(text, 0)).toEqual({ line: 1, column: 1 });
    expect(lineCol(text, 1)).toEqual({ line: 1, column: 2 });
    expect(lineCol(text, 3)).toEqual({ line: 2, column: 1 });
    expect(lineCol(text, 8)).toEqual({ line: 2, column: 6 });
    expect(lineCol(text, text.indexOf('last'))).toEqual({ line: 4, column: 1 });
    expect(lineCol(text, text.length)).toEqual({ line: 4, column: 5 });
  });
  it('snippetAt returns the trimmed line, capped', () => {
    expect(snippetAt(text, 0)).toBe('ab');
    expect(snippetAt(text, 5)).toBe('سلام دنیا');
    expect(snippetAt(text, text.indexOf('third'))).toBe('third line');
    expect(snippetAt(text, text.indexOf('last'))).toBe('last');
    expect(snippetAt(`${'x'.repeat(300)}\nb`, 10)).toHaveLength(160);
    expect(snippetAt(`${'x'.repeat(300)}\nb`, 10, 20)).toHaveLength(20);
  });
});

describe('groupBy / toggled (Build and Problems panels)', () => {
  it('groups in first-seen order and keeps item order', () => {
    const g = groupBy([{ k: 'b', n: 1 }, { k: 'a', n: 2 }, { k: 'b', n: 3 }], (x) => x.k);
    expect([...g.keys()]).toEqual(['b', 'a']);
    expect(g.get('b')?.map((x) => x.n)).toEqual([1, 3]);
  });
  it('toggled returns a new set', () => {
    const s: ReadonlySet<string> = new Set(['a']);
    expect([...toggled(s, 'b')]).toEqual(['a', 'b']);
    expect([...toggled(s, 'a')]).toEqual([]);
    expect([...s]).toEqual(['a']);
  });
});

describe('fileTransfer (settings pages)', () => {
  it('pickTextFile reads the chosen file; downloadText clicks a link with the file name and revokes the URL later', async () => {
    const link = { href: '', download: '', click: vi.fn() };
    const input: { type?: string; accept?: string; onchange?: () => void; files?: Array<{ text(): Promise<string> }>; click: () => void } = { click: vi.fn() };
    const doc = { createElement: (t: string) => (t === 'a' ? link : input) };
    vi.stubGlobal('document', doc);
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:x', revokeObjectURL: vi.fn() });
    vi.useFakeTimers();
    try {
      downloadText('k.json', '{}');
      expect(link).toMatchObject({ href: 'blob:x', download: 'k.json' });
      expect(link.click).toHaveBeenCalled();
      vi.advanceTimersByTime(2500);
      expect((URL as unknown as { revokeObjectURL: ReturnType<typeof vi.fn> }).revokeObjectURL).toHaveBeenCalledWith('blob:x');

      vi.useRealTimers();
      const got: string[] = [];
      pickTextFile('.json', (t) => got.push(t));
      expect(input).toMatchObject({ type: 'file', accept: '.json' });
      expect(input.click).toHaveBeenCalled();
      input.files = [{ text: async () => 'سلام' }];
      input.onchange?.();
      await Promise.resolve(); await Promise.resolve();
      expect(got).toEqual(['سلام']);
      input.files = [];
      input.onchange?.();
      expect(got).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});
