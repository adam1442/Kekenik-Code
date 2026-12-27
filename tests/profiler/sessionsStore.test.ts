import { beforeEach, describe, expect, it } from 'vitest';
import type { Session } from '@/features/profiler/host/protocol';
import { sessionsApi, useSessions } from '@/features/profiler/store/sessionsStore';
import { useWorkspace } from '@/state/workspace.store';

const session = (id: string): Session => ({ sessionId: id, createdUtc: id }) as Session;
const paths = async () => ({ sessionsDir: 'd', workspaceKey: 'w' });
const client = (pages: Session[][], total: number) => {
  const offsets: number[] = [];
  return { offsets, client: { request: async (_t: string, p: { offset: number }) => { offsets.push(p.offset); return { total, sessions: pages.shift() ?? [] }; } } as never };
};

beforeEach(() => { useWorkspace.setState({ root: 'C:/a' }); useSessions.setState({ list: [], total: 0, loading: false, error: null, selected: null }); });

describe('the recordings list (N-10)', () => {
  it('forgets the selected recording of the folder that was left', async () => {
    await sessionsApi.refresh(client([[session('old')]], 1).client, paths);
    useSessions.getState().select(session('old'));
    useWorkspace.setState({ root: 'C:/b' });
    await sessionsApi.refresh(client([[session('new')]], 1).client, paths);
    expect(useSessions.getState().selected).toBeNull();
    expect(useSessions.getState().list.map((s) => s.sessionId)).toEqual(['new']);
  });

  it('drops a list that arrives after the switch', async () => {
    const running = sessionsApi.refresh(client([[session('old')]], 1).client, paths);
    useWorkspace.setState({ root: 'C:/b' });
    await running;
    expect(useSessions.getState()).toMatchObject({ list: [], loading: false });
  });

  it('adds the next page without repeating a shifted row', async () => {
    const c = client([[session('3'), session('2')], [session('2'), session('1')]], 3);
    await sessionsApi.refresh(c.client, paths);
    await sessionsApi.more(c.client, paths);
    expect(c.offsets).toEqual([0, 2]);
    expect(useSessions.getState().list.map((s) => s.sessionId)).toEqual(['3', '2', '1']);
  });
});

describe('a recording that finishes after a folder switch (N-10)', () => {
  it('is selected only in the folder it was recorded in', async () => {
    const other = async () => ({ sessionsDir: 'd', workspaceKey: 'other' });
    expect(await sessionsApi.showFinished(session('a'), { sessionsDir: 'd', workspaceKey: 'w' }, other)).toBe(false);
    expect(useSessions.getState().selected).toBeNull();
    expect(await sessionsApi.showFinished(session('a'), { sessionsDir: 'd', workspaceKey: 'w' }, paths)).toBe(true);
    expect(useSessions.getState().selected?.sessionId).toBe('a');
  });
});
