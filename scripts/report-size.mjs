#!/usr/bin/env node
// Prints the size of the shipped code-split bundle (dist/index.html + dist/assets/*) and, in GitHub Actions, appends it to the job summary.
// "Initial" is what the app loads at start (index.html + the entry chunk and its static imports + CSS linked from index.html);
// everything else is loaded lazily by `import()`. Later features compare against docs/plugins/BASELINE.md.
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const dist = 'dist';
const assets = join(dist, 'assets');
if (!existsSync(join(dist, 'index.html')) || !existsSync(assets)) {
  console.error('dist/index.html or dist/assets is missing: run `npm run build` first');
  process.exit(1);
}
const mb = (bytes) => (bytes / 1048576).toFixed(2);
const files = new Map(readdirSync(assets).map((name) => {
  const buf = readFileSync(join(assets, name));
  return [name, { raw: buf.length, gzip: gzipSync(buf).length, js: name.endsWith('.js'), src: name.endsWith('.js') ? buf.toString('utf8') : '' }];
}));
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const initial = new Set([...html.matchAll(/(?:src|href)="(?:\.\/|\/)?assets\/([^"]+)"/g)].map((m) => m[1]).filter((n) => files.has(n)));
const queue = [...initial].filter((n) => files.get(n).js);
while (queue.length) {
  for (const m of files.get(queue.pop()).src.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)) {
    if (files.has(m[1]) && !initial.has(m[1])) { initial.add(m[1]); queue.push(m[1]); }
  }
}
const sum = (names, key) => [...names].reduce((a, n) => a + files.get(n)[key], 0);
const all = [...files.keys()];
const allJs = all.filter((n) => files.get(n).js);
const initialJs = [...initial].filter((n) => files.get(n).js);
const htmlSize = statSync(join(dist, 'index.html')).size;
const lines = [
  `dist/index.html: ${htmlSize} bytes`,
  `initial JS: ${initialJs.length} file(s), ${sum(initialJs, 'raw')} bytes (${mb(sum(initialJs, 'raw'))} MiB), gzip ${sum(initialJs, 'gzip')} bytes (${mb(sum(initialJs, 'gzip'))} MiB)`,
  `all JS: ${allJs.length} chunks, ${sum(allJs, 'raw')} bytes (${mb(sum(allJs, 'raw'))} MiB), gzip ${sum(allJs, 'gzip')} bytes (${mb(sum(allJs, 'gzip'))} MiB)`,
  `dist/assets: ${all.length} files, ${sum(all, 'raw')} bytes (${mb(sum(all, 'raw'))} MiB)`,
];
for (const line of lines) console.log(line);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Bundle size\n\n${lines.map((l) => `- \`${l}\``).join('\n')}\n`);
}
