/**
 * Contracts of the AI layer. Nothing here knows about llama.cpp, Tauri or Monaco: providers, context sources and tools are
 * plugged in through these interfaces, and tasks are routed to providers by *capability*. Adding fix-error, chat, file editing,
 * another model API or MCP later means adding objects that implement these interfaces — not changing the core.
 * See docs/smart-completion/EXTENDING.md.
 */

export type AiCapability = 'fim' | 'chat' | 'tools';
export type AiTask = 'inlineCompletion' | 'fixError' | 'chat' | 'editFile';

export interface ProviderHealth {
  ok: boolean;
  /** `ready` can answer now; `stopped` is usable but must be started (on demand); the rest are not usable. */
  state: 'ready' | 'stopped' | 'starting' | 'unavailable' | 'error';
  message?: string;
}

export interface AiStats {
  tokensPredicted?: number;
  tokensEvaluated?: number;
  startupMs?: number;
  generateMs?: number;
  endpoint?: string;
}

/** One piece of a streamed answer. `done` is always the last chunk of a successful stream. */
export type AiChunk = { type: 'text'; text: string } | { type: 'tool-call'; name: string; input: unknown } | { type: 'done'; stats?: AiStats };

export interface FimRequest {
  /** Text before the caret (already trimmed to the model's budget by the caller). */
  prefix: string;
  suffix: string;
  maxTokens?: number;
  temperature?: number;
  stop?: string[];
  /** Related code from other files. Providers that cannot use it ignore it. */
  extra?: { filename: string; text: string }[];
  language?: string;
  path?: string;
}

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  name?: string;
}

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: object;
}

export interface ChatRequest {
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  tools?: ToolSpec[];
}

export interface AiProvider {
  readonly id: string;
  readonly label: string;
  readonly capabilities: ReadonlySet<AiCapability>;
  health(signal: AbortSignal): Promise<ProviderHealth>;
  fim?(req: FimRequest, signal: AbortSignal): AsyncIterable<AiChunk>;
  chat?(req: ChatRequest, signal: AbortSignal): AsyncIterable<AiChunk>;
  /** Releases everything (processes, listeners, sockets). Called when the provider is unregistered or the feature is switched off. */
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------------------------- context

export interface ContextRequest {
  task: AiTask;
  path?: string;
  text?: string;
  /** Caret offset in `text`. */
  offset?: number;
  /** Token budget for everything the sources return together. */
  budgetTokens: number;
  /** Opaque handle to what the host already knows about the workspace (ghost text passes layer 1's project index). Sources narrow it themselves and return nothing when it is not what they expect. */
  workspace?: unknown;
  /** Where the caret is (enclosing type / member), when the host knows. Lets sources add what the code window cuts off. */
  caret?: CaretInfo;
}

/** Plain description of the declarations around the caret (no index types, so the AI layer stays independent of layer 1). */
export interface CaretInfo {
  /** Offset in `text` where the code window sent to the model starts; declarations before it are not visible to the model. */
  windowStart: number;
  type?: { name: string; kind: string; bases: string[]; /** `public sealed class Foo : Base` */ header: string; /** offset of the declaration's first character */ headerAt: number };
  member?: { name: string; returnType: string; params: { type: string; name: string }[]; mods: string[]; header: string; headerAt: number };
}

export interface ContextItem {
  id: string;
  kind: 'file' | 'snippet' | 'diagnostic' | 'symbol' | 'text';
  /** File name or short title; shown to the model. */
  label: string;
  text: string;
  /** 0..1. Higher priority is included first when the budget is short. */
  priority: number;
  /** May be cut (from the `start` or the `end`) to fit the remaining budget. `false` = all or nothing. */
  trim?: 'start' | 'end' | false;
}

export interface ContextSource {
  readonly id: string;
  collect(req: ContextRequest, signal: AbortSignal): Promise<ContextItem[]>;
}

export interface ContextBundle {
  items: ContextItem[];
  usedTokens: number;
  /** Ids of items that did not fit. */
  dropped: string[];
  /** Sources that failed or timed out (ignored, never fatal). */
  errors: { source: string; message: string }[];
}

// ---------------------------------------------------------------------------------------------- edits & tools

export interface AiPosition {
  line: number;
  character: number;
}
export interface AiRange {
  start: AiPosition;
  end: AiPosition;
}
export interface AiTextEdit {
  path: string;
  range: AiRange;
  newText: string;
}

/**
 * What an AI task may change. Shape-compatible with LSP `WorkspaceEdit` (flattened per file) so it can be previewed as a diff,
 * applied as one undo step and inverted. The AI layer never writes files directly.
 */
export interface AiWorkspaceEdit {
  label: string;
  edits: AiTextEdit[];
}

export interface ToolResult {
  ok: boolean;
  content: string;
  /** A tool that changes files returns the change instead of doing it. */
  edit?: AiWorkspaceEdit;
}

export interface AiTool {
  name: string;
  description: string;
  inputSchema: object;
  /** `true` = the user must confirm every call (always true for tools that change files or run commands). */
  requiresApproval: boolean;
  run(input: unknown, signal: AbortSignal): Promise<ToolResult>;
}

export class AiError extends Error {
  constructor(
    public readonly code: 'no-provider' | 'missing-capability' | 'provider-missing' | 'not-ready' | 'cancelled' | 'failed',
    message: string,
  ) {
    super(message);
    this.name = 'AiError';
  }
}

export const isAbort = (e: unknown): boolean => (e instanceof AiError && e.code === 'cancelled') || (e instanceof Error && e.name === 'AbortError');
