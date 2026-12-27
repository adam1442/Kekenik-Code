// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ensureOverlayFeed } from '@/features/profiler/ide/overlayFeed';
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
