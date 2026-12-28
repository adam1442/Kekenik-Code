import { useEffect, useState } from 'react';
import { executeAction } from '@/actions/registry';
import { platform, platformReady } from '@/app/services';
import { notify } from '@/state/notifications.store';
import { useWorkspace } from '@/state/workspace.store';
import { IconButton } from '@/ui/IconButton';
import { menuHeader, menuSeparator, showMenuBelow, type MenuItem } from '@/ui/menuStore';
import { UiIcon } from '@/ui/icons/UiIcon';
import { badgeFor, ProjectBadge } from '@/ui/ProjectBadge';
import { useRecentWorkspaces } from '@/state/recentWorkspaces.store';
import { switchWorkspace } from '@/features/project/workspaceOpen';

export { badgeFor };

/** Number of recent projects offered in the project dropdown. */
export const PROJECT_MENU_RECENTS = 5;

export function ProjectWidget() {
  const name = useWorkspace((s) => s.name);
  const hasRoot = useWorkspace((s) => s.kind !== 'none');
  const badge = badgeFor(name || 'KC');
  return (
    <button
      className="widget"
      aria-haspopup="menu"
      onClick={(e) => {
        const { root, entryFile } = useWorkspace.getState();
        const current = entryFile ?? root;
        const recents = useRecentWorkspaces.getState().items.filter((i) => i.path !== current).slice(0, PROJECT_MENU_RECENTS);
        const items: MenuItem[] = [];
        if (recents.length > 0) {
          items.push(menuHeader('recent-h', 'Recent Projects'));
          for (const r of recents) items.push({ id: `recent:${r.path}`, label: r.name, badge: badgeFor(r.name), run: () => void switchWorkspace(r.path) });
          items.push(menuSeparator('recent-s'));
        }
        items.push(
          { id: 'folder', label: 'Open Folder…', run: () => void executeAction('workspace.openFolder', undefined, 'toolbar') },
          menuSeparator('s'),
          { id: 'close', label: 'Close Project', disabled: !hasRoot, run: () => void executeAction('workspace.close', undefined, 'toolbar') },
        );
        showMenuBelow(e.currentTarget, items, { dynamic: true, filter: false });
      }}
    >
      <ProjectBadge name={name || 'KC'} badge={badge} />
      <span className="widget-label">{name || 'No project'}</span>
      <UiIcon name="chevron-down" size={14} />
    </button>
  );
}

/** The real VCS widget lives in features/git (agent 6). */
export { VcsWidget } from '@/features/git/ui/VcsWidget';

/** The real Run widget lives in features/run (agent 5). */
export { RunWidget } from '@/features/run/RunWidget';

export function WindowControls() {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    let cancelled = false;
    void platformReady.then(async (p) => {
      if (cancelled) return;
      setMaximized(await p.window.isMaximized());
      off = p.window.onMaximizedChange(setMaximized);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);
  return (
    <div className="winctl-group">
      <button className="winctl" aria-label="Minimize" onClick={() => void platform().window.minimize()}>
        <UiIcon name="minus" size={16} strokeWidth={1.4} />
      </button>
      <button className="winctl" aria-label={maximized ? 'Restore' : 'Maximize'} onClick={() => void platform().window.toggleMaximize()}>
        <UiIcon name={maximized ? 'restore' : 'maximize'} size={14} strokeWidth={1.4} />
      </button>
      <button className="winctl winctl-close" aria-label="Close" onClick={() => void platform().window.close()}>
        <UiIcon name="close" size={16} strokeWidth={1.4} />
      </button>
    </div>
  );
}
