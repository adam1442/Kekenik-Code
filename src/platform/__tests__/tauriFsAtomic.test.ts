/** M-03: writes through the native filesystem are atomic (temp file + rename) unless a caller explicitly opts out. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileSystemService } from '../types';

const calls = vi.hoisted(() => [] as { cmd: string; body: unknown; headers: Record<string, string> }[]);

vi.mock('../tauri/core', async () => {
  const actual = await vi.importActual<typeof import('../tauri/core')>('../tauri/core');
  return {
    ...actual,
    invoke: async (cmd: string, body?: unknown, opts?: { headers?: Record<string, string> }) => {
      calls.push({ cmd, body, headers: opts?.headers ?? {} });
    },
  };
});

import { writeText } from '../fsUtils';
import { TauriFs } from '../tauri/fs';

const bytes = new Uint8Array([1, 2, 3]);
const last = (): { atomic: string; path: string } => {
  const c = calls[calls.length - 1];
  return { atomic: c.headers.atomic, path: decodeURIComponent(c.headers.path) };
};

beforeEach(() => { calls.length = 0; });

describe('TauriFs.writeBytes (M-03)', () => {
  it('is atomic by default', async () => {
    await new TauriFs().writeBytes('/w/A.csproj', bytes);
    expect(last()).toEqual({ atomic: '1', path: '/w/A.csproj' });
    await new TauriFs().writeBytes('/w/A.csproj', bytes, {});
    expect(last().atomic).toBe('1');
  });

  it('stays atomic when asked and is non-atomic only for an explicit atomic:false', async () => {
    await new TauriFs().writeBytes('/w/A.csproj', bytes, { atomic: true });
    expect(last().atomic).toBe('1');
    await new TauriFs().writeBytes('/w/tmp.bin', bytes, { atomic: false });
    expect(last().atomic).toBe('0');
  });

  it('writeText (used for .csproj/.sln/Resx edits) is atomic by default and can opt out', async () => {
    const fs: FileSystemService = new TauriFs();
    await writeText(fs, '/w/App.sln', 'x');
    expect(last().atomic).toBe('1');
    await writeText(fs, '/w/scratch/Program.cs', 'x', { atomic: false });
    expect(last().atomic).toBe('0');
  });
});
