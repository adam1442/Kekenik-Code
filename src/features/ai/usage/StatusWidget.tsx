/** Status bar: the model that answered last, what is left of its quota and how it was reached. Empty until the AI is used. */
import { openSettings } from '@/features/settings/dialogStore';
import { useSettings } from '@/state/settings.store';
import { aiEnabled } from '../general';
import { useAiStatus } from './status';

export function AiStatusWidget() {
  const status = useAiStatus((s) => s.status);
  const on = useSettings((s) => aiEnabled(s.values));
  if (!status || !on) return null;
  const time = new Date(status.at).toLocaleTimeString();
  return (
    <button
      type="button"
      className="ai-status"
      style={{ background: 'none', border: 0, padding: '0 6px', font: 'inherit', cursor: 'pointer', color: status.near ? 'var(--warn)' : 'inherit' }}
      title={`${status.model}\n${status.quota}\nRoute: ${status.route}\nAs of ${time}. Click for usage.`}
      aria-label={`AI: ${status.model}, ${status.quota}, ${status.route}${status.near ? ', near the limit' : ''}`}
      onClick={() => openSettings('AI ▸ Usage')}
    >
      {status.near ? '⚠ ' : ''}AI: {status.model.length > 34 ? `${status.model.slice(0, 33)}…` : status.model} · {status.quota.split(' (')[0]} · {status.route}
    </button>
  );
}
