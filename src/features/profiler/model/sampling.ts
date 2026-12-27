import type { Session } from '../host/protocol';

/**
 * Did the recording sample call stacks? Without samples (Memory profile) the CPU and freeze views have nothing to say,
 * and an empty answer must not read as "no problem". A session without a provider list is judged by its profile.
 */
export function stacksSampled(session: Pick<Session, 'profile' | 'providers'>): boolean {
  if (!session.providers?.length) return session.profile !== 'memory';
  return session.providers.some((p) => p.startsWith('Microsoft-DotNETCore-SampleProfiler:'));
}
