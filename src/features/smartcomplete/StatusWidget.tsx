import { executeAction } from '@/actions/registry';
import { useSettingsDialog } from '@/features/settings/dialogStore';
import { useSetting } from '@/features/settings/api';
import { StatusText } from '@/shell/StatusBar';
import { showContextMenu } from '@/ui/menuStore';
import { useSmartStatus } from './statusStore';

/** Status bar indicator: off / starting / on / error. Click for the menu. */
export function SmartStatusWidget() {
  const enabled = useSetting<boolean>('smart.enabled');
  const st = useSmartStatus((s) => s.state);
  const msg = useSmartStatus((s) => s.message);
  const label = !enabled ? 'Smart: off' : st === 'error' ? 'Smart: error' : st === 'starting' ? 'Smart: …' : 'Smart: on';
  const tip = !enabled ? 'Smart Completion is off' : st === 'error' ? msg ?? 'Smart Completion failed to start' : 'Smart Completion: ranking by your habits and learning your coding style';
  return (
    <StatusText
      tooltip={tip}
      onClick={(e) => showContextMenu(e, [
        { id: 'toggle', label: enabled ? 'Turn Smart Completion Off' : 'Turn Smart Completion On', run: () => void executeAction('smart.toggle') },
        { id: 'settings', label: 'Smart Completion Settings…', run: () => useSettingsDialog.getState().show(['Editor', 'Smart Completion']) },
      ])}
    >
      <span className={`dot ${enabled && st === 'on' ? 'dot-ok' : st === 'error' && enabled ? 'dot-error' : 'dot-idle'}`} /> {label}
    </StatusText>
  );
}
