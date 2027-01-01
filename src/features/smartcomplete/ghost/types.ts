import type { StyleValues } from '../style/model';

export interface Param {
  type: string;
  name: string;
  /** `ref` / `out` / `in` / `params` / `this`. */
  mod?: string;
  defaultValue?: string;
}

export interface MemberCtx {
  kind: 'method' | 'ctor' | 'property' | 'accessor' | 'other';
  name: string;
  returnType: string;
  params: Param[];
  mods: string[];
  /** Offsets of `{` and `}` of the member body. */
  bodyOpen: number;
  bodyClose: number;
  /** Text of the body before the caret (after the `{`). */
  bodyBefore: string;
  /** Braces between the member body and the caret (0 = caret is directly in the body). */
  depth: number;
}

export interface TypeCtx {
  name: string;
  kind: 'class' | 'struct' | 'interface' | 'enum' | 'record';
  bases: string[];
  bodyOpen: number;
  bodyClose: number;
  /** The innermost brace around the caret is this type's brace: the caret is at member level. */
  atMemberLevel: boolean;
  /** Text of the type body (without the braces). */
  body: string;
}

export interface CompletionContext {
  path: string;
  text: string;
  offset: number;
  before: string;
  after: string;
  lineBefore: string;
  lineAfter: string;
  /** 0-based line. */
  line: number;
  /** Leading whitespace of the caret line. */
  indent: string;
  /** One level of indentation in the user's style. */
  unit: string;
  /** Identifier fragment right before the caret (`''` when none). */
  partial: string;
  /** Caret is outside comments, strings, chars and preprocessor lines. */
  inCode: boolean;
  /** Only an identifier fragment (or nothing) precedes the caret on the line, and the rest of the line is blank. */
  atStatementStart: boolean;
  member?: MemberCtx;
  type?: TypeCtx;
  /** Identifiers declared before the caret in the current member (parameters included). */
  locals: Set<string>;
  trigger: 'auto' | 'explicit';
  /** Identity of the editor model (Monaco `model.id`) this context was built from; knowledge bound to a document (Roslyn member lists) compares it. */
  docId?: string;
  /** Filled by the orchestrator / runtime (not by `buildContext`). */
  style?: StyleValues;
  project?: import('../index/projectIndex').ProjectIndex | null;
  /** Debug only: a source says why it offers nothing. A fixed code, never user text. */
  why?: (code: string) => void;
  /** The completion list is open and the text is read as if its selected item were typed: model-backed sources are not asked. */
  listItem?: boolean;
}

export interface Suggestion {
  /** Text to insert at the caret (replacing `partial`). Later lines carry absolute indentation; the first does not. */
  text: string;
  sourceId: string;
  /** Stable key of the pattern (`guard.null`, `mvvm.inpc`, …) — statistics only, never code. */
  pattern: string;
  /** 0..1 — how sure the source is that this is what the user wants. */
  confidence: number;
  /** Identifiers introduced by renaming/substitution that must exist in the project or among Roslyn's candidates. */
  symbols?: string[];
  /**
   * The only null comparisons in `text` are guards this source generated itself, and every guarded parameter has a type whose `==`
   * cannot differ from `is null` (`object`, `string`, arrays — see `nullCompareIsPlain`), so the user's habit may pick the spelling.
   * Not set for any other type (a user-defined `operator ==` is not visible to the index) and never for text that was copied or
   * written by a model: the rewrite is not allowed without semantic proof.
   */
  generatedNullGuard?: boolean;
  /** Filled by the orchestrator. */
  score?: number;
}

export interface SuggestionSource {
  id: string;
  isEnabled(): boolean;
  /** Does this source answer for *this* request (language of the file, …)? Asked before the cache is read: a source that does not apply is neither asked nor part of the key, so a warm cache never outlives the setting that switched it off. */
  appliesTo?(ctx: CompletionContext): boolean;
  /** Model-backed / expensive: asked only when the cheap sources found nothing (layer 2). */
  slow?: boolean;
  /** Anything besides the code that changes this source's answers (e.g. the selected model). It is part of the orchestrator's cache key, so a changed tag never serves a stale answer. */
  cacheTag?(): string;
  /** Own time budget in ms (default: the orchestrator's `sourceBudgetMs`). */
  budgetMs?: number;
  provide(ctx: CompletionContext, signal: AbortSignal): AsyncIterable<Suggestion>;
}
