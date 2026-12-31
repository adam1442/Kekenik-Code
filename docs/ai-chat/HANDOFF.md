# AI chat — handoff

Branch `chat/ai-assistant` (from `main`). No CI runs on push to this branch; only the last agent runs Actions / opens the PR.
The whole app's Rust has **not** been compiled yet (see "Verification").

## Agent 1 — provider core, auto router, usage ledger (done)

- [x] Study rayegan; verify provider facts (PROVIDERS.md)
- [x] Rust: catalog, overrides, URL rules, DPAPI keys, ledger, HTTP/SSE transport, commands (`src-tauri/src/ai/remote/`)
- [x] TS: discovery/ranking, quotas + circuit breaker, router, stream parsing, `AiProvider` (`src/features/ai/remote/`)
- [x] Tests with a fake HTTP server
- [x] Docs, THIRD-PARTY.md, EXTENDING.md

**Exact next step (agent 2):** build the chat panel on `createRemoteAi()` (lazy import). Nothing is wired into the UI or `startAi` yet.

## Agent 2 — network, proxy, Built-in Xray, Connection Doctor (done)

Earlier agent-2 commits (16d1e9c..edcdb6a) were removed on the owner's request by a revert commit; this is a fresh implementation.
Contracts (commands, events, `network.json`): **NETWORK.md**.

- [x] Verified: ureq SOCKS5 remote DNS; Xray v26.12.31 SHA-256; config forms against the real binary
- [x] Rust `src-tauri/src/ai/network/`: config, parser, DPAPI server store, Xray install + process, probe, commands
- [x] Routing: Auto / Always proxy / Never (`remote/route.ts` + Rust enforcement)
- [x] Settings page `AI ▸ Network` + Connection Doctor
- [x] Tests and docs

Verification
* `npx tsc --noEmit` clean, `npx vitest run src/features/ai` green; full run green after the golden update (page added).
* The whole Tauri app passes `cargo check --target x86_64-pc-windows-gnu` (includes agent 1's Rust, which had not been
  compiled inside the app before). CI uses MSVC: not the same as a real build.
* `cargo test --lib ai::` on Linux: green, plus the real-Xray test (every sample link accepted, SOCKS round trip by name).
* Network modules built for Windows in a temporary harness and run under **Wine**: DPAPI round trip, pinned ZIP install,
  real `xray.exe` round trip.
* **Not** verified: real Windows 10 (DPAPI, no console window, Job Object kill, antivirus), the page inside the running app,
  any real server / v2rayN / subscription, download from GitHub by the app itself.

**For the chat panel:** use `createRemoteAi()` as before; routing needs nothing extra. A link to the settings page
`['AI','Network']` fits "cannot reach provider" errors.

## How to use (TypeScript)

```ts
const { createRemoteAi, continuationMessages } = await import('@/features/ai/remote'); // only when the chat is first used
const ai = createRemoteAi();                  // no process, timer or listener until a request
getAi()?.providers.register(ai.provider);     // optional: lets TaskRouter find 'chat' (id 'remote-auto')
for await (const c of ai.provider.chat({ messages, tools, conversationId, model: 'auto' }, signal)) { ... }
await ai.dispose();                           // panel / feature off: aborts running requests
```

`ai`: `config()`, `setProvider(patch)`, `removeProvider(id)`, `setKey`, `deleteKey`, `check(id, signal)` (connection test; the
provider must be enabled), `usage(sinceMs)`, `clearUsage()`, `router.chain(signal)` (model picker), `router.status` (why a provider
is not used), `router.usageOf(candidate)`, `router.invalidate(id)`.

### Chunks of `chat()`
| chunk | meaning / what the UI must do |
|---|---|
| `model {provider, model, label, changed, previous?, reason?}` | before the output of the answering model. **Show a notice when `changed`.** A second `model` chunk (only reasoning had been shown) replaces the first: drop the old reasoning |
| `reasoning {text}` | thinking, not part of the answer |
| `text {text}` | answer |
| `tool-call {id, name, input, arguments}` | only after a complete answer. Run it (ask first), then send the assistant message with `toolCalls` plus a `tool` message with `toolCallId` |
| `done {stats}` | success; `stats.estimated` = token counts are estimates |
| `interrupted {message, next?}` | stream broke after text. Keep the text, offer "Continue with next model": send `continuationMessages(messages, partial)` — tools are not run again |

Errors: `AiError` `cancelled` / `no-provider` / `missing-capability`; `RouterError.attempts[{id, reason, until?}]` when all fail.
Pinned `model: 'provider/model'` = no failover.

### Configuration `data/ai/providers.json`
```json
{ "providers": [
    { "id": "kilo", "enabled": true },
    { "id": "cloudflare", "enabled": true, "params": { "account_id": "..." } },
    { "id": "my-server", "enabled": true, "name": "LM Studio", "baseUrl": "http://127.0.0.1:1234/v1", "models": ["any"] },
    { "id": "local", "enabled": true, "modelFile": "some-instruct.gguf", "context": 8192 }
  ],
  "ranking": ["regex", "..."], "exclude": ["regex"], "proxy": "http://127.0.0.1:10809" }
```
Entries override built-in ones field by field (`limits`, `modelLimits`, `models`, `tools`, `streamUsage`, `reset`). `ranking` /
`exclude` replace the built-in lists. Every custom entry except `local` needs a `baseUrl`. Keys are refused in this file.
`local` = chat on the managed llama-server (no tools, last resort). It shares the process with inline completion, so a different
model file makes the two restart it in turns.

## Rust contract (commands; argument names as sent by JS)
| command | arguments → result |
|---|---|
| `ai_remote_config` | → `{catalog, user, secrets: {id: none\|set\|otherAddress\|unreadable}}` |
| `ai_remote_save_config` | `{config}` |
| `ai_secret_set` / `ai_secret_delete` | `{providerId, key}` / `{providerId}` (no getter) |
| `ai_http_start` | `{request: {requestId, providerId, kind: 'chat'\|'models', body?, route?: system\|direct\|proxy, local?: StartRequest}}` |
| `ai_http_cancel` | `{requestId}` |
| `ai_usage_append` | `{record: UsageRecord}` (unknown fields refused) |
| `ai_usage_read` / `ai_usage_clear` | `{sinceMs}` → records / — |
| `ai_usage_state_load` / `ai_usage_state_save` | → json / `{value}` |

Event `ai://remote`: `{requestId, kind: response|sse|body|end|error|cancelled, status?, headers?, data?: string[], text?, message?}`.
Only `retry-after`, `content-type` and `x-ratelimit-*` response headers are passed on.

Files: `data/ai/providers.json`, `data/secrets/<id>.key`, `data/ai/usage/requests-YYYY-MM.jsonl` (no conversation text),
`data/ai/usage/state.json` (counters, breaker, model cache, conversation → model by hash). Refused when `data/` is not portable.

## Behaviour
* Order: ranking, then catalog order; public catalogs drop unranked models, custom/local keep all.
* Failover on 429 (Retry-After / reset headers), 5xx, network, timeout (60 s first byte, 90 s silence, local 240 s), empty answer,
  removed model, 401/403 (whole provider), 402. 400/413/422 move on without penalty; "tools not supported" is remembered.
  At most 8 requests per message. Backoff 30 s, 2 min, 10 min, 1 h, 6 h.
* Network route and proxy fallback: see NETWORK.md (a legacy `proxy` entry still works).
* A conversation stays on its model for 2 h while that model is available.

## Verification
* `npx tsc --noEmit` clean; `npx vitest run src/features/ai` green (fake HTTP server: 429, retry-after, empty, cut stream,
  cancel, daily / minute / token caps, restart).
* Full `npx vitest run`: one failure, `tests/profiler/panel.test.ts` "ready and idle" — fails the same way on `main`.
  `scripts/run-wpf-roadmap-checks.mjs`: the W5 timing budget failed on this slow sandbox (31.4 ms > 30), untouched code.
* Rust: `src/ai/remote/*` was compiled, unit-tested (12 tests) and clippy-checked on Linux in a throw-away harness with a
  stubbed `tauri`; `secrets.rs` type-checked for `x86_64-pc-windows-gnu`. **Not** verified: compilation inside the real app
  (Tauri macros, the new `AiState` methods in `commands.rs`), DPAPI at run time, chat with a real llama-server, proxy use.

## Agent 3 — chat panel (done; user-facing behaviour in CHAT.md)

- [x] Rust: `ai_chat_list|load|save|delete` (data/ai/chats/<workspace>/, atomic)
- [x] Chat logic: store, streaming, cancel, regenerate, edit/resend, continue, history, export
- [x] Persian: per-block direction, LTR isolation, font size, ZWNJ
- [x] Panel UI: tool window, shortcut, palette, composer, model/mode pickers, consent + providers, chat list
- [x] Code blocks: Monaco colours, Copy / Insert / New file / Apply (contract below)
- [x] Tests: Persian/mixed, streaming, cancel, history, hostile HTML, consent, lazy load
- [x] Docs

### Code map (`src/features/ai/chat/`)
`register.ts` is the only always-loaded file (tool window `ai-chat`, actions `ai.chat.toggle` Ctrl+Alt+I and `ai.chat.new`,
setting `ai.chat.fontSize`). `store.ts` is UI-free (`createChatStore(deps)`), `services.ts` creates the real dependencies and
`setChatServices()` replaces them in tests. `bidi.ts` direction rules. `ui/markdown/Markdown.tsx` gained optional hooks
(`dirOf`, `renderText`, `renderCode(code, lang, info)`, `noImages`); other callers are unchanged.

### Apply contract (for agent 5) — `chat/apply.ts`
```ts
const d = registerApplyHandler(async ({ code, language, pathHint, chatId, messageId }) => { /* preview diff, then apply */ });
```
Without a handler the button is disabled. `pathHint` is the second word of the fence line and is **untrusted model output**:
resolve it inside the workspace only, never write without the user's confirmation, apply as one undo step
(`AiWorkspaceEdit`). A thrown error is shown in the panel. Register it from a module the panel or your feature loads.

### For later agents
* Modes: the selector in `Composer.tsx` has `edit` / `agent` disabled; `ChatMode` is in `types.ts`.
* Context: attachments are `ChatDoc.messages[].attachments` (`ChatAttachment`); only the active selection / file can be added
  now. `requestMessages()` in `store.ts` builds the request (system prompt + latest history within ~12k tokens).
* Tools: `tool-call` chunks are ignored by the store (no `tools` are sent in Ask mode).

### Schema `data/ai/chats/<w-hash | no-workspace>/<chatId>.json`
`{version:1, id, title, titleEdited?, createdAt, updatedAt, model:'auto'|'provider/model', messages:[{id, role, content, at,
attachments?, reasoning?, model?, notice?, stats?, status?, error?}]}`. The folder name is a hash of the workspace root.

| command | arguments → result |
|---|---|
| `ai_chat_list` | `{workspace}` → `[{id, title, updatedAt, text}]` (damaged files skipped) |
| `ai_chat_load` | `{workspace, id}` → doc or null |
| `ai_chat_save` | `{workspace, id, chat}` (object, ≤ 8 MB) |
| `ai_chat_delete` | `{workspace, id}` |

Ids: `[A-Za-z0-9_-]{1,64}`. Refused when `data/` is not portable. Consent: KeyValueStore key `ai.chat.consent`
`{version:1, providers:[id]}`; nothing is sent while an enabled non-`local` provider is missing from it.

### Verification
* `npx tsc --noEmit` clean; full `npx vitest run` green (golden registries updated: 2 actions, 1 tool window, 1 setting).
* Looked at in headless Chromium (web preview, fake AI): RTL layout, real Monaco colours, picker, providers page.
* Rust: the whole app library compiles on Linux with the four `ai_chat_*` commands registered, and `cargo test --lib ai::chats`
  (2 tests) passes. The Windows cross-check did not fit in this sandbox's 2 GB, so the Windows build is **not** verified here.
* **Not** verified: the running Windows app (commands, DPAPI, WebView2), a real provider, Save As / Insert against a real
  editor (mocked in tests), floating panel window.

**Exact next step (next agent):** build context gathering (agent 4) / edits through `registerApplyHandler` (agent 5) on the
contracts above; the last agent runs CI.

## Agent 4 — project awareness, editor integration, .NET 11 / WPF expertise (in progress)

- [x] Security: secret files, `.aiignore`, redaction
- [x] Reference parser (`#file` … `#terminal`, `file.cs:10-30`, Persian / spaced paths) + resolvers
- [x] Composer: autocomplete, drag & drop, removable active-file chip; clickable file:line links
- [x] Editor integration: context menu, lightbulb, Problems, build, debugger exception, binding errors
- [x] Project awareness: solution map, symbols, View ↔ ViewModel, related search; token budget; "what will be sent"
- [x] Versioned editable system prompt, TFM / LangVersion, knowledge pack
- [x] Tests, 15 evaluation questions, docs (EXTENDING already said DPAPI; context section added)

### Contracts
No new Tauri command and **no Rust change**: files, git and settings go through the existing platform services.
* `src/features/ai/refs/` — `parse.ts` (pure), `resolve.ts` (`RefHost`, `collect`), `host.ts` (the app), `suggest.ts`.
* `src/features/ai/security/secrets.ts` — `isSecretPath`, `parseAiIgnore`, `redact`. **Every new way of sending text must use it.**
* `src/features/ai/project/` — `budget.ts` (`planRequest`: the request and the preview), `awareness.ts`.
* `src/features/ai/dotnet/` — `prompt.ts`, `target.ts` (TFM / LangVersion), `knowledge.ts`.
* `chat/compose.ts` builds the request; `chat/ask.ts` `askAi({mode: add|fix|explain, details?, label?, path?, line?, endLine?, code?})`
  is the entry point from any panel; `chat/entryPoints.ts` (loaded at start-up) registers actions `ai.chat.addSelection|explain|fix`,
  the context menu, the lightbulb command `kk.ai.ask`.
* `ChatAttachment.kind` gained folder, symbol, errors, solution, git-diff, terminal, error; `auto`, `redactions` are optional
  (old chats load unchanged). KeyValueStore key `ai.chat.systemPrompt` = `{version, text}`. Workspace file `.aiignore`.
* `ChatDeps.collect` / `ChatDeps.plan` and `ChatServices.host` are optional (tests leave them out).

### For agent 5 (edits)
* The model sees `«redacted»` in place of secrets. **Refuse or flag an edit that contains it**, or applying would overwrite the
  real value. *Insert* and *New file* do not check this yet.
* Apply still waits for `registerApplyHandler`; `insideRoot` / `findFile` in `refs/resolve.ts` resolve the untrusted `pathHint`.

### Verification
* `npx tsc --noEmit` clean; full `npx vitest run` green (golden updated: 3 actions).
* Seen in headless Chromium (web preview, seeded demo workspace): autocomplete, active-file chip, the Context table
  (View + ViewModel attached, a fake API key redacted) and the editor context menu. The web preview has no Tauri, so the
  panel shows "Cannot read properties of undefined (reading 'invoke')" from the provider configuration (older than this work).
* **Not** verified: the running Windows app (context menu, lightbulb, drag and drop in WebView2, terminal and git capture,
  Roslyn symbols), the lightbulb and panel entries by sight, `vite build` (out of memory here), a real model (EVALUATION.md).

**Exact next step (next agent):** agent 5 builds edits on `registerApplyHandler`; the last agent runs CI.

## Agent 5 — Edit / Agent modes, safe file editing (done; user-facing behaviour in CHAT.md)

- [x] Core: path guard (+ Rust `ai_workspace_resolve`), diff/hunks, change set (apply / reject / revert / conflict), text edit format
- [x] Tools on `ToolRegistry` + agent loop (step / token / time caps, stop, approval)
- [x] Store + UI: mode picker, live steps, diff review, Revert turn, Apply handler
- [x] Diagnostics follow-up (max 2 rounds), style profile, inline chat Ctrl+I
- [x] Tests, docs

### Code map (`src/features/ai/agent/`)
Pure: `guard` · `diff` · `changes` · `textEdits` · `session` (per-turn overlay) · `tools` · `loop` · `turn` · `applyBlock` ·
`inlineEdit` · `styleNotes`. App glue: `appHost.ts` (`AgentDeps` in `deps.ts`), `inlineWidget.ts` (lazy, from
`chat/entryPoints.ts`). UI: `chat/ChangesView.tsx`. State: `chat/store.ts` (`mode`, `approve`, `review`, `fixErrors`, `propose`).

### Contracts
* Command `ai_workspace_resolve {root, path}` → canonical path relative to the canonical root (`/`), or `null` = outside /
  unverifiable. `src-tauri/src/ai/workspace.rs`. No new event, file location or crate.
* Tools: `read_file{path,start_line?,end_line?}`, `list_files{folder?,contains?}`, `search{query,regex?}`,
  `find_symbol{name}`, `get_diagnostics{path?}`, `propose_edit{path,search,replace}`, `create_file{path,content}`,
  `run_build{}` / `run_tests{filter?}` (`requiresApproval`). No delete / rename / shell tool, on purpose.
* Text format (no tool calling): `FILE: p` + `<<<<<<< SEARCH` / `=======` / `>>>>>>> REPLACE`, or `NEW FILE: p` + fence.
  SEARCH must match one place; broken blocks are sent back at most twice.
* Chat schema (additive, `version` still 1): assistant messages may have `mode: 'edit'|'agent'`,
  `steps[{id,tool,title,status,detail?}]`, `changes{round, newErrors?, files[{path, base|null, proposed, states[], conflict?}]}`.
  `changes` is the checkpoint. It holds whole file contents, unredacted, **local only** (never sent; later turns get just
  path + states). Above 6 MB per chat the oldest ones are dropped.
* A file must equal `base + accepted hunks` to be written (`accept` / `revert`), otherwise it is skipped as a conflict.

### Verification
* `npx tsc --noEmit` clean; full `npx vitest run` green on the last full run (golden: +1 action `ai.chat.inline`);
  `tests/profiler/panel.test.ts` "ready and idle" is flaky / failing on `main` too. After that only `src/features/ai`
  was re-run (green). `npm run build` not attempted on this repo (out of memory here).
* Headless Chromium, web preview, fake model: agent turn with steps and Deny, diff review, Accept all, Revert turn, inline
  Ctrl+I, CRLF kept, real Monaco and `applyWorkspaceEdit`.
* `workspace.rs`: its 2 tests pass with `rustc --test` on Linux **with the `#[tauri::command]` line removed**; not compiled
  inside the app, not run on Windows (junctions, `\\?\` paths).
* **Not** verified: the running Windows app, a real model's behaviour (tool calls, the text format), Roslyn diagnostics
  follow-up with a real server, `dotnet build/test` through the tools, Ctrl+I in WebView2.

### Known limits
* The diagnostics check waits 3.5 s (twice); errors that already existed in a file that was not open before may be listed
  as new. Only the first newly created file is opened.
* The "Context" preview does not show the extra Edit / Agent rules and style lines.

**Exact next step:** the last agent runs CI (Windows build), then tries Edit, Agent, Apply and Ctrl+I in the app with a
real provider and Roslyn.

## Agent 6 — usage report and settings (done; user guide in README.md, Persian)

- [x] Core: manual caps, provider order, master switch, temperature / token defaults, conversation id in the ledger
- [x] Usage maths (remaining / reset / Unknown / source labels), CSV and settings export without keys, tests
- [x] Rust: `ai_data_delete`, `conversation` field
- [x] Settings pages `AI ▸ Providers`, `AI ▸ Usage`, `AI ▸ General`
- [x] Status bar indicator
- [x] Persian `docs/ai-chat/README.md`

### Code map
`features/ai/general.ts` (settings, always loaded) · `usage/summary.ts` (pure maths) · `usage/export.ts` (CSV, settings file) ·
`usage/publish.ts` + `status.ts` + `StatusWidget.tsx` (status bar; the widget is registered in `features/ai/register.ts`) ·
`settings/{General,Providers,Usage}Page.tsx` (lazy).

### Contracts
* Command `ai_data_delete` (no arguments): cancels `http:` jobs, stops Xray, removes `data/ai/{chats,usage}`,
  `data/ai/{providers,network}.json` and `data/secrets/`. Models and tools stay. `src-tauri/src/ai/userdata.rs`.
  TS: `deleteAllAiData()` in `chat/services.ts` (stops and closes the router first). **Only AI may use `data/secrets/`.**
* `UsageRecord.conversation?` = `conversationKey()` hash (≤ 16 chars). Old lines without it still load.
* `providers.json`: `order: [providerId]` (top level; absent = model ranking only) and `cap: {rpm,rph,rpd,tpm,tpd}` per
  provider (wins over `limits` / `modelLimits`). Rust passes both through unchanged.
* `RouterOptions`: `enabled()`, `defaults()`, `onRequest()`; `router.close()`, `quotaState()`, `forgetSticky()`.
* Settings: `ai.enabled`, `ai.chat.{defaultMode,temperature,maxTokens,autoContext,dotnetKnowledge,history}`.
* Settings file: `{kind:'kekenik-ai-settings', version:1, user, preferences}`, built from a field whitelist. Import
  switches off providers that were not accepted or whose address changes (their consent is removed).

### Behaviour to know
* `history: off` keeps chats in memory only; retention prunes a project's chats when its list is loaded.
* "Failovers" = a failed request followed, in the same conversation within 5 min, by another model.
* Header quota rows are dropped once their reset has passed (or after 1 h without a reset header).
* The Connection Doctor (user started) still works with the master switch off.

### Verification
* `npx tsc --noEmit` clean; `npx vitest run` green (243 files, 5731 tests passed, 324 skipped). Golden registries: +1 status bar widget,
  +7 settings, +3 settings pages (additions only).
* `cargo check --lib --target x86_64-pc-windows-gnu` of the **whole app** passes (includes `ai_data_delete` and the new
  ledger field; 4 warnings, none in AI code). `ledger.rs` and `delete_all` tests (3) and clippy pass on Linux in a throw-away
  harness. CI uses MSVC, so this is not the same as the real build.
* Headless Chromium, web preview, fake data: the three pages and the status bar were looked at.
* **Not** verified: the running Windows app (the new command, drag in WebView2, CSV / settings file download, file import),
  real providers and their real rate-limit headers, stopping llama-server / Xray from the master switch.

**Exact next step:** the last agent runs CI, then on Windows: enter a real key, Test, send a message, compare the Usage page
with the provider's own dashboard, try Delete all AI data.

## Agent 7 — review, green CI, portable build (no merge, no PR)

- [x] Review: secrets (code, logs, git history of the branch)
- [x] Review: writes outside the app folder; llama / xray process cleanup
- [x] Review: offline (one fix), failover, Persian, ghost text
- [x] CI: non-blocking smoke test of keyless providers (`scripts/ai-keyless-smoke.mjs`)
- [x] `docs/WINDOWS_TEST_CHECKLIST.md` (Persian)
- [x] `ci-check.yml` green, all 9 jobs, on 3e5c682: https://github.com/adam1442/Kekenik-Code/actions/runs/53042748909
- [x] `build-windows-portable.yml` green on 3e5c682: https://github.com/adam1442/Kekenik-Code/actions/runs/53044499800
      artifact `KekenikCode-portable-win10-x64` (14 days, until 2027-01-14); ZIP contents checked, no keys or AI data inside

The commit that records these links changes this file only; the built and tested code is 3e5c682.
CI on 3e5c682 also ran both real-Xray tests on Windows (install, no window, SOCKS by name, stop leaves no process).

### Review results (code reading and automated tests; nothing was run by hand on Windows)
* No real key or token in the branch history (only fake test values). Logs carry provider ids only; no key getter.
* AI files are all below `data/` (temp-dir use is in tests only); llama-server's TEMP is redirected; the Xray config goes on stdin.
* llama-server and Xray: killed on exit, by the kill-on-close Job Object and by the idle stop.
* Fixed: with the internet down every tried model was parked, with growing backoff. Now, if two or more providers are all
  unreachable, nothing stays parked and the message says to check the connection. A single configured provider still backs off.
* CSP unchanged, no network call from the webview. Ghost text sources unchanged by the branch; their tests pass.
* `npx tsc --noEmit` clean; `npx vitest run`: 243 files / 5732 tests passed, 1 file / 324 tests skipped (environment-gated).

**Exact next step:** the owner tests the portable build with the checklist. No merge or PR without an explicit request.
