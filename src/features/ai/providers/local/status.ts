import type { AiLocalStatus, AiProgress, AiServerStatus } from './backend';

export type Overall = 'unavailable' | 'not-installed' | 'downloading' | 'ready' | 'starting' | 'running' | 'error';

export interface OverallInput {
  status: AiLocalStatus | null;
  progress: Record<string, AiProgress>;
  server: AiServerStatus | null;
  /** `ai.local.model` */
  selected: string;
  /** Files present in data/models (`LocalModelFile.file`). */
  presentFiles: readonly string[];
}

/** The single state shown at the top of the panel. */
export function overallState(i: OverallInput): { state: Overall; label: string } {
  const s = i.status;
  if (!s) return { state: 'unavailable', label: 'Not available' };
  if (!s.allowed) return { state: 'unavailable', label: 'Disabled' };
  const sv = i.server ?? s.server;
  if (sv.state === 'failed') return { state: 'error', label: 'Error' };
  if (sv.state === 'ready') return { state: 'running', label: 'Running' };
  if (sv.state === 'starting' || sv.state === 'restarting') return { state: 'starting', label: 'Starting' };
  const busy = Object.values(i.progress).some((p) => p.state === 'downloading' || p.state === 'verifying' || p.state === 'extracting');
  if (busy) return { state: 'downloading', label: 'Downloading' };
  if (!s.engine.installed) return { state: 'not-installed', label: 'Engine not installed' };
  if (!i.selected || !i.presentFiles.includes(i.selected)) return { state: 'not-installed', label: i.selected ? 'Model file missing' : 'No model selected' };
  return { state: 'ready', label: 'Ready (starts when needed)' };
}

/** Download progress in percent (0 when the size is unknown). */
export const percent = (p: AiProgress): number => (p.totalBytes > 0 ? Math.min(100, Math.floor((p.receivedBytes / p.totalBytes) * 100)) : 0);
