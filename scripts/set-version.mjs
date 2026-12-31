#!/usr/bin/env node
// Stamps one version into every place the app version lives (L-01):
//   src/app/version.ts, package.json, package-lock.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml, src-tauri/Cargo.lock.
// Used by the release workflow: `node scripts/set-version.mjs 1.2.3`. `--check [version]` only verifies that they all agree (and equal `version`).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VERSION_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** [file, regex whose 1st/3rd groups surround the version, replacement-needed-count]. Only the FIRST match is touched. */
const TARGETS = [
  ['src/app/version.ts', /(APP_VERSION = ')([^']*)(')/],
  ['package.json', /^(  "version": ")([^"]*)(")/m],
  ['package-lock.json', /^(  "version": ")([^"]*)(")/m],
  ['src-tauri/tauri.conf.json', /^(  "version": ")([^"]*)(")/m],
  ['src-tauri/Cargo.toml', /^(version = ")([^"]*)(")/m],
  ['src-tauri/Cargo.lock', /(name = "kekenik-code"\r?\nversion = ")([^"]*)(")/],
];
// package-lock.json repeats the root version under packages[""].
const LOCK_ROOT = /^(    "": \{\r?\n      "name": "kekenik-code",\r?\n      "version": ")([^"]*)(")/m;

/** Reads the version of every target (file → version). */
export function readVersions(root) {
  const out = {};
  for (const [file, re] of TARGETS) out[file] = re.exec(readFileSync(join(root, file), 'utf8'))?.[2] ?? null;
  out['package-lock.json#packages[""]'] = LOCK_ROOT.exec(readFileSync(join(root, 'package-lock.json'), 'utf8'))?.[2] ?? null;
  return out;
}

/** Writes `version` into every target; returns the files changed. Throws if a target has no version to replace. */
export function stampVersion(root, version) {
  if (!VERSION_RE.test(version)) throw new Error(`Invalid version '${version}' (expected 1.2.3 or 1.2.3-preview.1)`);
  const changed = [];
  const patch = (file, re) => {
    const path = join(root, file);
    const text = readFileSync(path, 'utf8');
    if (!re.test(text)) throw new Error(`${file}: no version found to replace`);
    const next = text.replace(re, (_m, a, _old, c) => `${a}${version}${c}`);
    if (next !== text) {
      writeFileSync(path, next);
      if (!changed.includes(file)) changed.push(file);
    }
  };
  for (const [file, re] of TARGETS) patch(file, re);
  patch('package-lock.json', LOCK_ROOT);
  return changed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const arg = process.argv[2];
  if (!arg) {
    console.error('usage: node scripts/set-version.mjs <version> | --check [version]');
    process.exit(2);
  }
  if (arg === '--check') {
    const v = readVersions(root);
    console.log(v);
    const expected = process.argv[3];
    const same = new Set(Object.values(v)).size === 1;
    process.exit(same && (!expected || Object.values(v)[0] === expected) ? 0 : 1);
  }
  console.log(`version ${arg}: ${stampVersion(root, arg).join(', ') || 'already up to date'}`);
}
