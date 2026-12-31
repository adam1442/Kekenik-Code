# AI chat — handoff

Branch `chat/ai-assistant` (from `main`). No CI runs on push to this branch; only the last agent runs Actions / opens the PR.
The whole app's Rust has **not** been compiled yet (see "Verification").

## Agent 1 — provider core, auto router, usage ledger (done)

- [x] Study rayegan; verify provider facts (PROVIDERS.md)
- [x] Rust: catalog, overrides, URL rules, DPAPI keys, ledger, HTTP/SSE transport, commands (`src-tauri/src/ai/remote/`)
- [x] TS: discovery/ranking, quotas + circuit breaker, router, stream parsing, `AiProvider` (`src/features/ai/remote/`)
- [x] Tests with a fake HTTP server
- [x] Docs, THIRD-PARTY.md, EXTENDING.md

## Agent 2 — network, proxy, Built-in Xray, Connection Doctor (in progress)

- [x] Audit existing `src/features/ai/` & `src-tauri/src/ai/`, pin official `XTLS/Xray-core` (`v26.12.31`, `Xray-windows-64.zip`, SHA-256 verified)
- [x] TS core (`src/features/ai/network/`): Xray URI/subscription/JSON parser & log sanitizer, smart routing rules (`Auto` / `Always proxy` / `Never`, Direct → Proxy fallback), Connection Doctor classifier & fix guidance, `AutoRouter` integration
- [ ] Rust core (`src-tauri/src/ai/network/`): `NetworkConfig` + DPAPI manual proxy auth, pure-Rust RFC 1928/1929 SOCKS5h remote-DNS bridge for `ureq`, pinned Xray manifest + download + manual ZIP import, Xray URI/JSON parser + config generator (loopback `127.0.0.1:<free_port>` only), DPAPI profile store, Job-Object/no-window `XrayManager` (start/stop/latency test/sanitized logs, never touches system proxy or registry), Connection Doctor probes, Tauri commands
- [x] **(done by a third agent-2 session: `AiNetworkPage.tsx`, `tauriNetworkBackend.ts`, `doctorRunner.ts`, tests, NETWORK.md; TS side complete)** Lazy Settings page `AI ▸ Network` (`src/features/ai/network/AiNetworkPage.tsx`) with Direct / System / Manual HTTP & SOCKS5 (`127.0.0.1:10808` default) / Built-in Xray, per-provider routing policy table, and Connection Doctor table (per-provider & Test All)
- [ ] Tests: parser (all schemes + malformed/unsupported), routing decisions + fallback, Doctor modes, UI component + lazy-load verification (`tsc --noEmit` & `vitest run` green)
- [ ] Docs: finalize `HANDOFF.md` contracts, update `PROVIDERS.md` (SOCKS5 remote DNS)

**Third session (UI + adapter), claimed:** `AiNetworkPage.tsx`, `register.ts` (settings page, top-level `AI`), `tauriNetworkBackend.ts`
(implements `NetworkBackend` over the commands in `docs/ai-chat/NETWORK.md`, runs the Doctor with `ai_net_probe` + `classifyProbe`),
`doctorRunner.ts`, UI tests, `NETWORK.md`, EXTENDING.md (DPAPI replaces Credential Manager), THIRD-PARTY.md (Xray-core), README-portable.
**Rust is NOT claimed** (`src-tauri/src/ai/network/`, Cargo `socks-proxy` + Cargo.lock): the first session owns it. Command names for it: `docs/ai-chat/NETWORK.md`.

**(historic) next step was:** implement TypeScript core (`src/features/ai/network/types.ts`, `xrayParser.ts`, `routing.ts`, `doctor.ts`) and integrate smart routing into `src/features/ai/remote/`.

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
* With `proxy` set: direct first, proxy on 403 / connection failure (kept 6 h while it works). Without: system/env proxy.
* A conversation stays on its model for 2 h while that model is available.

## Verification
* `npx tsc --noEmit` clean; `npx vitest run src/features/ai` green (fake HTTP server: 429, retry-after, empty, cut stream,
  cancel, daily / minute / token caps, restart).
* Full `npx vitest run`: one failure, `tests/profiler/panel.test.ts` "ready and idle" — fails the same way on `main`.
  `scripts/run-wpf-roadmap-checks.mjs`: the W5 timing budget failed on this slow sandbox (31.4 ms > 30), untouched code.
* Rust: `src/ai/remote/*` was compiled, unit-tested (12 tests) and clippy-checked on Linux in a throw-away harness with a
  stubbed `tauri`; `secrets.rs` type-checked for `x86_64-pc-windows-gnu`. **Not** verified: compilation inside the real app
  (Tauri macros, the new `AiState` methods in `commands.rs`), DPAPI at run time, chat with a real llama-server, proxy use.

## Open blocker (verification session) — must be fixed before agent 2 is done
- [ ] `buildXrayRuntimeConfig` (and any Rust copy of it) emits shapes the pinned Xray v26.12.31 refuses (`vnext` / `servers`,
      `allowInsecure`, VLESS without TLS). Details and the accepted shapes: `docs/ai-chat/REVIEW-agent2.md`.
      Re-check the built configs with `xray run -test` afterwards.
