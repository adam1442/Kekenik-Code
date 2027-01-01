import { executeAction } from '@/actions/registry';
import { useSettingsDialog } from '@/features/settings/dialogStore';
import { useSetting } from '@/features/settings/api';
import { StatusText } from '@/shell/StatusBar';
import { showContextMenu } from '@/ui/menuStore';
import { useSmartStatus } from './statusStore';

const NOTES = {
  timeout: { short: 'no suggestion: timeout', long: 'The local model did not answer within the time limit. Less code is sent next time.' },
  loading: { short: 'model loading…', long: 'The local model is still being loaded.' },
  error: { short: 'no suggestion: model error', long: 'The local model request failed. See data/logs/llama-server.log.' },
  off: { short: 'model off', long: 'The local model is switched off.' },
  paused: { short: 'model paused (power save)', long: 'Power Save Mode pauses the local model.' },
} as const;

/** Status bar indicator: off / starting / on / error. Click for the menu. */
export function SmartStatusWidget() {
  const enabled = useSetting<boolean>('smart.enabled');
  const st = useSmartStatus((s) => s.state);
  const msg = useSmartStatus((s) => s.message);
  const model = useSetting<string>('ai.local.model');
  const modelOn = useSetting<boolean>('ai.local.enabled');
  const powerSave = useSetting<boolean>('system.powerSave');
  const policy = useSetting<string>('ai.local.powerSave');
  const last = useSmartStatus((s) => s.modelNote);
  // Only once a model has been chosen: users who never set one up are not told that it is off.
  const note = !enabled || !model ? null : !modelOn ? NOTES.off : powerSave && policy !== 'allow' ? NOTES.paused : last ? NOTES[last] : null;
  const scan = useSmartStatus((s) => s.index);
  const cancel = useSmartStatus((s) => s.cancelIndex);
  const busy = enabled && (scan?.phase === 'waiting' || scan?.phase === 'scanning');
  const progress = !enabled || !scan ? null : scan.phase === 'scanning' ? `indexing ${scan.total ? `${scan.done}/${scan.total}` : '…'}` : scan.phase === 'limit' ? 'index partial' : null;
  const label = !enabled ? 'Smart: off' : st === 'error' ? 'Smart: error' : st === 'starting' ? 'Smart: …' : 'Smart: on';
  const tip = !enabled ? 'Smart Completion is off' : st === 'error' ? msg ?? 'Smart Completion failed to start' : 'Smart Completion: ranking by your habits and learning your coding style';
  return (
    <StatusText
      tooltip={[tip, note?.long, enabled ? scan?.note : null].filter(Boolean).join('. ')}
      onClick={(e) => showContextMenu(e, [
        { id: 'toggle', label: enabled ? 'Turn Smart Completion Off' : 'Turn Smart Completion On', run: () => void executeAction('smart.toggle') },
        ...(busy && cancel ? [{ id: 'cancelIndex', label: 'Stop Indexing', run: () => cancel() }] : []),
        { id: 'settings', label: 'Smart Completion Settings…', run: () => useSettingsDialog.getState().show(['Editor', 'Smart Completion']) },
      ])}
    >
      <span className={`dot ${enabled && st === 'on' ? 'dot-ok' : st === 'error' && enabled ? 'dot-error' : 'dot-idle'}`} /> {label}{progress ? ` · ${progress}` : ''}{note ? ` · ${note.short}` : ''}
    </StatusText>
  );
}
