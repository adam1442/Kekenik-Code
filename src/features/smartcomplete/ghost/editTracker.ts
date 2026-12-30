/**
 * "Edited right after accepting": after a suggestion was accepted, the first change that touches the inserted text within
 * `windowMs` counts as a correction. Works with either order of events (the accept edit may be reported before or after the
 * provider's end-of-life callback). Pure; the Monaco adapter feeds it content changes only while a window is open.
 */
export interface Change { rangeOffset: number; rangeLength: number; text: string }

export class EditTracker {
  private win: { start: number; end: number; text: string; until: number; pending: boolean; onEdited: () => void } | null = null;
  constructor(private readonly windowMs = 10_000) {}
  get active(): boolean { return this.win !== null; }

  /** The accepted text is already in the document at [start, end). */
  beginApplied(start: number, end: number, text: string, now: number, onEdited: () => void): void { this.win = { start, end, text, until: now + this.windowMs, pending: false, onEdited }; }
  /** The accept edit has not been reported yet: the next change that inserts exactly `text` is the accept itself. */
  beginPending(text: string, now: number, onEdited: () => void): void { this.win = { start: 0, end: 0, text, until: now + this.windowMs, pending: true, onEdited }; }
  clear(): void { this.win = null; }

  /** Returns true when the window just closed (edited or expired). */
  onChange(changes: Change[], now: number): boolean {
    const w = this.win;
    if (!w) return false;
    if (now > w.until) { this.win = null; return true; }
    for (const c of [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset)) {
      if (w.pending) {
        if (c.text.endsWith(w.text) && c.text.length - w.text.length <= 0 || c.text === w.text) { w.start = c.rangeOffset + c.text.length - w.text.length; w.end = w.start + w.text.length; w.pending = false; continue; }
        continue;
      }
      const cEnd = c.rangeOffset + c.rangeLength;
      if (cEnd <= w.start) { const d = c.text.length - c.rangeLength; w.start += d; w.end += d; continue; } // before: shift
      if (c.rangeOffset >= w.end) continue; // after: unrelated
      const cb = w.onEdited;
      this.win = null;
      cb();
      return true;
    }
    return false;
  }
}
