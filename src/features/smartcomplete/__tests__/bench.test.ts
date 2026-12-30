import { describe, expect, it } from 'vitest';
import { buildContext, analyzeText } from '../ghost/context';
import { GhostOrchestrator } from '../ghost/orchestrator';
import { ProjectIndex } from '../index/projectIndex';
import { rankItems, emptyAccept, recordAccept } from '../ranking';
import { analyzeCs } from '../style/analyze';
import { applyStyle } from '../style/apply';
import { allSources } from './ghostHarness';
import { synthClass, synthProject } from './synth';

/**
 * Repeatable benchmark on a synthetic project (seeded; no I/O). Normal runs use a small project with very loose limits so that only a
 * catastrophic regression (something quadratic) fails. For real numbers:
 *   KK_BENCH=1 npx vitest run src/features/smartcomplete/__tests__/bench.test.ts
 * prints a table (ms) for a 1500-file project and a 6000-line file. `KK_BENCH_FILES=n` overrides the file count.
 */
const FULL = process.env.KK_BENCH === '1';
const FILES = Number(process.env.KK_BENCH_FILES ?? (FULL ? 1500 : 120));
const BIG_MEMBERS = FULL ? 500 : 80;
const rows: [string, number, string][] = [];
const time = <T,>(label: string, n: number, fn: (i: number) => T, note = ''): number => {
  fn(0); // warm-up
  const t0 = performance.now();
  for (let i = 0; i < n; i++) fn(i + 1);
  const per = (performance.now() - t0) / n;
  rows.push([label, per, note]);
  return per;
};
const slack = FULL ? 1 : 6; // CI machines and the weak target are slower than a developer box: the limits below are generous

describe('smart completion benchmark', () => {
  const big = synthClass(9999, BIG_MEMBERS);
  const lines = big.split('\n').length;
  const offsetOf = (text: string, line: number): number => text.split('\n').slice(0, line).join('\n').length + 1 + 12;

  it('per-keystroke work on a big file stays small', () => {
    // every iteration changes the text, so no memo can help (worst case: a new keystroke)
    const caretLine = Math.floor(lines / 2);
    const edit = (i: number): string => { const o = offsetOf(big, caretLine); return big.slice(0, o) + 'x'.repeat(i % 5) + big.slice(o); };
    const tok = time(`analyzeText (tokenize + structure), ${lines} lines`, 15, (i) => analyzeText(edit(i)));
    const ctx = time('buildContext (incl. analysis)', 15, (i) => { const t = edit(i); return buildContext({ path: 'Big.cs', text: t, offset: offsetOf(t, caretLine) + (i % 5) }); });
    const idx = new ProjectIndex({ maxBytes: 256 * 1024 * 1024 });
    const set = time('ProjectIndex.setCs of the open file (ngram off)', 15, (i) => idx.setCs('Big.cs', edit(i), `v${i}`, { ngram: false }));
    const style = time('analyzeCs (style learning of one file)', 5, () => analyzeCs(big));
    expect(tok).toBeLessThan(250 * slack);
    expect(ctx).toBeLessThan(300 * slack);
    expect(set).toBeLessThan(300 * slack);
    expect(style).toBeLessThan(600 * slack);
  });

  it('indexing a whole project', () => {
    const project = synthProject(FILES);
    const idx = new ProjectIndex({ maxBytes: 512 * 1024 * 1024 });
    const t0 = performance.now();
    let slowest = 0;
    for (const [p, t] of project) { const a = performance.now(); idx.setCs(p, t); slowest = Math.max(slowest, performance.now() - a); }
    const total = performance.now() - t0;
    rows.push([`index ${FILES} files (${Math.round([...project.values()].reduce((n, t) => n + t.length, 0) / 1024)} KB)`, total, `per file ${(total / FILES).toFixed(2)} ms, slowest ${slowest.toFixed(1)} ms, index ≈ ${(idx.bytes / 1048576).toFixed(1)} MB`]);
    expect(total / FILES).toBeLessThan(15 * slack);
    expect(slowest).toBeLessThan(120 * slack); // a single file must fit in the builder's 8 ms tick budget on a normal machine; this guards against stalls
    expect(idx.bytes).toBeLessThan(512 * 1024 * 1024);
  });

  it('orchestrator: all pattern sources on a project', async () => {
    const project = synthProject(Math.min(FILES, 400));
    const idx = new ProjectIndex({ maxBytes: 512 * 1024 * 1024 });
    for (const [p, t] of project) idx.setCs(p, t);
    const orch = new GhostOrchestrator({ sources: allSources, delayMs: () => 0, version: () => idx.version });
    const text = big;
    const runs: number[] = [];
    let produced = 0;
    // carets on a new line inside method bodies (after `var items = ...;` / `foreach (...)` / `if (...)`), spread over the whole file
    const all = text.split('\n');
    const spots = all.map((l, i) => (/var items = new List<string>\(\);|if \(a < 0\)|foreach \(var ch in b\)/.test(l) ? i : -1)).filter((i) => i >= 0);
    for (let k = 0; k < 12; k++) {
      const caretLine = spots[Math.floor((k * spots.length) / 12)] + 1;
      const offset = all.slice(0, caretLine).join('\n').length + 1;
      const typed = ['            var ite', '            foreach (var c', '            if (a <', '            return def'][k % 4];
      const edited = text.slice(0, offset) + typed + '\n' + text.slice(offset);
      const ctx = buildContext({ path: 'Big.cs', text: edited, offset: offset + typed.length });
      ctx.project = idx;
      const t0 = performance.now();
      produced += (await orch.suggest(ctx, new AbortController().signal)).length;
      runs.push(performance.now() - t0);
    }
    runs.sort((a, b) => a - b);
    rows.push(['orchestrator.suggest (cold, 12 positions)', runs[Math.floor(runs.length / 2)], `p100 ${runs[runs.length - 1].toFixed(1)} ms, ${produced} suggestions`]);
    expect(runs[runs.length - 1]).toBeLessThan(1500 * slack); // each source has a 150 ms budget; 5 run in parallel
    orch.dispose();
  });

  it('ranking 1000 items with a full statistics table, applyStyle on a snippet', () => {
    const stats = emptyAccept();
    const ctx = { prevToken: '.', position: 'member' as const };
    for (let i = 0; i < 3000; i++) recordAccept(stats, { prevToken: i % 7 ? '.' : '(', position: i % 3 ? 'member' : 'argument' }, { label: `Item${i % 900}`, kind: 2 }, 1_000_000 + i);
    const items = Array.from({ length: 1000 }, (_, i) => ({ label: `Item${i}`, kind: 2, sortText: String(i).padStart(4, '0') }));
    const rank = time('rankItems (1000 items, 3000 accepts)', 20, () => rankItems(items.map((x) => ({ ...x })), ctx, stats, { now: 2_000_000 }));
    const snippet = synthClass(1, 6).split('\n').slice(8, 60).join('\n');
    const apply = time('applyStyle (50-line snippet, 3 dims)', 20, () => applyStyle(snippet, { 'braces.decl': 'same', 'var': 'var', indent: 's2' } as never));
    expect(rank).toBeLessThan(30 * slack);
    expect(apply).toBeLessThan(80 * slack);
  });

  it('prints the table (KK_BENCH=1)', () => {
    if (!FULL) return;
    const w = Math.max(...rows.map((r) => r[0].length));
    console.log(`\n${'benchmark'.padEnd(w)}  ms/op\n${rows.map((r) => `${r[0].padEnd(w)}  ${r[1].toFixed(2).padStart(9)}  ${r[2]}`).join('\n')}\n`);
  });
});
