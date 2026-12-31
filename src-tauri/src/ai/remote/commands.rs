//! Tauri commands for chat providers. Events: `ai://remote` (`RemoteEvent`). There is deliberately no command that returns a key.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};

use super::super::commands::{AiState, StartRequest};
use super::http::{self, Event, Request, Route};
use super::{config, ledger, secrets};
use crate::events;
use crate::util::{blocking, validate_id};

pub const REMOTE_EVENT: &str = "ai://remote";
/// Provider id of the managed `llama-server`.
const LOCAL: &str = "local";
const MAX_REQUEST: usize = 4 * 1024 * 1024;

type St<'a> = State<'a, Arc<AiState>>;

struct Files {
    config: PathBuf,
    secrets: PathBuf,
    usage: PathBuf,
}

/// Everything is under `data/`; refused when `data/` is not inside the program folder.
fn files(st: &AiState) -> Result<Files, String> {
    st.dirs().gate()?;
    let data = &st.dirs().data;
    Ok(Files { config: data.join("ai").join("providers.json"), secrets: data.join("secrets"), usage: data.join("ai").join("usage") })
}

fn merged(f: &Files) -> Result<(Value, Value), String> {
    let user = config::read_user(&f.config)?;
    Ok((config::merge(&config::builtin()?, &user), user))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteConfig {
    /// Built-in catalog with the user's overrides applied.
    pub catalog: Value,
    /// The user's file as it is (what `ai_remote_save_config` replaces).
    pub user: Value,
    /// provider id -> none | set | otherAddress | unreadable
    pub secrets: BTreeMap<String, String>,
}

#[tauri::command]
pub async fn ai_remote_config(state: St<'_>) -> Result<RemoteConfig, String> {
    let st = state.inner().clone();
    blocking(move || {
        let f = files(&st)?;
        let (catalog, user) = merged(&f)?;
        let ids: Vec<String> = catalog.get("providers").and_then(Value::as_array).into_iter().flatten().filter_map(|p| p.get("id").and_then(Value::as_str).map(str::to_string)).collect();
        let secrets = ids
            .into_iter()
            .map(|id| {
                let origin = config::target(&catalog, &id).map(|t| t.origin).unwrap_or_default();
                let s = secrets::state(&f.secrets, &id, &origin).to_string();
                (id, s)
            })
            .collect();
        Ok(RemoteConfig { catalog, user, secrets })
    })
    .await
}

#[tauri::command]
pub async fn ai_remote_save_config(state: St<'_>, config: Value) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || {
        let f = files(&st)?;
        config::validate_user(&config)?;
        ledger::save_json(&f.config, &config)
    })
    .await
}

#[tauri::command]
pub async fn ai_secret_set(state: St<'_>, provider_id: String, key: String) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || {
        let f = files(&st)?;
        let (catalog, _) = merged(&f)?;
        let origin = config::target(&catalog, &provider_id)?.origin;
        if let Some(other) = config::key_holder(&catalog, &provider_id, &origin, |o| secrets::state(&f.secrets, o, &origin) == "set") {
            return Err(format!("there is already a key for this service (provider {other:?}); one key per service"));
        }
        secrets::set(&f.secrets, &provider_id, &origin, &key)
    })
    .await
}

#[tauri::command]
pub async fn ai_secret_delete(state: St<'_>, provider_id: String) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || secrets::delete(&files(&st)?.secrets, &provider_id)).await
}

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct HttpRequest {
    pub request_id: String,
    pub provider_id: String,
    /// `chat` = POST /chat/completions, `models` = GET /models
    pub kind: String,
    #[serde(default)]
    pub body: Option<Value>,
    /// `system` (default) | `direct` | `proxy` (the `proxy` address of the configuration)
    #[serde(default)]
    pub route: Option<String>,
    /// Required for `providerId: "local"`.
    #[serde(default)]
    pub local: Option<StartRequest>,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct RemoteEvent {
    pub request_id: String,
    /// response | sse | body | end | error | cancelled
    pub kind: String,
    pub status: Option<u16>,
    pub headers: Option<BTreeMap<String, String>>,
    pub data: Option<Vec<String>>,
    pub text: Option<String>,
    pub message: Option<String>,
}

fn to_event(id: &str, ev: Event) -> RemoteEvent {
    let mut e = RemoteEvent { request_id: id.to_string(), ..RemoteEvent::default() };
    let kind = match ev {
        Event::Response { status, headers } => {
            e.status = Some(status);
            e.headers = Some(headers);
            "response"
        }
        Event::Sse(d) => {
            e.data = Some(d);
            "sse"
        }
        Event::Body(t) => {
            e.text = Some(t);
            "body"
        }
        Event::End => "end",
        Event::Error(m) => {
            e.message = Some(m);
            "error"
        }
    };
    e.kind = kind.to_string();
    e
}

/// Builds the outgoing request. The address and the key are decided here, never by the webview.
fn prepare_request(st: &AiState, r: &HttpRequest, cancel: &std::sync::atomic::AtomicBool) -> Result<Request, String> {
    let body = match (r.kind.as_str(), &r.body) {
        ("chat", Some(b)) if b.is_object() => Some(serde_json::to_string(b).map_err(|e| e.to_string())?),
        ("models", _) => None,
        _ => return Err("EINVAL: ai_http_start: kind must be \"chat\" (with a body) or \"models\"".into()),
    };
    if body.as_ref().is_some_and(|b| b.len() > MAX_REQUEST) {
        return Err("the request is too large".into());
    }
    let path = if body.is_some() { "/chat/completions" } else { "/models" };
    if r.provider_id == LOCAL {
        let start = r.local.as_ref().ok_or("EINVAL: ai_http_start: the local model is not specified")?;
        let conn = st.ensure_local(start, cancel)?;
        return Ok(Request { url: format!("http://127.0.0.1:{}/v1{path}", conn.port), body, key: Some(conn.key), route: Route::Direct });
    }
    let f = files(st)?;
    let (catalog, _) = merged(&f)?;
    let p = config::provider(&catalog, &r.provider_id)?;
    // Consent: nothing leaves the computer for a provider the user has not switched on.
    if p.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Err(format!("the provider {:?} is switched off", r.provider_id));
    }
    let target = config::target(&catalog, &r.provider_id)?;
    let key = secrets::key_for(&f.secrets, &r.provider_id, &target.origin)?;
    let net_cfg = st.network_config();
    let policy = net_cfg.provider_policies.get(&r.provider_id).copied().unwrap_or_default();
    let resolve_proxy = || -> Result<Route, String> {
        if let Some(ep) = st.ensure_active_proxy_endpoint()? {
            return Ok(Route::Proxy(ep));
        }
        if let Some(raw) = config::proxy_url(&catalog)? {
            return Ok(Route::Proxy(super::super::network::config::parse_proxy_url(&raw)?));
        }
        if net_cfg.mode == super::super::network::config::NetworkMode::Xray {
            return Err("Built-in Xray is selected in Settings > AI > Network, but it is not running. Start it or switch proxy mode.".into());
        }
        Ok(Route::System)
    };
    let route = match r.route.as_deref() {
        Some("direct") => Route::Direct,
        Some("proxy") => {
            if policy == super::super::network::config::ProviderProxyPolicy::Never {
                Route::Direct
            } else {
                resolve_proxy()?
            }
        }
        _ => match net_cfg.mode {
            super::super::network::config::NetworkMode::Direct => Route::Direct,
            super::super::network::config::NetworkMode::System => Route::System,
            super::super::network::config::NetworkMode::Manual | super::super::network::config::NetworkMode::Xray => {
                if policy == super::super::network::config::ProviderProxyPolicy::Always {
                    resolve_proxy()?
                } else {
                    Route::Direct
                }
            }
        },
    };
    // A server on this machine or LAN is never reached through a proxy.
    let route = if target.origin.starts_with("http://") { Route::Direct } else { route };
    Ok(Request { url: format!("{}{path}", target.base_url), body, key, route, connect_timeout: None, read_timeout: None })
}

/// Returns at once; the answer arrives as `ai://remote` events carrying `requestId`.
#[tauri::command]
pub async fn ai_http_start(app: AppHandle, state: St<'_>, request: HttpRequest) -> Result<(), String> {
    validate_id("ai_http_start", &request.request_id)?;
    let st = state.inner().clone();
    let job = format!("http:{}", request.request_id);
    let cancel = st.begin_job(&job)?;
    drop(tauri::async_runtime::spawn_blocking(move || {
        let id = request.request_id.clone();
        let local = request.provider_id == LOCAL;
        let done = match prepare_request(&st, &request, &cancel) {
            Ok(req) => {
                log::info!("ai chat: request to provider {}", request.provider_id);
                http::run(req, &cancel, &mut |ev| {
                    if local {
                        st.touch_local();
                    }
                    events::emit_json(&app, REMOTE_EVENT, &to_event(&id, ev));
                })
            }
            Err(m) => {
                events::emit_json(&app, REMOTE_EVENT, &to_event(&id, Event::Error(m)));
                true
            }
        };
        st.end_job(&job);
        if !done || cancel.load(std::sync::atomic::Ordering::Acquire) {
            events::emit_json(&app, REMOTE_EVENT, &RemoteEvent { request_id: id, kind: "cancelled".into(), ..RemoteEvent::default() });
        }
    }));
    Ok(())
}

#[tauri::command]
pub async fn ai_http_cancel(state: St<'_>, request_id: String) -> Result<(), String> {
    state.cancel_job(&format!("http:{request_id}"));
    Ok(())
}

#[tauri::command]
pub async fn ai_usage_append(state: St<'_>, record: ledger::UsageRecord) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || ledger::append(&files(&st)?.usage, &record)).await
}

#[tauri::command]
pub async fn ai_usage_read(state: St<'_>, since_ms: u64) -> Result<Vec<ledger::UsageRecord>, String> {
    let st = state.inner().clone();
    blocking(move || Ok(ledger::read(&files(&st)?.usage, since_ms))).await
}

#[tauri::command]
pub async fn ai_usage_clear(state: St<'_>) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || ledger::clear(&files(&st)?.usage)).await
}

#[tauri::command]
pub async fn ai_usage_state_load(state: St<'_>) -> Result<Value, String> {
    let st = state.inner().clone();
    blocking(move || Ok(ledger::load_state(&files(&st)?.usage))).await
}

#[tauri::command]
pub async fn ai_usage_state_save(state: St<'_>, value: Value) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || ledger::save_json(&files(&st)?.usage.join("state.json"), &value)).await
}
