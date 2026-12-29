import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/** I-01: the Rust tests in src-tauri must run in CI, on Windows (ConPTY, Job Objects, Win32 paths). */
interface Step {
  name?: string;
  run?: string;
  'working-directory'?: string;
  'continue-on-error'?: boolean;
}
interface Job {
  'runs-on'?: string;
  'continue-on-error'?: unknown;
  steps?: Step[];
}

const workflow = parse(fs.readFileSync(path.resolve(__dirname, '../.github/workflows/ci-check.yml'), 'utf8')) as {
  jobs: Record<string, Job>;
};

/** A real `cargo test` run, not the `--no-run` compile-only pass. */
const runsTests = (s: Step) => /^\s*cargo test\b(?!.*--no-run)/m.test(s.run ?? '');
const job = Object.values(workflow.jobs).find((j) => j['runs-on']?.startsWith('windows') && j.steps?.some(runsTests));
const steps = job?.steps ?? [];

describe('ci-check runs the Rust tests', () => {
  it('has a blocking Windows job that runs `cargo test` in src-tauri', () => {
    expect(job).toBeDefined();
    expect(job!['continue-on-error']).toBeUndefined();
    const test = steps.find(runsTests)!;
    expect(test['working-directory']).toBe('src-tauri');
    expect(test['continue-on-error']).toBeUndefined();
  });

  it('creates a placeholder frontendDist before the first cargo compile (tauri::generate_context!)', () => {
    const dist = steps.findIndex((s) => s.run?.includes('dist/index.html'));
    const cargo = steps.findIndex((s) => /\bcargo (test|clippy|build|check)\b/.test(s.run ?? ''));
    expect(dist).toBeGreaterThanOrEqual(0);
    expect(dist).toBeLessThan(cargo);
  });

  it('runs clippy, for now without failing the build', () => {
    const clippy = steps.find((s) => /\bcargo clippy\b/.test(s.run ?? ''));
    expect(clippy).toBeDefined();
    expect(clippy!['working-directory']).toBe('src-tauri');
    expect(clippy!['continue-on-error']).toBe(true);
  });
});
