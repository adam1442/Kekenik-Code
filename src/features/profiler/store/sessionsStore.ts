import { create } from 'zustand';
import { useWorkspace } from '@/state/workspace.store';
import type { ProfilerHostClient } from '../host/client';
import type { EvictedSession, Session } from '../host/protocol';
import { describeError, type FriendlyError } from '../model/errors';
import type { Paths } from '../session/recorder';

export interface SessionsStore {
  list: Session[];
  total: number;
  /** Disk use of all workspaces as the host measured it; null until listed (or with an older host). */
  usedBytes: number | null;
  loading: boolean;
  error: FriendlyError | null;
  /** The session shown by the views. */
  selected: Session | null;
  select(s: Session | null): void;
}

export const useSessions = create<SessionsStore>((set) => ({
  list: [], total: 0, usedBytes: null, loading: false, error: null, selected: null,
  select: (selected) => set({ selected }),
}));

// The recordings of another folder must neither stay listed nor stay open after a switch.
useWorkspace.subscribe((s, p) => {
  if (s.root !== p.root) useSessions.setState({ list: [], total: 0, usedBytes: null, loading: false, error: null, selected: null });
});

type Client = Pick<ProfilerHostClient, 'request'>;
const PAGE = 100;

/** List / delete through the host. Newest first. */
export const sessionsApi = {
  /** Selects a recording that just finished, unless the user has moved to another folder meanwhile. */
  async showFinished(session: Session, recordedIn: Paths, paths: () => Promise<Paths>): Promise<boolean> {
    const here = await paths().catch(() => null);
    if (here?.workspaceKey !== recordedIn.workspaceKey) return false;
    useSessions.getState().select(session);
    return true;
  },

  async refresh(client: Client, paths: () => Promise<Paths>): Promise<void> {
    const root = useWorkspace.getState().root;
    useSessions.setState({ loading: true, error: null });
    try {
      const p = await paths();
      const r = await client.request('session.list', { ...p, offset: 0, limit: PAGE });
      if (useWorkspace.getState().root !== root) return; // the answer belongs to the folder that was left
      const list = r.sessions.slice().sort((a, b) => b.createdUtc.localeCompare(a.createdUtc));
      useSessions.setState((s) => ({ list, total: r.total, usedBytes: r.usedBytes ?? null, selected: s.selected ? list.find((x) => x.sessionId === s.selected!.sessionId) ?? s.selected : s.selected }));
    } catch (e) {
      if (useWorkspace.getState().root === root) useSessions.setState({ error: describeError(e) });
    } finally {
      if (useWorkspace.getState().root === root) useSessions.setState({ loading: false });
    }
  },

  /** The next page of older recordings. A later `refresh` starts again from the first page. */
  async more(client: Client, paths: () => Promise<Paths>): Promise<void> {
    if (useSessions.getState().loading) return;
    const root = useWorkspace.getState().root;
    useSessions.setState({ loading: true, error: null });
    try {
      const p = await paths();
      const r = await client.request('session.list', { ...p, offset: useSessions.getState().list.length, limit: PAGE });
      if (useWorkspace.getState().root !== root) return;
      // A recording made since the first page shifts the offsets: skip what is listed already.
      useSessions.setState((s) => ({ list: [...s.list, ...r.sessions.filter((x) => !s.list.some((y) => y.sessionId === x.sessionId))], total: r.total, usedBytes: r.usedBytes ?? null }));
    } catch (e) {
      if (useWorkspace.getState().root === root) useSessions.setState({ error: describeError(e) });
    } finally {
      if (useWorkspace.getState().root === root) useSessions.setState({ loading: false });
    }
  },

  async pin(client: Client, paths: () => Promise<Paths>, sessionId: string, pinned: boolean): Promise<void> {
    try {
      const p = await paths();
      await client.request('session.pin', { sessionId, sessionsDir: p.sessionsDir, workspaceKey: p.workspaceKey, pinned });
      const set = (x: Session): Session => (x.sessionId === sessionId ? { ...x, pinned } : x);
      useSessions.setState((s) => ({ list: s.list.map(set), selected: s.selected ? set(s.selected) : null }));
    } catch (e) {
      useSessions.setState({ error: describeError(e) });
    }
  },

  /** Takes recordings the host deleted out of the list. Quick snapshots are not listed here, only counted. */
  forget(evicted: readonly EvictedSession[]): void {
    const ids = new Set(evicted.map((e) => e.id));
    const freed = evicted.reduce((n, e) => n + e.bytes, 0);
    useSessions.setState((s) => {
      const list = s.list.filter((x) => !ids.has(x.sessionId));
      return {
        list,
        total: Math.max(0, s.total - (s.list.length - list.length)),
        usedBytes: s.usedBytes === null ? null : Math.max(0, s.usedBytes - freed),
        selected: s.selected && ids.has(s.selected.sessionId) ? null : s.selected,
      };
    });
  },

  async remove(client: Client, paths: () => Promise<Paths>, sessionId: string): Promise<void> {
    try {
      const p = await paths();
      await client.request('session.delete', { sessionId, sessionsDir: p.sessionsDir, workspaceKey: p.workspaceKey });
      useSessions.setState((s) => ({ list: s.list.filter((x) => x.sessionId !== sessionId), total: Math.max(0, s.total - 1), selected: s.selected?.sessionId === sessionId ? null : s.selected }));
      await sessionsApi.refresh(client, paths); // the disk use changed
    } catch (e) {
      useSessions.setState({ error: describeError(e) });
    }
  },
};
