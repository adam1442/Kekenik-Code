//! Remote (and local `llama-server` chat) providers. This side only holds what must not live in the webview: network access,
//! API keys and files. Routing, quotas, failover and the meaning of the JSON live in `src/features/ai/remote/` (tested there).
//! The contract is documented in docs/ai-chat/HANDOFF.md.

pub mod commands;
pub mod config;
pub mod http;
pub mod ledger;
pub mod secrets;
