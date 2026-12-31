# Extending the AI layer

The AI layer (`src/features/ai/`) is built so that fix-error, chat, file editing, other model APIs and MCP can be added **without changing the core**
(registry, router, context builder, ghost-text source). `inlineCompletion` is served by the local llama.cpp provider; `chat` by the automatic router over remote and local chat models (`remote/`), used by the AI Chat tool window (`chat/`, see docs/ai-chat/CHAT.md).

## The pieces

| Piece | File | Role |
|---|---|---|
| `AiProvider` | `types.ts` | something that can `fim()` and/or `chat()`; declares `capabilities` (`fim`, `chat`, `tools`) |
| `ProviderRegistry` | `registry.ts` | registered providers, in registration order; unregistering disposes the provider |
| `TaskRouter` | `router.ts` | `AiTask` → provider. A task declares the capabilities it needs in `TASK_REQUIREMENTS`; an explicit route (`setRoute`) wins, otherwise the first registered provider that qualifies is used |
| `ContextSource` / `ContextBuilder` | `context.ts` | sources return `ContextItem`s with a priority; the builder packs them into a token budget (parallel, per-source timeout, failures isolated) |
| `ProjectTypesSource` | `sources/projectTypes.ts` | the one registered `ContextSource` today: declaration outlines of project types named near the caret (from `ContextRequest.workspace` = layer 1's `ProjectIndex`), sent to the model as `input_extra`. Example of a source that needs no new plumbing |
| `SignatureSource`, `ViewModelSource`, `SimilarMethodSource` | `sources/signature.ts`, `sources/related.ts` | the other registered sources: class/method signature cut off by the code window (priority 0.95), the view's ViewModel (0.7), one similar method (0.6). They read `ContextRequest.caret` (plain data built by `caretOf`) and the opaque `workspace` |
| `AiTool` / `ToolRegistry` | `types.ts`, `registry.ts` | tools the model may call; `requiresApproval` is mandatory to think about, file-changing tools **return** an `AiWorkspaceEdit` instead of writing |
| `AiWorkspaceEdit` | `types.ts`, `edits.ts` | LSP-shaped edits (flattened per file): previewable as a diff, applied as one undo step, invertible (`invertEdits`) |
| `FakeProvider` | `__tests__/fakes.ts` | test double that implements `AiProvider`; `core.test.ts` shows it serving `fim` and `chat` through the unchanged router |

## Adding a provider

1. Implement `AiProvider` (`id`, `label`, `capabilities`, `health`, `fim?`, `chat?`, `dispose`). Streams are `AsyncIterable<AiChunk>` and **must stop when the `AbortSignal` fires** (close the socket, kill the request).
2. Register it: `getAi()?.providers.register(myProvider)` (or in `runtime.ts#startAi`). Nothing else changes: `TaskRouter` finds it by capability.
3. If the user should choose between providers, add a setting and call `router.setRoute(task, providerId)`.
4. `dispose()` must release everything (processes, listeners, timers). Switching the feature off calls `providers.disposeAll()`.

## Adding a context source

Implement `ContextSource.collect(req, signal)` and `contextSources.register(...)` in `runtime.ts#startAi`. Return `ContextItem`s with a `priority` (0..1) and, where cutting is harmless, `trim`. The builder runs sources in parallel with a per-source timeout and never lets one failure through. Whatever the host already holds (the project index today) arrives as the opaque `req.workspace`; narrow it with a type guard and return `[]` when it is not what you expect. Do not do I/O that can take longer than the timeout on the typing path: inline completion budgets are a few hundred milliseconds.

## Adding a task (fix error, chat, edit file)

* Add the name to `AiTask` and a row to `TASK_REQUIREMENTS` (e.g. `fixError: ['chat']`).
* Build the prompt from a `ContextBuilder.build({ task, path, text, offset, budgetTokens }, signal)` result; register `ContextSource`s for diagnostics, selection, open files, symbols.
* Show the answer; if it changes code, produce an `AiWorkspaceEdit`, show `describeEdit()` + a diff preview, apply through the editor as one undo step, keep `invertEdits()` for the undo/“revert” button.
* Nothing in `smartcomplete/` needs to change; ghost text only consumes `inlineCompletion`.

## External APIs (OpenAI-compatible) — implemented in `src/features/ai/remote/`

Contracts: docs/ai-chat/HANDOFF.md; provider facts: docs/ai-chat/PROVIDERS.md. A new OpenAI-compatible service needs no code:
add an entry to `src-tauri/src/ai/remote/providers.json` (built in) or `data/ai/providers.json` (user). Another API shape
(Anthropic …) would be another `AiProvider`. The rules that hold:

* **All HTTP goes through Rust** (`ai_http_start`, events `ai://remote`). The webview CSP stays closed.
* **API keys** are encrypted with Windows DPAPI in `data/secrets/` (this replaces the earlier idea of the Credential Manager:
  nothing may be stored outside the program folder). `ai_secret_set` / `ai_secret_delete` only — **never a getter**; a key is bound
  to the server address it was entered for; no plain-text fallback; request headers are never logged.
* Code leaves the machine only for providers the user switched on (`enabled: true`; off by default, checked again in Rust).
* `engineAllowed` concerns only the *local* engine.

**Chat context** (references, project facts, budget, redaction) is built in `src/features/ai/{refs,project,security,dotnet}`
and does not use `ContextSource` (that one is timed for ghost text). Contracts: docs/ai-chat/HANDOFF.md.

**Edit / Agent** (`agent/`, docs/ai-chat/HANDOFF.md): `createTools(session)` fills a `ToolRegistry`; `loop.ts` runs it.
A new tool goes there: check every path with `guardPath`, redact what you return, return an `AiWorkspaceEdit` instead of
writing, and set `requiresApproval` for anything that runs or has effects. (Chat tasks call the router's provider
directly; `TaskRouter`'s `editFile` task is not used.)

## Adding MCP — **not implemented**

An MCP server is a source of `AiTool`s (and `ContextSource`s for resources). The adapter spawns the server from Rust (stdio, same Job Object / no-window rules as `server.rs`), lists its tools, and registers each as an `AiTool` with `requiresApproval: true` and the server's JSON schema as `inputSchema`. The router and the chat task need no change; only `ToolRegistry` gets entries. Remote (HTTP) MCP servers follow the external-API rules above.

## Adding a local model to the catalog

Edit `src-tauri/src/ai/catalog.json` only (data, not code):

1. Pick the repository and a **commit id** (never `main`): `curl https://huggingface.co/api/models/<repo>/tree/<commit>`; take `size` and `lfs.oid` (SHA-256) from that response — do not guess.
2. `url` must be exactly `https://huggingface.co/<repo>/resolve/<commit>/<file>`; `license` and `licenseUrl` are required.
3. Check FIM with the pinned engine: start `llama-server -m <file>` and POST `/infill`. If it answers → `"mode": "infill"`. If the server rejects `/infill` (no FIM tokens in the GGUF), set `"mode": "completion"`; the `template` (prefix / suffix / middle tokens of that model) is then used with `/completion`. The template is also the automatic fallback when `/infill` is rejected at run time.
4. Run `cargo test` (the catalog validator refuses floating references, bad hashes, unsafe names) and `npx vitest run src/features/ai`.
5. A model that could not be verified: set `"enabled": false` and a `disabledReason`; the UI disables its Download button.

## Moving the engine pin

`engine.tag` + `engine.asset` (`size`, `sha256` = the `digest` GitHub shows for the asset, re-check with `sha256sum`). Run `scripts/ai-engine-smoke.ps1` (CI does it), then re-check `requiredFiles` against the archive listing.
