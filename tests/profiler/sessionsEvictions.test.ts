import { beforeEach, describe, expect, it } from 'vitest';
import type { Session } from '@/features/profiler/host/protocol';
import { quotaSummary } from '@/features/profiler/model/quota';
import { watchEvictions } from '@/features/profiler/session/evictions';
import { sessionsApi, useSessions } from '@/features/profiler/store/sessionsStore';
import { useNotifications } from '@/state/notifications.store';
import { useWorkspace } from '@/state/workspace.store';

const session = (id: string): Session => ({ sessionId: id, createdUtc: id, fileBytes: 10 }) as Session;
const paths = async () => ({ sessionsDir: 'd', workspaceKey: 'w' });

beforeEach(() => {
  useWorkspace.setState({ root: 'C:/a' });
  useSessions.setState({ list: [session('2'), session('1')], total: 2, usedBytes: 5000, loading: false, error: null, selected: session('1') });
  useNotifications.setState({ items: [], history: [] });
});

describe('quota evictions and pins (P-19)', () => {
  it('says what was deleted and drops it from the list and the selection', () => {
    let emit: (d: unknown) => void = () => {};
    watchEvictions({ on: (name, cb) => { expect(name).toBe('sessions.evicted'); emit = cb; return () => {}; } });

    emit({ sessions: [{ id: '1', kind: 'session', title: 'Baseline', workspaceKey: 'w', createdUtc: '1', bytes: 3000 }] });

    expect(useSessions.getState()).toMatchObject({ total: 1, usedBytes: 2000, selected: null });
    expect(useSessions.getState().list.map((s) => s.sessionId)).toEqual(['2']);
    const [n] = useNotifications.getState().items;
    expect(n).toMatchObject({ kind: 'warning', timeoutMs: 0 });
    expect(n.message).toContain('Baseline');
  });

  it('pins through the host and marks the listed and the open recording', async () => {
    const sent: unknown[] = [];
    await sessionsApi.pin({ request: async (type: string, p: unknown) => { sent.push([type, p]); return {}; } } as never, paths, '1', true);
    expect(sent).toEqual([['session.pin', { sessionId: '1', sessionsDir: 'd', workspaceKey: 'w', pinned: true }]]);
    expect(useSessions.getState().list.map((s) => !!s.pinned)).toEqual([false, true]);
    expect(useSessions.getState().selected?.pinned).toBe(true);
  });

  it('shows the disk use the host measured, not only the listed traces', () => {
    expect(quotaSummary([session('1')], 1, 2 * 1024 * 1024)).toMatchObject({ usedBytes: 2 * 1024 * 1024, tone: 'bad' });
    expect(quotaSummary([session('1')], 1).usedBytes).toBe(10);
  });
});
