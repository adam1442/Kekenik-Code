//! Tauri surface of the network layer (`ai_net_*`, `ai_xray_*`). Event: `ai://xray` (download progress).
//! Links, subscription addresses and passwords go from the webview to here and never come back.

use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard};

use serde::Serialize;
use tauri::{AppHandle, State};

use super::config::{self, Mode, NetworkConfig, Policy, Via};
use super::store::{self, ProfileInfo, Store, SubscriptionInfo};
use super::xray::{self, XrayManager, XrayStatus};
use super::{links, probe};
use crate::ai::commands::AiState;
use crate::ai::remote::{config as providers, http::Route, secrets};
use crate::events;
use crate::util::blocking;

pub const XRAY_EVENT: &str = "ai://xray";
const DOWNLOAD_JOB: &str = "xray-download";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

/// Lives inside `AiState`. Creating it starts nothing.
#[derive(Default)]
pub struct NetState {
    pub xray: XrayManager,
    /// One reader / writer of the encrypted server file at a time.
    store: Mutex<()>,
}

struct Files {
    data: PathBuf,
    network: PathBuf,
    providers: PathBuf,
    secrets: PathBuf,
    store: PathBuf,
    xray_root: PathBuf,
    downloads: PathBuf,
}

fn files(st: &AiState) -> Result<Files, String> {
    let d = st.dirs();
    d.gate()?;
    Ok(Files {
        data: d.data.clone(),
        network: d.data.join("ai").join("network.json"),
        providers: d.data.join("ai").join("providers.json"),
        secrets: d.data.join("secrets"),
        store: d.data.join("secrets").join("xray.bin"),
        xray_root: d.xray_root(),
        downloads: d.downloads.clone(),
    })
}

pub(crate) fn system_proxy_exists() -> bool {
    crate::ai::net::env_proxy() || crate::ai::net::windows_proxy("https").is_some()
}

fn network_config(f: &Files) -> Result<NetworkConfig, String> {
    let user = providers::read_user(&f.providers)?;
    config::load(&f.network, user.get("proxy").and_then(|v| v.as_str()))
}

/// Turns a decision into a transport route; starts the built-in Xray if that is the way.
fn open(st: &AiState, f: &Files, c: &NetworkConfig, via: Via, cancel: &AtomicBool) -> Result<Route, String> {
    Ok(match via {
        Via::Direct => Route::Direct,
        Via::System => Route::System,
        Via::Proxy(url) => Route::Proxy(url),
        Via::Xray => {
            debug_assert_eq!(c.mode, Mode::Xray);
            let exe = xray::installed_exe(&f.xray_root).ok_or("Xray is not installed yet (AI > Network)")?;
            let s = {
                let _guard = lock(&st.net.store);
                store::load(&f.store)?
            };
            let p = s.active_profile().ok_or("no server is selected for the built-in Xray (AI > Network)")?;
            Route::Proxy(st.net.xray.ensure(&exe, &p.id, &p.outbound, cancel)?)
        }
    })
}

/// The route of one provider request (`ai_http_start`). `requested` is the router's choice.
pub(crate) fn route_for(st: &AiState, provider_id: &str, requested: Option<&str>, cancel: &AtomicBool) -> Result<Route, String> {
    let f = files(st)?;
    let c = network_config(&f)?;
    let via = config::resolve(&c, provider_id, requested, system_proxy_exists())?;
    open(st, &f, &c, via, cancel)
}

/// What the router needs to know.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RouterNetwork {
    pub mode: Mode,
    /// A proxy retry is possible.
    pub proxy_ready: bool,
    pub providers: std::collections::BTreeMap<String, Policy>,
}

pub(crate) fn router_network(st: &AiState) -> Result<RouterNetwork, String> {
    let f = files(st)?;
    let c = network_config(&f)?;
    let proxy_ready = match c.mode {
        Mode::Direct => false,
        Mode::System => system_proxy_exists(),
        Mode::Manual => true,
        // The encrypted file is not opened here: a missing server shows up as a clear error on use.
        Mode::Xray => xray::installed_exe(&f.xray_root).is_some() && f.store.is_file(),
    };
    Ok(RouterNetwork { mode: c.mode, proxy_ready, providers: c.providers })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct XrayInfo {
    installed: bool,
    tag: &'static str,
    asset: &'static str,
    status: XrayStatus,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NetStatus {
    config: NetworkConfig,
    system_proxy: bool,
    xray: XrayInfo,
    profiles: Vec<ProfileInfo>,
    subscriptions: Vec<SubscriptionInfo>,
    active: Option<String>,
    store_error: Option<String>,
}

type St<'a> = State<'a, Arc<AiState>>;

/// Runs `op` on a worker thread with the shared state.
async fn with<T: Send + 'static>(state: St<'_>, op: impl FnOnce(&AiState, Files) -> Result<T, String> + Send + 'static) -> Result<T, String> {
    let st = state.inner().clone();
    blocking(move || {
        let f = files(&st)?;
        op(&st, f)
    })
    .await
}

/// Load, change, save.
fn edit<T>(st: &AiState, file: &Path, op: impl FnOnce(&mut Store) -> Result<T, String>) -> Result<T, String> {
    let _guard = lock(&st.net.store);
    let mut s = store::load(file)?;
    let out = op(&mut s)?;
    store::save(file, &s)?;
    Ok(out)
}

/// Stops the process when it no longer runs the selected server.
fn stop_if_stale(st: &AiState, s: &Store) {
    let running = st.net.xray.status().profile_id;
    if running.is_some() && running != s.active {
        st.net.xray.stop();
    }
}

#[tauri::command]
pub async fn ai_net_state(state: St<'_>) -> Result<NetStatus, String> {
    with(state, |st, f| {
        // A damaged network.json must not lock the user out of the page: show the defaults and say so.
        // (Requests keep failing until it is saved again, so nothing silently changes its route.)
        let (c, config_error) = match network_config(&f) {
            Ok(c) => (c, None),
            Err(e) => (NetworkConfig::default(), Some(format!("{e}. Choose a network mode to replace it."))),
        };
        let loaded = {
            let _guard = lock(&st.net.store);
            store::load(&f.store)
        };
        let (s, store_error) = match loaded {
            Ok(s) => (s, None),
            Err(e) => (Store::default(), Some(e)),
        };
        Ok(NetStatus {
            config: c,
            system_proxy: system_proxy_exists(),
            xray: XrayInfo { installed: xray::installed_exe(&f.xray_root).is_some(), tag: xray::TAG, asset: xray::ASSET, status: st.net.xray.status() },
            profiles: s.profiles.iter().map(|p| p.info()).collect(),
            subscriptions: s.subscriptions.iter().map(|x| SubscriptionInfo { id: x.id.clone(), name: x.name.clone() }).collect(),
            active: s.active,
            store_error: config_error.or(store_error),
        })
    })
    .await
}

#[tauri::command]
pub async fn ai_net_save_config(state: St<'_>, config: NetworkConfig) -> Result<(), String> {
    with(state, move |st, f| {
        config::save(&f.network, &config)?;
        if config.mode != Mode::Xray {
            st.net.xray.stop();
        }
        Ok(())
    })
    .await
}

/// `path`: `direct` | `proxy`. Sends `GET /models` (no code, no chat); the saved key goes only to its own address.
#[tauri::command]
pub async fn ai_net_probe(state: St<'_>, provider_id: String, path: String) -> Result<probe::ProbeResult, String> {
    with(state, move |st, f| {
        let user = providers::read_user(&f.providers)?;
        let catalog = providers::merge(&providers::builtin()?, &user);
        let target = match providers::target(&catalog, &provider_id) {
            Ok(t) => t,
            Err(e) => return Ok(probe::failed("setup", e)),
        };
        let key = match secrets::key_for(&f.secrets, &provider_id, &target.origin) {
            Ok(k) => k,
            Err(e) => return Ok(probe::failed("setup", e)),
        };
        let c = network_config(&f)?;
        let route = if path != "proxy" {
            Route::Direct
        } else {
            if target.origin.starts_with("http://") {
                return Ok(probe::failed("setup", "a local server is never reached through a proxy"));
            }
            let via = match config::proxy_of(&c, system_proxy_exists()) {
                Ok(v) => v,
                Err(e) => return Ok(probe::failed("setup", e)),
            };
            if c.mode == Mode::Manual && !probe::listening(&c.manual.host, c.manual.port) {
                return Ok(probe::failed("proxy", "nothing is listening at the proxy address"));
            }
            match open(st, &f, &c, via, &AtomicBool::new(false)) {
                Ok(r) => r,
                Err(e) => return Ok(probe::failed("proxy", e)),
            }
        };
        let result = probe::probe(&format!("{}/models", target.base_url), key.as_deref(), &route);
        st.net.xray.touch();
        Ok(result)
    })
    .await
}

#[derive(Serialize)]
pub struct ImportResult {
    added: usize,
    errors: Vec<String>,
}

#[tauri::command]
pub async fn ai_xray_import(state: St<'_>, text: String) -> Result<ImportResult, String> {
    with(state, move |st, f| {
        let parsed = links::parse(&text)?;
        let added = edit(st, &f.store, |s| s.add(parsed.servers, None))?;
        Ok(ImportResult { added, errors: parsed.errors })
    })
    .await
}

/// A JSON configuration or a text file with links, picked by the user.
#[tauri::command]
pub async fn ai_xray_import_file(state: St<'_>, path: String) -> Result<ImportResult, String> {
    with(state, move |st, f| {
        let path = crate::paths::to_native(&path)?;
        let size = std::fs::metadata(&path).map_err(|e| format!("cannot read the file: {e}"))?.len();
        if size > links::MAX_INPUT as u64 {
            return Err("the file is too large".into());
        }
        let text = std::fs::read_to_string(&path).map_err(|e| format!("cannot read the file: {e}"))?;
        let parsed = links::parse(&text)?;
        let added = edit(st, &f.store, |s| s.add(parsed.servers, None))?;
        Ok(ImportResult { added, errors: parsed.errors })
    })
    .await
}

/// Direct (or the system proxy) first, then through the configured proxy: the subscription host is often blocked.
fn download_subscription(st: &AiState, f: &Files, url: &str) -> Result<links::Parsed, String> {
    if !url.to_ascii_lowercase().starts_with("https://") {
        return Err("a subscription address must start with https://".into());
    }
    let c = network_config(f)?;
    let first = if c.mode == Mode::System { Route::System } else { Route::Direct };
    let text = probe::fetch_text(url, &first, links::MAX_INPUT).or_else(|e| match config::proxy_of(&c, false) {
        Ok(via) => open(st, f, &c, via, &AtomicBool::new(false)).and_then(|route| probe::fetch_text(url, &route, links::MAX_INPUT)).map_err(|_| e),
        Err(_) => Err(e),
    })?;
    links::parse(&text)
}

/// Adds (`url`) or refreshes (`id`) a subscription.
#[tauri::command]
pub async fn ai_xray_subscription(state: St<'_>, id: Option<String>, name: Option<String>, url: Option<String>) -> Result<ImportResult, String> {
    with(state, move |st, f| {
        let url = match (id, url) {
            (Some(id), _) => {
                let _guard = lock(&st.net.store);
                store::load(&f.store)?.subscriptions.into_iter().find(|s| s.id == id).ok_or("this subscription is not saved any more")?.url
            }
            (None, Some(url)) => url.trim().to_string(),
            (None, None) => return Err("EINVAL: ai_xray_subscription: id or url is required".into()),
        };
        let parsed = download_subscription(st, &f, &url)?;
        let added = edit(st, &f.store, |s| {
            let added = s.set_subscription(name.as_deref().unwrap_or(""), &url, parsed.servers)?;
            stop_if_stale(st, s);
            Ok(added)
        })?;
        Ok(ImportResult { added, errors: parsed.errors })
    })
    .await
}

/// `kind`: `server` | `subscription`.
#[tauri::command]
pub async fn ai_xray_remove(state: St<'_>, kind: String, id: String) -> Result<(), String> {
    with(state, move |st, f| {
        edit(st, &f.store, |s| {
            match kind.as_str() {
                "server" => s.remove_profile(&id),
                "subscription" => s.remove_subscription(&id),
                _ => return Err("EINVAL: ai_xray_remove: unknown kind".into()),
            }
            stop_if_stale(st, s);
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_select(state: St<'_>, id: String) -> Result<(), String> {
    with(state, move |st, f| {
        edit(st, &f.store, |s| {
            s.profile(&id)?;
            s.active = Some(id.clone());
            stop_if_stale(st, s);
            Ok(())
        })
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_start(state: St<'_>) -> Result<XrayStatus, String> {
    with(state, |st, f| {
        let c = network_config(&f)?;
        if c.mode != Mode::Xray {
            return Err("select \"Built-in Xray\" as the network mode first".into());
        }
        open(st, &f, &c, Via::Xray, &AtomicBool::new(false))?;
        Ok(st.net.xray.status())
    })
    .await
}

#[tauri::command]
pub async fn ai_xray_stop(state: St<'_>) -> Result<(), String> {
    state.net.xray.stop();
    Ok(())
}

#[tauri::command]
pub async fn ai_xray_log(state: St<'_>) -> Result<Vec<String>, String> {
    Ok(state.net.xray.log_lines())
}

/// Round-trip time in milliseconds through one saved server (a temporary instance).
#[tauri::command]
pub async fn ai_xray_latency(state: St<'_>, id: String) -> Result<u64, String> {
    with(state, move |st, f| {
        let exe = xray::installed_exe(&f.xray_root).ok_or("Xray is not installed yet")?;
        let outbound = {
            let _guard = lock(&st.net.store);
            store::load(&f.store)?.profile(&id)?.outbound.clone()
        };
        xray::latency(&exe, &outbound, xray::TEST_URL, &AtomicBool::new(false))
    })
    .await
}

#[derive(Serialize, Clone)]
struct DownloadProgress {
    received: u64,
    total: u64,
}

/// Downloads and installs the pinned release, or installs the ZIP at `zipPath`.
#[tauri::command]
pub async fn ai_xray_install(app: AppHandle, state: St<'_>, zip_path: Option<String>) -> Result<(), String> {
    let cancel = state.begin_job(DOWNLOAD_JOB)?;
    let result = with(state.clone(), move |_, f| {
        std::fs::create_dir_all(&f.data).map_err(|e| format!("cannot create the data folder: {e}"))?;
        match zip_path {
            Some(p) => xray::install_zip(&f.xray_root, &crate::paths::to_native(&p)?, &cancel),
            None => {
                let c = network_config(&f)?;
                let proxy = (c.mode == Mode::Manual).then(|| c.manual.url());
                xray::download_and_install(&f.xray_root, &f.downloads, proxy.as_deref(), &cancel, &mut |received, total| {
                    events::emit_json(&app, XRAY_EVENT, &DownloadProgress { received, total });
                })
            }
        }
    })
    .await;
    state.end_job(DOWNLOAD_JOB);
    result
}

#[tauri::command]
pub async fn ai_xray_cancel(state: St<'_>) -> Result<(), String> {
    state.cancel_job(DOWNLOAD_JOB);
    Ok(())
}
