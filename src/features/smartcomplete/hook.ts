/**
 * Zero-cost seams between the shared editor code and Smart Completion. This file has NO imports so that the LSP adapters can
 * depend on it statically; the real implementation is installed by `bridge.ts` only while the feature is switched on.
 */
interface Pos { lineNumber: number; column: number }
interface ModelLike { id: string; getVersionId(): number; getLineContent(line: number): string; /** Monaco's `ITextModel.getValue(eol)`; `1` = LF. */ getValue?(eol?: number): string }
export interface SuggestionLike { label: string | { label: string }; kind?: number; detail?: string; sortText?: string; preselect?: boolean }

type RankImpl = (model: ModelLike, position: Pos, suggestions: SuggestionLike[]) => void;
let rankImpl: RankImpl | null = null;
export const setRankImpl = (f: RankImpl | null): void => { rankImpl = f; };
export const isRankInstalled = (): boolean => rankImpl !== null;

/** Re-orders (sortText / preselect only) — never removes or adds an item. Errors are swallowed: Roslyn completion must keep working. */
/** Ghost text's symbol gate learns which names Roslyn offers (labels only; installed while ghost text is on). */
let candSink: ((labels: string[]) => void) | null = null;
export const setCandidateSink = (f: ((labels: string[]) => void) | null): void => { candSink = f; };

/** The AI layer (installed only while a local model is in use) learns which members Roslyn offered after `x.` — see `ai/sources/members.ts`. */
/** `docId` (the Monaco model id: a reopened file gets a new one) and `text` (lazy, LF) bind the list to the document it was made for. */
export interface ListedAt { line: number; lineText: string; column: number; labels: string[]; docId?: string; text?: () => string }
let listSink: ((l: ListedAt) => void) | null = null;
export const setListSink = (f: ((l: ListedAt) => void) | null): void => { listSink = f; };

/** Called by the LSP adapter's own accept commands (Tab, Enter, click and commit characters all run the item's command exactly once). */
type AcceptImpl = (completion: object) => void;
let acceptImpl: AcceptImpl | null = null;
export const setAcceptImpl = (f: AcceptImpl | null): void => { acceptImpl = f; };
export function smartAcceptedHook(completion: object): void {
  if (acceptImpl) { try { acceptImpl(completion); } catch { /* ignore */ } }
}

export function smartRankHook<T extends SuggestionLike>(model: ModelLike, position: Pos, suggestions: T[]): T[] {
  if (listSink) { try { listSink({ line: position.lineNumber, lineText: model.getLineContent(position.lineNumber), column: position.column, labels: suggestions.map((s) => (typeof s.label === 'string' ? s.label : s.label.label)), docId: model.id, text: model.getValue ? () => model.getValue!(1) : undefined }); } catch { /* ignore */ } }
  if (candSink) { try { candSink(suggestions.map((s) => (typeof s.label === 'string' ? s.label : s.label.label))); } catch { /* ignore */ } }
  if (rankImpl) { try { rankImpl(model, position, suggestions); } catch { /* ignore */ } }
  return suggestions;
}

// ── style guard: lines inserted by Smart Completion must survive format-on-type once ───────────────────────────────
interface Guard { modelId: string; version: number; start: number; end: number }
const guards: Guard[] = [];
const GUARD_EDITS = 6;

/** Marks lines (1-based, inclusive) just inserted by Smart Completion; server on-type formatting will not touch them for the next few edits. */
export function protectInsertedLines(model: ModelLike, startLine: number, endLine: number): void {
  guards.push({ modelId: model.id, version: model.getVersionId(), start: startLine, end: endLine });
  if (guards.length > 8) guards.shift();
}
export const clearProtectedLines = (): void => { guards.length = 0; };

export function filterProtectedEdits<E extends { range: { startLineNumber: number; endLineNumber: number } }>(model: ModelLike, edits: E[] | undefined): E[] | undefined {
  if (!edits || guards.length === 0) return edits;
  const v = model.getVersionId();
  for (let i = guards.length - 1; i >= 0; i--) if (guards[i].modelId === model.id && v - guards[i].version > GUARD_EDITS) guards.splice(i, 1);
  const mine = guards.filter((g) => g.modelId === model.id);
  if (!mine.length) return edits;
  return edits.filter((e) => !mine.some((g) => e.range.endLineNumber >= g.start && e.range.startLineNumber <= g.end));
}
