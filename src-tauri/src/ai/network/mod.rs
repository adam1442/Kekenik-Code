//! How AI requests leave the computer: direct, system proxy, manual proxy or the built-in Xray; per-provider routing.
//! Contract: docs/ai-chat/NETWORK.md. Everything except `commands` is free of Tauri types.

pub mod commands;
pub mod config;
pub mod links;
pub mod probe;
pub mod store;
pub mod xray;
