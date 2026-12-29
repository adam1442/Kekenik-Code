import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { installServer } from '@/features/lsp/provisioning/install';
import type { Platform } from '@/platform/types';

/** I-02: the Roslyn language server is pinned to a tested version and its SHA-512; newer releases are opt-in. */
const read = (f: string): string => fs.readFileSync(path.resolve(__dirname, '..', f), 'utf8');
const pin = read('src-tauri/src/lsp_pin.rs');
const install = read('src-tauri/src/lsp_install.rs');

describe('Roslyn language server is pinned (I-02)', () => {
  it('pins a version and a well-formed SHA-512', () => {
    expect(/ROSLYN_PINNED_VERSION: &str = "(\d+\.\d+\.\d+[^"]*)"/.exec(pin)).not.toBeNull();
    expect(/ROSLYN_PINNED_SHA512: &str = "([0-9a-f]{128})"/.exec(pin)).not.toBeNull();
  });

  it('the install verifies the package before it is extracted, and discards it on a mismatch', () => {
    const verify = install.indexOf('verify_roslyn_download(&part, &version)');
    const extract = install.indexOf('extract_roslyn(&part, &tmp');
    expect(verify).toBeGreaterThan(0);
    expect(extract).toBeGreaterThan(verify);
    expect(install.slice(verify, extract)).toMatch(/remove_file\(&part\)[\s\S]*return Err\(e\)/);
  });

  it('only asks NuGet for the newest version when `latest` was requested', () => {
    expect(install).toMatch(/choose_roslyn_version\(latest, if latest \{ newest_roslyn_on_nuget\(\) \} else \{ None \}\)/);
    expect(install).not.toMatch(/resolve_roslyn_version/);
    expect(pin).toMatch(/Some\(v\) if latest_requested => v/);
  });

  it('the Rust tests cover a wrong hash and are part of the crate', () => {
    expect(pin).toMatch(/fn a_wrong_hash_is_rejected/);
    expect(pin).toMatch(/fn a_tampered_package_with_the_pinned_version_is_refused/);
    expect(read('src-tauri/src/lib.rs')).toMatch(/^mod lsp_pin;/m);
    expect(read('src-tauri/Cargo.toml')).toMatch(/^sha2 = /m);
    expect(read('src-tauri/Cargo.lock')).toMatch(/name = "kekenik-code"\r?\nversion = "[^"]*"\r?\ndependencies = \[[^\]]*"sha2",/);
  });

  it('the host receives `latest` only when it is asked for, and the pinned install is the default', async () => {
    const calls: Record<string, unknown>[] = [];
    const platform = {
      lsp: { provisioner: { install: vi.fn(async (_id: string, o: Record<string, unknown>) => (calls.push(o), { serverId: 'roslyn', state: 'ready', path: '/x.dll', receivedBytes: 0, totalBytes: 0, message: '' })) } },
    } as unknown as Platform;
    await installServer(platform, 'roslyn');
    await installServer(platform, 'roslyn', { force: true, latest: true });
    expect(calls[0].latest).toBeFalsy();
    expect(calls[1]).toMatchObject({ force: true, latest: true });
    expect(read('src/platform/tauri/lsp.ts')).toMatch(/latest: o\.latest \?\? false/);
  });
});
