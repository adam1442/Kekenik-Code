//! AI Network, Proxy (Direct / System / Manual HTTP & SOCKS5h remote DNS), Built-in Xray (`XTLS/Xray-core`),
//! and Connection Doctor.
//!
//! Everything outside `commands` is free of Tauri types and unit-tested.
//! All downloads, tools, configs, and encrypted profiles live strictly under `data/` (`AppPaths`).
//! Windows proxy settings and the Registry are never modified; only Kekenik Code's own AI requests use the configured proxy.

pub mod commands;
pub mod config;
pub mod doctor;
pub mod xray_manifest;
pub mod xray_parse;
pub mod xray_process;
pub mod xray_store;
