/** Index benchmark. Run with `node scripts/bench-index/run.mjs [200 1000 4000]`. */
import { IndexBuilder, type BuilderDeps } from '../../src/features/smartcomplete/index/builder';
import { ProjectIndex } from '../../src/features/smartcomplete/index/projectIndex';
import { synthProject } from './synth';
import { benchDeps } from './deps';

const MB = 1024 * 1024;
const gc = (globalThis as { gc?: () => void }).gc!;

async function main(): Promise<void> {
  const count = Number(process.argv[2] ?? 200);
  const files = synthProject(count);
  const byPath = new Map(files.map((f) => [f.path, f.text]));
  const dirs = new Map<string, { name: string; path: string; kind: 'file' | 'dir'; size?: number }[]>([['/p', [{ name: 'src', path: '/p/src', kind: 'dir' }]], ['/p/src', []]]);
  let total = 0;
  for (const f of files) {
    const dir = f.path.slice(0, f.path.lastIndexOf('/'));
    if (!dirs.has(dir)) { dirs.set(dir, []); dirs.get('/p/src')!.push({ name: dir.slice(7), path: dir, kind: 'dir' }); }
    dirs.get(dir)!.push({ name: f.path.slice(dir.length + 1), path: f.path, kind: 'file', size: f.text.length });
    total += f.text.length;
  }
  gc();
  const base = process.memoryUsage().heapUsed;
  let rss = 0, peak = base, longest = 0, last = performance.now();
  const beat = (): void => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; peak = Math.max(peak, process.memoryUsage().heapUsed); rss = Math.max(rss, process.memoryUsage.rss()); };
  const hb = setInterval(beat, 2);
  const index = new ProjectIndex({ maxBytes: 64 * MB, mode: 'project' });
  const extra = benchDeps();
  const deps: BuilderDeps = {
    root: () => '/p', powerSave: () => false,
    readDir: async (p) => dirs.get(p) ?? [],
    // a fresh copy per read, as the real IPC does (the corpus itself stays in the baseline)
    readText: async (p) => Buffer.from(byPath.get(p)!, 'utf8').toString('utf8'),
    ...extra.deps,
  };
  const builder = new IndexBuilder(index, deps);
  const rssBase = process.memoryUsage.rss();
  const t0 = performance.now();
  last = t0;
  builder.start();
  while (!builder.done) await new Promise((r) => setTimeout(r, 20));
  const time = performance.now() - t0;
  beat();
  // what the first keystroke after the scan pays
  const q0 = performance.now();
  index.typeNamed('Item0ViewModel'); index.guardStats(); index.commandPattern(); index.viewsOf('Item0ViewModel'); index.bodies(); index.hasSymbol('x');
  const query = performance.now() - q0;
  clearInterval(hb);
  await extra.close();
  gc(); gc();
  const kept = process.memoryUsage().heapUsed - base;
  console.log(JSON.stringify({ files: count, sourceMB: +(total / MB).toFixed(1), indexed: index.fileCount, state: index.state, seconds: +(time / 1000).toFixed(1), peakHeapMB: +((peak - base) / MB).toFixed(0), keptHeapMB: +(kept / MB).toFixed(0), processRssGrowthMB: +((rss - rssBase) / MB).toFixed(0), estimateMB: +(index.bytes / MB).toFixed(0), longestBlockMs: +longest.toFixed(0), firstQueryMs: +query.toFixed(0) }));
  process.exit(0);
}
void main();
