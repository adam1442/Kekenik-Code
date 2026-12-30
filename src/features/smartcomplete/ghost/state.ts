/**
 * Zero-import seam shared with `editor/intelligence/attach.ts` (statically imported there, so it must stay tiny) plus the pure
 * Tab-key policy of ghost text.
 *
 * Who owns `Tab` (highest priority first) — this mirrors Monaco's own keybinding weights and fixes the one place where they
 * disagree with what users expect (Monaco's inline-commit, weight 200, beats the snippet tab-stop jump, weight 130):
 *   1. completion list open        → accept the selected item (ghost text is not requested while the list is open)
 *   2. snippet / postfix tab-stops → jump to the next tab-stop (ghost text is suppressed while a snippet session is active)
 *   3. ghost text visible          → accept it
 *   4. a closing `)` `]` `"` `'` right after the caret → "tab out" of it (attach.ts; skipped while ghost text is visible)
 *   5. otherwise                   → indent
 */
export interface KeyState {
  suggestVisible: boolean;
  snippetActive: boolean;
  ghostVisible: boolean;
  /** `expr.partial` is being typed: the postfix / member list owns the keyboard. */
  postfixPending: boolean;
  /** Next character is a closer that Tab-out would skip. */
  closerAhead: boolean;
  /** Caret sits in leading whitespace (Monaco indents instead of accepting). */
  inIndent: boolean;
}
export type TabAction = 'suggest' | 'snippet' | 'ghost' | 'tabout' | 'indent';

export function tabAction(s: KeyState): TabAction {
  if (s.suggestVisible) return 'suggest';
  if (s.snippetActive) return 'snippet';
  if (s.ghostVisible && !s.postfixPending && !s.inIndent) return 'ghost';
  if (s.closerAhead) return 'tabout';
  return 'indent';
}

/** Ghost text must not be requested/shown in these states (so that Tab, Enter and Esc keep their usual owner). */
export const ghostSuppressed = (s: Pick<KeyState, 'suggestVisible' | 'snippetActive' | 'postfixPending'>): boolean => s.suggestVisible || s.snippetActive || s.postfixPending;

/** `foo.`, `foo.Ba`, `x[0].`, `Foo<T>.` — member access in progress (not a decimal number like `1.5`). */
export const isPostfixPending = (lineBefore: string): boolean => postfixTail(lineBefore.length > 200 ? lineBefore.slice(-200) : lineBefore);
// (only the tail: the patterns are unanchored at the start and take seconds on a 100 000-character line of word characters)
const postfixTail = (lineBefore: string): boolean => /[\p{L}_)\]>][\p{L}\p{N}_]*\.[\p{L}\p{N}_]*$/u.test(lineBefore) && !/(?:^|[^\p{L}\p{N}_])\d[\d_]*\.\d*$/u.test(lineBefore);

let visible = false;
/** Set by the Monaco adapter while one of our suggestions is on screen. */
export const setGhostVisible = (v: boolean): void => { visible = v; };
export const isGhostVisible = (): boolean => visible;
