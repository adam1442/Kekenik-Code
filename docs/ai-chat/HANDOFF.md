# AI chat — handoff

Branch `chat/ai-assistant` (from `main`). No CI runs on push to this branch; only the last agent runs Actions / opens the PR.
Rust is **not compiled** until that CI run (no toolchain in the sandbox).

## Agent 1 — provider core, auto router, usage ledger

- [x] Study rayegan, verify provider facts against current docs
- [x] Rust: catalog (`providers.json`), overrides, URL rules, DPAPI secrets, ledger, HTTP/SSE transport, commands (uncompiled)
- [x] TS: config/discovery/ranking, quotas + circuit breaker, router, stream parsing, AiProvider (`src/features/ai/remote/`)
- [x] Tests with a fake HTTP server (router.test.ts)

- [ ] Docs: contracts, PROVIDERS.md, THIRD-PARTY.md, EXTENDING.md

**Exact next step:** review fixes, service/tauri backend tests, docs.
