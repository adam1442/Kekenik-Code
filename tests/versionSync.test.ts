import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script without types
import { readVersions, stampVersion } from '../scripts/set-version.mjs';

const root = join(__dirname, '..');
const read = (f: string): string => readFileSync(join(root, f), 'utf8');
const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('one app version everywhere (L-01)', () => {
  it('version.ts, package.json(+lock), tauri.conf.json, Cargo.toml and Cargo.lock agree', () => {
    const versions = readVersions(root) as Record<string, string | null>;
    expect(Object.values(versions).every((v) => typeof v === 'string')).toBe(true);
    expect(new Set(Object.values(versions)).size, JSON.stringify(versions)).toBe(1);
    const appVersion = /APP_VERSION = '([^']*)'/.exec(read('src/app/version.ts'))![1];
    expect(JSON.parse(read('package.json')).version).toBe(appVersion);
    expect(JSON.parse(read('src-tauri/tauri.conf.json')).version).toBe(appVersion);
  });

  it('the language server client reports APP_VERSION, not a literal', () => {
    const src = read('src/features/lsp/LspClient.ts');
    expect(src).toMatch(/import \{ APP_VERSION \} from '@\/app\/version'/);
    expect(src).toMatch(/clientInfo: \{ name: 'Kekenik Code', version: APP_VERSION \}/);
    expect(src).not.toMatch(/version: '\d+\.\d+\.\d+/);
  });

  it('the release workflow stamps through scripts/set-version.mjs', () => {
    const workflow = read('.github/workflows/release-windows-portable.yml');
    expect(workflow).toContain('node scripts/set-version.mjs');
    expect(workflow).toContain('node scripts/set-version.mjs --check $v');
    expect(workflow).toContain('git commit -m "chore(release): v$v"');
  });

  it('stampVersion writes every file (and only the app version) and rejects a bad version', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kk-version-'));
    tmp.push(dir);
    for (const f of ['src/app/version.ts', 'package.json', 'package-lock.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      cpSync(join(root, f), join(dir, f));
    }
    expect(() => stampVersion(dir, 'v1.2')).toThrow(/Invalid version/);
    const changed = stampVersion(dir, '1.4.7-preview.2') as string[];
    expect(changed.length).toBe(6);
    expect(new Set(Object.values(readVersions(dir))).size).toBe(1);
    expect(Object.values(readVersions(dir))[0]).toBe('1.4.7-preview.2');
    // dependencies in the lock / Cargo.lock are untouched
    expect(readFileSync(join(dir, 'src-tauri/Cargo.lock'), 'utf8').split('\n').length).toBe(read('src-tauri/Cargo.lock').split('\n').length);
    expect(readFileSync(join(dir, 'package-lock.json'), 'utf8')).toContain(JSON.parse(read('package-lock.json')).packages['node_modules/react'].version);
    expect(stampVersion(dir, '1.4.7-preview.2')).toEqual([]);
  });
});
