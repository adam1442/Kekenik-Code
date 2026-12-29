import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import viteConfig from '../vite.config';

const root = join(__dirname, '..');
const read = (f: string): string => readFileSync(join(root, f), 'utf8');
const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Flattens `plugins` (which may nest arrays) into plugin names. */
const pluginNames = (): string[] => {
  const out: string[] = [];
  const walk = (p: unknown): void => {
    if (Array.isArray(p)) p.forEach(walk);
    else if (p && typeof p === 'object' && 'name' in p) out.push(String((p as { name: unknown }).name));
  };
  walk((viteConfig as { plugins?: unknown }).plugins);
  return out;
};

describe('desktop build is code-split, not a single inlined HTML file (H-06)', () => {
  it('vite.config.ts does not inline every chunk (and every dynamic import()) into index.html', () => {
    const names = pluginNames();
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((n) => /single-?file/i.test(n))).toEqual([]);
    expect(read('vite.config.ts')).not.toMatch(/singlefile/i);
  });

  it('the single-file plugin is not a dependency any more', () => {
    const pkg = JSON.parse(read('package.json')) as { dependencies?: object; devDependencies?: object };
    expect(Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((n) => /singlefile/i.test(n))).toEqual([]);
    expect(read('package-lock.json')).not.toContain('vite-plugin-singlefile');
  });

  it('keeps relative asset URLs so Tauri can serve dist/assets from its custom protocol', () => {
    expect((viteConfig as { base?: string }).base).toBe('./');
  });

  it('the CSP lets chunks, inline workers, fonts and the mirrored child-window stylesheets load', () => {
    const csp = (JSON.parse(read('src-tauri/tauri.conf.json')) as { app: { security: { csp: string } } }).app.security.csp;
    const dir = (name: string): string[] => (csp.split(';').map((d) => d.trim().split(/\s+/)).find((d) => d[0] === name) ?? []).slice(1);
    expect(dir('script-src')).toContain("'self'"); // ./assets/*.js chunks
    expect(dir('worker-src')).toEqual(expect.arrayContaining(["'self'", 'blob:'])); // `?worker&inline` workers
    expect(dir('font-src')).toEqual(expect.arrayContaining(["'self'", 'data:'])); // dist/assets/*.woff2|ttf
    expect(dir('style-src')).toEqual(expect.arrayContaining(["'self'", "'unsafe-inline'"])); // dist/assets/*.css and <style>
    expect(dir('script-src')).not.toContain("'unsafe-inline'");
  });

  it('child windows copy <link rel=stylesheet> with an absolute href (about:blank has no base URL)', () => {
    const src = read('src/ui/ChildWindow.tsx');
    expect(src).toContain('link[rel="stylesheet"]');
    expect(src).toMatch(/\(clone as HTMLLinkElement\)\.href = \(src as HTMLLinkElement\)\.href/);
  });

  describe('bundle scripts understand a multi-chunk dist/', () => {
    const fixture = (): string => {
      const dir = mkdtempSync(join(tmpdir(), 'kk-dist-'));
      tmp.push(dir);
      mkdirSync(join(dir, 'dist', 'assets'), { recursive: true });
      writeFileSync(join(dir, 'dist', 'index.html'), '<script type="module" crossorigin src="./assets/index-a.js"></script><link rel="stylesheet" crossorigin href="./assets/index-a.css">');
      writeFileSync(join(dir, 'dist', 'assets', 'index-a.js'), `import{x}from"./vendor-b.js";${'a'.repeat(1000)};import("./lazy-c.js")`);
      writeFileSync(join(dir, 'dist', 'assets', 'vendor-b.js'), `export const x=1;${'b'.repeat(2000)}`);
      writeFileSync(join(dir, 'dist', 'assets', 'lazy-c.js'), `export const y=2;${'c'.repeat(5000)}`);
      writeFileSync(join(dir, 'dist', 'assets', 'index-a.css'), 'body{margin:0}');
      return dir;
    };

    it('report-size separates the initial chunks (entry + static imports) from lazy ones', () => {
      const dir = fixture();
      const r = spawnSync(process.execPath, [join(root, 'scripts', 'report-size.mjs')], { cwd: dir, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/initial JS: 2 file\(s\), \d+ bytes/);
      expect(r.stdout).toMatch(/all JS: 3 chunks/);
      const initial = Number(/initial JS: 2 file\(s\), (\d+) bytes/.exec(r.stdout)![1]);
      const all = Number(/all JS: 3 chunks, (\d+) bytes/.exec(r.stdout)![1]);
      expect(initial).toBeLessThan(all);
    });

    it('report-size fails clearly when dist/ was not built', () => {
      const dir = mkdtempSync(join(tmpdir(), 'kk-nodist-'));
      tmp.push(dir);
      const r = spawnSync(process.execPath, [join(root, 'scripts', 'report-size.mjs')], { cwd: dir, encoding: 'utf8' });
      expect(r.status).toBe(1);
      expect(r.stderr).toMatch(/npm run build/);
    });

    it('check-bundle has no separate report build and reads dist/ itself', () => {
      const src = read('scripts/check-bundle.mjs');
      expect(src).not.toContain('vite.report.config');
      expect(src).toContain("join(root, 'dist')");
      expect(src).toMatch(/readdirSync\(join\(out, 'assets'\)\)/); // demo markers are searched in every chunk
    });
  });
});
