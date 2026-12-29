import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BUILD_DIRS, DEPENDENCY_DIRS, IDE_DIRS, IGNORED_DIRS, VCS_DIRS, ignoredDirList, ignoredDirSet } from '../src/platform/ignoredDirs';
import { DEFAULT_HIDDEN_NAMES } from '../src/features/explorer/explorerStore';
import { DEFAULT_IGNORE } from '../src/features/history/settings';
import { WATCH_IGNORE } from '../src/features/project/workspaceWatcher';

/** D-01: one list of skipped directories, in TypeScript and in Rust. */
const ROOT = path.resolve(__dirname, '..');

function walk(dir: string, out: string[]): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === '__tests__' || e.name === 'node_modules') continue;
      walk(p, out);
    } else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('ignored directories (D-01)', () => {
  it('names the groups and combines them', () => {
    expect([...BUILD_DIRS]).toEqual(['bin', 'obj']);
    expect([...VCS_DIRS]).toEqual(['.git']);
    expect([...IDE_DIRS]).toEqual(['.vs', '.idea']);
    expect([...DEPENDENCY_DIRS]).toEqual(['node_modules']);
    expect(new Set(IGNORED_DIRS)).toEqual(new Set(['bin', 'obj', '.vs', '.idea', 'node_modules', '.git']));
    expect(ignoredDirList('packages')).toContain('packages');
    expect(ignoredDirSet('.kekenik').has('.kekenik')).toBe(true);
    expect(ignoredDirSet().has('.kekenik')).toBe(false);
  });

  it('search, watcher, history and the explorer share the same names (incl. .idea and .vs)', () => {
    for (const list of [WATCH_IGNORE, DEFAULT_IGNORE, DEFAULT_HIDDEN_NAMES]) {
      expect(new Set(list)).toEqual(new Set(IGNORED_DIRS));
    }
  });

  it('no source file spells out its own bin/obj list', () => {
    const offenders = walk(path.join(ROOT, 'src'), [])
      .filter((f) => !f.endsWith(path.join('platform', 'ignoredDirs.ts')))
      // search keywords of a settings page, not a directory list
      .filter((f) => !f.endsWith(path.join('settings', 'register.ts')))
      .filter((f) => /['"]bin['"]\s*,\s*['"]obj['"]|['"]obj['"]\s*,\s*['"]bin['"]/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(ROOT, f));
    expect(offenders).toEqual([]);
  });

  it('Rust has a single constant with the same names, used by search and the watcher', () => {
    const rs = fs.readFileSync(path.join(ROOT, 'src-tauri/src/ignored_dirs.rs'), 'utf8');
    const grab = (name: string): string[] => {
      const m = new RegExp(`pub const ${name}: \\[&str; \\d+\\] = \\[([^\\]]*)\\]`).exec(rs);
      return m ? [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]) : [];
    };
    expect(grab('BUILD_DIRS')).toEqual([...BUILD_DIRS]);
    expect(grab('IDE_DIRS')).toEqual([...IDE_DIRS]);
    expect(grab('DEPENDENCY_DIRS')).toEqual([...DEPENDENCY_DIRS]);
    expect(grab('VCS_DIRS')).toEqual([...VCS_DIRS]);
    const src = path.join(ROOT, 'src-tauri/src');
    for (const f of fs.readdirSync(src).filter((n) => n.endsWith('.rs') && n !== 'ignored_dirs.rs')) {
      const code = fs.readFileSync(path.join(src, f), 'utf8').split(/\r?\n/).filter((l) => !l.trim().startsWith('//')).join('\n');
      const before = code.split('#[cfg(test)]')[0];
      expect(/"bin"\s*,\s*"obj"|"obj"\s*,\s*"\.vs"/.test(before), f).toBe(false);
    }
    expect(fs.readFileSync(path.join(src, 'search_core.rs'), 'utf8')).toContain('ignored_dirs::IGNORED_DIRS');
    expect(fs.readFileSync(path.join(src, 'fs.rs'), 'utf8')).toContain('ignored_dirs::IGNORED_DIRS');
  });
});
