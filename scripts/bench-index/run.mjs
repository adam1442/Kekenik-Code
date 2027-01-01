// Bundles the benchmark with esbuild and runs each size in its own Node process (clean heap).
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const out = path.join(root, 'node_modules/.cache/bench-index');
await build({ entryPoints: [path.join(here, 'bench.ts'), path.join(here, 'node-worker.ts')], outdir: out, bundle: true, platform: 'node', format: 'cjs', alias: { '@': path.join(root, 'src') }, outExtension: { '.js': '.cjs' }, logLevel: 'warning' });
const sizes = process.argv.slice(2).length ? process.argv.slice(2) : ['200', '1000', '4000'];
for (const n of sizes) {
  try { process.stdout.write(execFileSync(process.execPath, ['--expose-gc', '--max-old-space-size=1200', path.join(out, 'bench.cjs'), n], { encoding: 'utf8', timeout: 500_000 })); }
  catch (e) { console.log(JSON.stringify({ files: Number(n), failed: String(e.message).slice(0, 200) })); }
}
