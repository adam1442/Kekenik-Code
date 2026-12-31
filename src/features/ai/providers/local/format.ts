/** Small pure helpers for the settings panel. */

export const formatBytes = (n: number): string => {
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(2)} GB`;
  if (n >= 1 << 20) return `${Math.round(n / (1 << 20))} MB`;
  return `${Math.max(0, Math.round(n / 1024))} KB`;
};

export const formatMs = (ms: number): string => (ms >= 10_000 ? `${(ms / 1000).toFixed(0)} s` : ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms)} ms`);

export const formatRate = (bytesPerSec: number): string => (bytesPerSec > 0 ? `${formatBytes(bytesPerSec)}/s` : '—');

/** Remaining time of a download, or '' when unknown. */
export const formatEta = (remainingBytes: number, bytesPerSec: number): string => {
  if (!(bytesPerSec > 0) || remainingBytes <= 0) return '';
  const s = Math.round(remainingBytes / bytesPerSec);
  return s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left` : s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s left` : `${s} s left`;
};

/**
 * Download speed over a sliding window (default 5 s) so that the number neither jumps with every progress event nor lags behind.
 * `now` is injected so tests do not need timers.
 */
export class SpeedMeter {
  private samples: { t: number; bytes: number }[] = [];
  constructor(private readonly windowMs = 5000) {}
  /** Adds a sample (total bytes received so far) and returns bytes per second. A counter that goes backwards (resume, restart) resets the window. */
  push(bytes: number, now: number): number {
    const last = this.samples[this.samples.length - 1];
    if (last && bytes < last.bytes) this.samples = [];
    this.samples.push({ t: now, bytes });
    while (this.samples.length > 2 && now - this.samples[0].t > this.windowMs) this.samples.shift();
    return this.rate();
  }
  rate(): number {
    if (this.samples.length < 2) return 0;
    const a = this.samples[0];
    const b = this.samples[this.samples.length - 1];
    const dt = (b.t - a.t) / 1000;
    return dt > 0 ? Math.max(0, (b.bytes - a.bytes) / dt) : 0;
  }
}
