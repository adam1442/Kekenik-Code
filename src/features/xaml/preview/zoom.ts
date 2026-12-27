/** XP-20: one Zoom In / Zoom Out for the toolbar and the keyboard, starting from the zoom that is on screen (also in Fit mode). */
import type { SessionManager } from './manager';
import { getSession, sessionKey, usePreviewSessions, type SessionStore } from './sessions';
import { baseSize, stageSizes, stepZoom, viewGeometry, zoomAroundCentre } from './viewMath';

export function zoomStepView(manager: Pick<SessionManager, 'setPan' | 'setView'>, path: string, dir: 1 | -1, reg: SessionStore = usePreviewSessions): void {
  const key = sessionKey(path);
  const s = getSession(key, reg);
  if (!s) return;
  // No mounted canvas (never the case for the shortcuts): step from the stored zoom.
  const box = stageSizes.get(key);
  const g = box && s.image ? viewGeometry(box, baseSize(s.image), s) : null;
  const zoom = stepZoom(g?.z ?? (s.zoomMode === '200' ? 2 : s.zoomMode === '100' ? 1 : s.zoom), dir);
  if (g && box) {
    const pan = zoomAroundCentre(g, box, zoom);
    manager.setPan(path, pan.panX, pan.panY);
  }
  manager.setView(path, { zoomMode: 'custom', zoom });
}
