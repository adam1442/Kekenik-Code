import { useLayout } from '@/state/layout.store';
import { notify } from '@/state/notifications.store';
import type { ProfilerHostClient } from '../host/client';
import type { SessionsEvictedEvent } from '../host/protocol';
import { sessionsApi } from '../store/sessionsStore';
import { useProfilerUi } from '../store/uiStore';
import { UI } from '../strings.ui';
import { formatMB } from '../ui/kit/chartMath';

/** The disk quota deleted something: drop it from the list and tell the user what and why. */
export function watchEvictions(client: Pick<ProfilerHostClient, 'on'>): () => void {
  return client.on('sessions.evicted', (data) => {
    const { sessions } = data as SessionsEvictedEvent;
    if (!sessions?.length) return;
    sessionsApi.forget(sessions);
    const names = sessions.slice(0, 3).map((s) => s.title || s.id).join(', ');
    notify({
      kind: 'warning',
      title: UI.notify.evictedTitle(sessions.length),
      message: UI.notify.evictedMessage(names, sessions.length - 3, formatMB(sessions.reduce((n, s) => n + s.bytes, 0))),
      timeoutMs: 0, // data is gone: it stays until the user has seen it
      actions: [{ label: UI.notify.openSessions, run: () => { useProfilerUi.getState().setView('sessions'); useLayout.getState().showToolWindow('profiler'); } }],
    });
  });
}
