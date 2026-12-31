//! Local AI layer (Smart Completion, layer 2): a pinned `llama-server` (llama.cpp) plus GGUF models, both stored
//! under `data/` and run only on demand on 127.0.0.1.
//!
//! Module map
//! * `manifest` + `catalog.json` — pinned engine release and model catalog (data, validated by tests)
//! * `dirs`        — every path, derived from `AppPaths`; portable gate
//! * `net`         — resumable download, system proxy
//! * `hash` `zipsafe` `gguf` `sys` — SHA-256, zip-slip-safe extraction, GGUF header check, disk / RAM / RNG
//! * `provision`   — engine install, model download / import / listing
//! * `server`      — process lifecycle (start on demand, back-off, idle stop, kill on exit)
//! * `localhttp` `infill` — loopback HTTP client (cancellable streaming), request bodies / answer parsing
//! * `failure`     — readable start-up failures
//! * `network`     — proxy modes, per-provider routing, built-in Xray, Connection Doctor probes
//! * `commands`    — the Tauri surface (`ai_*`)
//! * `remote`      — chat providers: catalog, DPAPI keys, HTTP/SSE transport, usage ledger (decisions live in `src/features/ai/remote`)
//!
//! Everything except `commands` is free of Tauri types and unit-tested.
#![allow(dead_code)]

pub mod chats;
pub mod commands;
pub mod dirs;
pub mod failure;
pub mod gguf;
pub mod hash;
pub mod infill;
pub mod localhttp;
pub mod manifest;
pub mod net;
pub mod network;
pub mod provision;
pub mod remote;
pub mod server;
pub mod sys;
pub mod userdata;
pub mod workspace;
pub mod zipsafe;
