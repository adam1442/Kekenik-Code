//! Tauri commands for `AI ▸ Network`: proxy configuration, Built-in Xray lifecycle & profiles, and Connection Doctor probes.
//! Command & event contract: `docs/ai-chat/NETWORK.md`.
//!
//! Events:
//! * `ai://xray-progress` (`Progress`, same shape as `ai::provision::Progress`)
//! * `ai://xray-status` (`XrayStatus`)

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, State};

use super::super::commands::AiState;
use super::super::hash::CANCELLED;
use super::super::net;
use super::super::provision::Progress;
use super::super::remote::http::Route;
use super::xray_parse;
use super::super::remote::{config as remote_config, secrets};
use super::config::{self, NetworkConfig, NetworkMode};
use super::doctor::{self, ProbeSignal};
use super::xray_parse::XrayProfileSummary;
use super::xray_process::{XrayLatencyResult, XrayStatus};
use super::xray_store::{self, XrayBinaryStatus};
use crate::events;
use crate::paths::to_native;
use crate::util::blocking;

pub const XRAY_PROGRESS_EVENT: &str = "ai://xray-progress";
pub const XRAY_STATUS_EVENT: &str = "ai://xray-status";

type St<'a> = State<'a, Arc<AiState>>;

fn network_file(st: &AiState) -> Result<PathBuf, String> {
    st.dirs().gate()?;
    Ok(st.dirs().data.join("ai").join("network.json"))
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SystemProxyInfo {
    pub detected: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// env | windows | none
    pub source: String,
}

fn detect_system_proxy() -> SystemProxyInfo {
    for key in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return SystemProxyInfo { detected: true, url: Some(trimmed.to_string()), source: "env".into() };
            }
        }
    }
    if let Some(url) = net::windows_proxy("https") {
        return SystemProxyInfo { detected: true, url: Some(url), source: "windows".into() };
    }
    SystemProxyInfo { detected: false, url: None, source: "none".into() }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NetworkSnapshot {
    pub config: NetworkConfig,
    pub has_manual_auth: bool,
    pub system_proxy: SystemProxyInfo,
    pub xray_binary: XrayBinaryStatus,
    pub xray_status: XrayStatus,
    pub profiles: Vec<XrayProfileSummary>,
    pub platform_supported: bool,
    pub allowed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn build_snapshot(st: &AiState) -> Result<NetworkSnapshot, String> {
    let gate = st.dirs().gate();
    let cfg = if gate.is_ok() {
        config::read_config(&st.dirs().data.join("ai").join("network.json"))?
    } else {
        NetworkConfig::default()
    };
    let profiles = if gate.is_ok() { xray_store::load_summaries(st.dirs())? } else { vec![] };
    let has_manual_auth = if gate.is_ok() { config::manual_auth_state(&st.dirs().secrets()) } else { false };
    let reason = gate.err().or_else(|| (!cfg!(windows)).then(|| "Built-in Xray is only provided for 64-bit Windows.".to_string()));
    Ok(NetworkSnapshot {
        config: cfg,
        has_manual_auth,
        system_proxy: detect_system_proxy(),
        xray_binary: xray_store::xray_binary_status(st.dirs())?,
        xray_status: st.xray().status(),
        profiles,
        platform_supported: cfg!(windows),
        allowed: st.dirs().gate().is_ok() && cfg!(windows),
        reason,
    })
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct XrayImportResult {
    pub profiles: Vec<XrayProfileSummary>,
    pub errors: Vec<String>,
}

#[tauri::command]
pub async fn ai_net_snapshot(state: St<'_>) -> Result<NetworkSnapshot, String> {
    let st = state.inner().clone();
    blocking(move || build_snapshot(&st)).await
}

#[tauri::command]
pub async fn ai_net_save(
    state: St<'_>,
    config: NetworkConfig,
    manual_username: Option<String>,
    manual_password: Option<String>,
    clear_manual_auth: Option<bool>,
) -> Result<NetworkSnapshot, String> {
    let st = state.inner().clone();
    blocking(move || {
        let file = network_file(&st)?;
        config::save_config(&file, &config)?;
        let secrets_dir = st.dirs().secrets();
        if clear_manual_auth == Some(true) {
            config::delete_manual_auth(&secrets_dir)?;
        } else if let Some(u) = manual_username {
            if !u.trim().is_empty() {
                config::save_manual_auth(&secrets_dir, &u, manual_password.as_deref().unwrap_or(""))?;
            }
        }
        // Switching away from Built-in Xray stops the process immediately so nothing lingers.
        if config.mode != NetworkMode::Xray && st.xray().status().state == "running" {
            st.xray().stop();
        }
        build_snapshot(&st)
    })
    .await
}

#[tauri::command]
pub async fn ai_net_detect_system_proxy() -> Result<SystemProxyInfo, String> {
    blocking(detect_system_proxy).await
}

fn spawn_xray_job<F>(app: AppHandle, st: Arc<AiState>, work: F) -> Result<(), String>
where
    F: FnOnce(&AiState, &AtomicBool, &mut dyn FnMut(Progress)) -> Result<(), String> + Send + 'static,
{
    let key = "xray".to_string();
    let cancel = st.begin_job(&key)?;
    drop(tauri::async_runtime::spawn_blocking(move || {
        let result = {
            let mut report = |p: Progress| events::emit_json(&app, XRAY_PROGRESS_EVENT, &p);
            work(&st, &cancel, &mut report)
        };
        st.end_job(&key);
        let fin = match result {
            Ok(()) => Progress::new(&key, "ready", "Built-in Xray is ready"),
            Err(e) if e == CANCELLED => Progress::new(&key, "cancelled", "Cancelled"),
            Err(e) => {
                log::warn!("ai xray job failed: {e}");
                let mut p = Progress::new(&key, "failed", "Failed");
                p.error = Some(e);
                p
            }
        };
        events::emit_json(&app, XRAY_PROGRESS_EVENT, &fin);
    }));
    Ok(())
}

#[tauri::command]
pub async fn ai_xray_install(app: AppHandle, state: St<'_>) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("Built-in Xray is only provided for 64-bit Windows.".into());
    }
    let st = state.inner().clone();
    st.dirs().gate()?;
    spawn_xray_job(app, st, |state, cancel, report| xray_store::install_xray(state.dirs(), cancel, report))
}

#[tauri::command]
pub async fn ai_xray_cancel(state: St<'_>, target: Option<String>) -> Result<(), String> {
    let key = target.unwrap_or_else(|| "xray".into());
    state.cancel_job(&key);
    if key == "xray" {
        state.cancel_job("xray-sub");
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_xray_import_zip(app: AppHandle, state: St<'_>, path: String) -> Result<(), String> {
    let src = to_native(&path)?;
    let st = state.inner().clone();
    st.dirs().gate()?;
    spawn_xray_job(app, st, move |state, cancel, report| xray_store::import_xray_zip(state.dirs(), &src, cancel, report).map(|_| ()))
}

fn activate_first_if_none(st: &AiState, added: &[XrayProfileSummary]) {
    if added.is_empty() {
        return;
    }
    if let Ok(file) = network_file(st) {
        if let Ok(mut cfg) = config::read_config(&file) {
            if cfg.xray_active_profile.is_none() {
                cfg.xray_active_profile = Some(added[0].id.clone());
                let _ = config::save_config(&file, &cfg);
            }
        }
    }
}

#[tauri::command]
pub async fn ai_xray_import_links(state: St<'_>, text: String) -> Result<XrayImportResult, String> {
    let st = state.inner().clone();
    blocking(move || {
        st.dirs().gate()?;
        let (parsed, errors) = xray_parse::parse_subscription_text(&text);
        let items: Vec<_> = parsed.into_iter().map(|p| (p, "link")).collect();
        let profiles = if items.is_empty() { vec![] } else { xray_store::add_profiles(st.dirs(), &items)? };
        activate_first_if_none(&st, &profiles);
        Ok(XrayImportResult { profiles, errors })
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_import_subscription(state: St<'_>, url: String, use_proxy: bool) -> Result<XrayImportResult, String> {
    let st = state.inner().clone();
    let cancel = st.begin_job("xray-sub")?;
    let res = blocking(move || {
        let result = (|| -> Result<XrayImportResult, String> {
            st.dirs().gate()?;
            let proxy = if use_proxy { st.ensure_active_proxy_endpoint().ok().flatten() } else { None };
            let body = xray_store::fetch_subscription(&url, proxy.as_ref(), &cancel)?;
            let (parsed, errors) = xray_parse::parse_subscription_text(&body);
            let items: Vec<_> = parsed.into_iter().map(|p| (p, "subscription")).collect();
            let profiles = if items.is_empty() { vec![] } else { xray_store::add_profiles(st.dirs(), &items)? };
            if !profiles.is_empty() {
                let _ = xray_store::save_subscription_url(st.dirs(), &url);
                activate_first_if_none(&st, &profiles);
            }
            Ok(XrayImportResult { profiles, errors })
        })();
        st.end_job("xray-sub");
        result
    })
    .await;
    if res.is_err() {
        st.end_job("xray-sub");
    }
    res
}

#[tauri::command]
pub async fn ai_xray_import_json(state: St<'_>, name: Option<String>, json: String) -> Result<XrayImportResult, String> {
    let st = state.inner().clone();
    blocking(move || {
        st.dirs().gate()?;
        let (parsed, errors) = xray_parse::parse_xray_json(&json, name.as_deref());
        let items: Vec<_> = parsed.into_iter().map(|p| (p, "json")).collect();
        let profiles = if items.is_empty() { vec![] } else { xray_store::add_profiles(st.dirs(), &items)? };
        activate_first_if_none(&st, &profiles);
        Ok(XrayImportResult { profiles, errors })
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_select(state: St<'_>, profile_id: String) -> Result<NetworkSnapshot, String> {
    let st = state.inner().clone();
    blocking(move || {
        let file = network_file(&st)?;
        let mut cfg = config::read_config(&file)?;
        let summaries = xray_store::load_summaries(st.dirs())?;
        if !summaries.iter().any(|p| p.id == profile_id) {
            return Err(format!("unknown Xray profile {profile_id:?}"));
        }
        cfg.xray_active_profile = Some(profile_id.clone());
        config::save_config(&file, &cfg)?;
        if st.xray().status().state == "running" {
            if !cfg!(windows) {
                return Err("Built-in Xray is only provided for 64-bit Windows.".into());
            }
            let profile = xray_store::load_profile_secret(st.dirs(), &profile_id)?;
            let exe = xray_store::xray_exe(st.dirs())?;
            st.xray().start(&profile_id, &profile, &exe, &st.dirs().xray_cache())?;
        }
        build_snapshot(&st)
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_delete(state: St<'_>, profile_id: String) -> Result<NetworkSnapshot, String> {
    let st = state.inner().clone();
    blocking(move || {
        let file = network_file(&st)?;
        let mut cfg = config::read_config(&file)?;
        if st.xray().status().profile_id.as_deref() == Some(profile_id.as_str()) && st.xray().status().state != "stopped" {
            st.xray().stop();
        }
        xray_store::delete_profile(st.dirs(), &profile_id)?;
        if cfg.xray_active_profile.as_deref() == Some(profile_id.as_str()) {
            let remaining = xray_store::load_summaries(st.dirs())?;
            cfg.xray_active_profile = remaining.first().map(|p| p.id.clone());
            config::save_config(&file, &cfg)?;
        }
        build_snapshot(&st)
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_rename(state: St<'_>, profile_id: String, name: String) -> Result<NetworkSnapshot, String> {
    let st = state.inner().clone();
    blocking(move || {
        st.dirs().gate()?;
        xray_store::rename_profile(st.dirs(), &profile_id, &name)?;
        build_snapshot(&st)
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_start(state: St<'_>, profile_id: Option<String>) -> Result<XrayStatus, String> {
    if !cfg!(windows) {
        return Err("Built-in Xray is only provided for 64-bit Windows.".into());
    }
    let st = state.inner().clone();
    blocking(move || {
        st.dirs().gate()?;
        let cfg = config::read_config(&network_file(&st)?)?;
        let target_id = profile_id
            .or(cfg.xray_active_profile)
            .or_else(|| xray_store::load_summaries(st.dirs()).ok().and_then(|l| l.first().map(|p| p.id.clone())))
            .ok_or_else(|| "No Xray profile is configured. Import a link, subscription, or JSON config first.".to_string())?;
        let profile = xray_store::load_profile_secret(st.dirs(), &target_id)?;
        let exe = xray_store::xray_exe(st.dirs())?;
        st.xray().start(&target_id, &profile, &exe, &st.dirs().xray_cache())
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_stop(state: St<'_>) -> Result<XrayStatus, String> {
    let st = state.inner().clone();
    blocking(move || {
        st.xray().stop();
        Ok(st.xray().status())
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_test(state: St<'_>, profile_id: String) -> Result<XrayLatencyResult, String> {
    if !cfg!(windows) {
        return Err("Built-in Xray is only provided for 64-bit Windows.".into());
    }
    let st = state.inner().clone();
    blocking(move || {
        st.dirs().gate()?;
        let cfg = config::read_config(&network_file(&st)?)?;
        let probe_url = cfg.probe_url.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(config::DEFAULT_PROBE_URL);
        let profile = xray_store::load_profile_secret(st.dirs(), &profile_id)?;
        let exe = xray_store::xray_exe(st.dirs())?;
        let res = super::xray_process::test_profile_latency(&profile_id, &profile, &exe, &st.dirs().xray_cache(), probe_url, &AtomicBool::new(false));
        let _ = xray_store::update_summary_latency(st.dirs(), &profile_id, res.latency_ms, res.error.clone());
        Ok(res)
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_logs(state: St<'_>) -> Result<Vec<String>, String> {
    Ok(state.inner().xray().logs())
}

#[tauri::command]
pub async fn ai_xray_clear_logs(state: St<'_>) -> Result<(), String> {
    state.inner().xray().clear_logs();
    Ok(())
}

/// Connection Doctor single-leg probe (`GET /models`, key resolved in Rust, 20 s limit; never logs keys or headers).
#[tauri::command]
pub async fn ai_net_probe(state: St<'_>, provider_id: String, route: String) -> Result<ProbeSignal, String> {
    let st = state.inner().clone();
    blocking(move || {
        let file = st.dirs().data.join("ai").join("providers.json");
        let user = remote_config::read_user(&file)?;
        let catalog = remote_config::merge(&remote_config::builtin()?, &user);
        let p = remote_config::provider(&catalog, &provider_id)?;

        // Validate required parameters (e.g. Cloudflare account_id) before sending any request.
        for param_name in p.get("needs").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            let val = p.get("params").and_then(|x| x.get(param_name)).and_then(Value::as_str).unwrap_or("").trim();
            if val.is_empty() {
                return Ok(ProbeSignal {
                    status: None,
                    error_code: Some("missing-config".into()),
                    latency_ms: None,
                    detail: Some(format!("Missing \"{param_name}\" parameter in data/ai/providers.json.")),
                });
            }
        }

        let target = remote_config::target(&catalog, &provider_id)?;
        let url = format!("{}/models", target.base_url);
        let key = if provider_id == "local" {
            None
        } else {
            secrets::key_for(&st.dirs().secrets(), &provider_id, &target.origin)?
        };

        let resolved_route = if provider_id == "local" || target.origin.starts_with("http://") {
            Route::Direct
        } else {
            match route.as_str() {
                "direct" => Route::Direct,
                "proxy" => match st.ensure_active_proxy_endpoint()? {
                    Some(ep) => Route::Proxy(ep),
                    None => {
                        let sys_info = detect_system_proxy();
                        if sys_info.detected {
                            Route::System
                        } else {
                            return Ok(ProbeSignal {
                                status: None,
                                error_code: Some("missing-config".into()),
                                latency_ms: None,
                                detail: Some("No proxy is configured or running.".into()),
                            });
                        }
                    }
                },
                _ => return Err("EINVAL: ai_net_probe: route must be \"direct\" or \"proxy\"".into()),
            }
        };

        Ok(doctor::probe_signal(&url, key, resolved_route, &AtomicBool::new(false)))
    })
    .await
}
