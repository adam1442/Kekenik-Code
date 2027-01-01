import { describe, expect, it } from 'vitest';
import { CrashGuard, GUARD_FILE, type CleanMarks } from '../index/crashGuard';
import { SmartStorage } from '../storage';
import { memFs } from './memfs';

const marks = (): CleanMarks => { let v: string | null = null; return { get: () => v, set: (x) => { v = x; } }; };
const make = () => { const fs = memFs(); return { fs, store: new SmartStorage(fs, '/data'), marks: marks() }; };

describe('crash-loop guard of the project scan', () => {
  it('a scan that never ended is reported once at the next start', async () => {
    const e = make();
    await new CrashGuard(e.store, e.marks).begin(); // the "app" dies here
    expect(e.fs.files.has(`/data/${GUARD_FILE}`)).toBe(true);
    const next = new CrashGuard(e.store, e.marks);
    expect(await next.crashedLastTime()).toBe(true);
    expect(await next.crashedLastTime()).toBe(false); // consumed: switching the option on again scans again
  });
  it('a finished scan leaves no flag', async () => {
    const e = make();
    const g = new CrashGuard(e.store, e.marks);
    void g.begin();
    await g.finish();
    expect(await new CrashGuard(e.store, e.marks).crashedLastTime()).toBe(false);
  });
  it('closing the app normally in the middle of a scan is not a crash', async () => {
    const e = make();
    const target = new EventTarget();
    Object.assign(globalThis, { window: target });
    try {
      await new CrashGuard(e.store, e.marks).begin();
      target.dispatchEvent(new Event('kekenik:clean-exit'));
    } finally { delete (globalThis as { window?: unknown }).window; }
    expect(await new CrashGuard(e.store, e.marks).crashedLastTime()).toBe(false);
  });
  it('a half-written flag counts as a crash; a clean mark of an older run does not hide a new one', async () => {
    const e = make();
    e.fs.files.set(`/data/${GUARD_FILE}`, new TextEncoder().encode('{"sch'));
    expect(await new CrashGuard(e.store, e.marks).crashedLastTime()).toBe(true);
    e.marks.set('old-run');
    await new CrashGuard(e.store, e.marks).begin();
    expect(await new CrashGuard(e.store, e.marks).crashedLastTime()).toBe(true);
  });
});
