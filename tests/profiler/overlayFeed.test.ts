// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { profilerHost, ProfilerError } from '@/features/profiler/host/client';
import type { Session } from '@/features/profiler/host/protocol';
import { ensureOverlayFeed, loadOverlay } from '@/features/profiler/ide/overlayFeed';
import * as paths from '@/features/profiler/session/paths';
import { feedControl, useOverlay } from '@/features/profiler/ide/overlayStore';
import { useWorkspace } from '@/state/workspace.store';

const key = (root: string): string => `kekenik.profiler.ignored:${root}`;
const data = { sessionId: 's', title: '', recordedEndMs: 0, lostEvents: 0, files: {}, explorer: {}, findings: [] };

beforeEach(() => { localStorage.clear(); useWorkspace.setState({ root: 'C:/a' }); });
afterEach(() => feedControl.stop?.());

describe('the ignore list of the overlay feed follows the folder (N-07)', () => {
  it('reloads it, keeps the two projects apart and drops the old overlay', () => {
    localStorage.setItem(key('C:/a'), '["cpu-a"]');
    localStorage.setItem(key('C:/b'), '["gc-b"]');
    ensureOverlayFeed();
    expect(useOverlay.getState().ignored).toEqual(['cpu-a']);
    useOverlay.getState().setData(data);

    useWorkspace.setState({ root: 'C:/b' });
    expect(useOverlay.getState().ignored).toEqual(['gc-b']);
    expect(useOverlay.getState().data).toBeNull();
    useOverlay.getState().ignore('lock-b');
    expect(localStorage.getItem(key('C:/a'))).toBe('["cpu-a"]');
    expect(localStorage.getItem(key('C:/b'))).toBe('["gc-b","lock-b"]');

    useWorkspace.setState({ root: 'C:/c' });
    expect(useOverlay.getState().ignored).toEqual([]);
  });
});

describe('the overlay does not start analyses by itself (N-08)', () => {
  const session = (state: Session['state']) => ({ sessionId: `s-${state}`, state, createdUtc: '', durationMs: 1, title: '', lostEvents: 0 }) as Session;
  beforeEach(() => { vi.useFakeTimers(); vi.spyOn(paths, 'getPaths').mockResolvedValue({ sessionsDir: 'd', workspaceKey: 'w' }); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

  it('asks the host nothing for a session that was never analysed', async () => {
    const request = vi.spyOn(profilerHost, 'request');
    await loadOverlay(session('saved'));
    await loadOverlay(session('incomplete'));
    expect(request).not.toHaveBeenCalled();
  });

  it('never lets the host build: a stale analysis is skipped and loaded after the user opened it', async () => {
    const request = vi.spyOn(profilerHost, 'request').mockRejectedValue(new ProfilerError('E_NOT_ANALYZED', 'old cache'));
    const { useSessions } = await import('@/features/profiler/store/sessionsStore');
    ensureOverlayFeed();
    useSessions.getState().select(session('analyzed'));
    await vi.advanceTimersByTimeAsync(400);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![1]).toMatchObject({ cachedOnly: true });
    await vi.advanceTimersByTimeAsync(5000);
    expect(request).toHaveBeenCalledTimes(1); // no retry: only a user request can change the answer
    (profilerHost as unknown as { dispatch(e: string, d: unknown): void }).dispatch('client.analyzed', 's-analyzed');
    await vi.advanceTimersByTimeAsync(400);
    expect(request).toHaveBeenCalledTimes(2);
    useSessions.getState().select(null);
  });

  it('asks in the background for an analysed one and tries again after giving way', async () => {
    const request = vi.spyOn(profilerHost, 'request').mockRejectedValue(new ProfilerError('E_CANCELLED', 'busy'));
    await loadOverlay(session('analyzed'));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![2]).toMatchObject({ background: true });
    await vi.advanceTimersByTimeAsync(1600);
    expect(request).toHaveBeenCalledTimes(2);
    await loadOverlay(null);
    await vi.advanceTimersByTimeAsync(5000);
    expect(request).toHaveBeenCalledTimes(2);
  });
});
