import { useEffect, useRef, useState } from 'react';
import { profilerHost } from '../host/client';
import type { SessionRef } from '../host/cpuQueries';
import { describeError, type FriendlyError } from '../model/errors';
import { useRecording } from '../store/recordingStore';
import { getPaths } from './paths';

/** What the views of a session need from the recording context to resolve symbols. */
export interface SessionFilterContext { userModules: string[] | null; outputDirs: string[] | null }

/**
 * Shared by `CpuProvider` and `RuntimeProvider` (D-03): builds the query client of the open recording (`make`), cancels it
 * when the session changes or the provider unmounts, and reports a failure to resolve the session paths as `error`.
 * `onSession` runs when a session id appears, before the paths are resolved (CPU resets its view state there).
 */
export function useSessionQueries<Q extends { cancel(): void }>(
  sessionId: string | null,
  make: (host: typeof profilerHost, ref: SessionRef, ctx: SessionFilterContext) => Q,
  onSession?: () => void,
): { queries: Q | null; error: FriendlyError | null } {
  const [queries, setQueries] = useState<Q | null>(null);
  const [error, setError] = useState<FriendlyError | null>(null);
  const latest = useRef({ make, onSession });
  latest.current = { make, onSession };

  useEffect(() => {
    setQueries(null);
    setError(null);
    if (!sessionId) return;
    let dead = false;
    let made: Q | null = null;
    latest.current.onSession?.();
    void (async () => {
      try {
        const paths = await getPaths();
        if (dead) return;
        const ctx = useRecording.getState().context;
        made = latest.current.make(profilerHost, { sessionId, ...paths }, { userModules: ctx?.userModules ?? null, outputDirs: ctx?.outputDirs ?? null });
        setQueries(made);
      } catch (e) {
        if (!dead) setError(describeError(e));
      }
    })();
    return () => { dead = true; made?.cancel(); };
  }, [sessionId]);

  return { queries, error };
}
