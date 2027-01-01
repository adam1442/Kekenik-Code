/**
 * Why was nothing suggested? Debug only (`smart.ghostDebug`): in memory, never saved. Only fixed reason codes written in the
 * app's own source are kept — a string that is not a plain code (so: anything that could be the user's text) is dropped.
 */
const CODE = /^[a-z][a-zA-Z-]{0,30}(?:[.:][a-zA-Z-]{1,30}){0,2}$/;
const MAX_LAST = 40;

export class GhostDiagnostics {
  private totals = new Map<string, number>();
  private current: string[] = [];
  /** A new request: the "last request" list starts again, totals stay. */
  begin(): void { this.current = []; }
  note(source: string, code: string): void {
    const k = `${source}:${code}`;
    if (!CODE.test(k)) return;
    this.totals.set(k, (this.totals.get(k) ?? 0) + 1);
    if (this.current.length < MAX_LAST) this.current.push(k);
  }
  report(): { last: string[]; totals: [string, number][] } {
    return { last: [...this.current], totals: [...this.totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])) };
  }
  clear(): void { this.totals.clear(); this.current = []; }
}
