//! Tauri commands of the local AI layer. The webview never talks to the model server (the CSP does not allow
//! localhost and stays closed): every request goes webview -> command -> Rust -> 127.0.0.1.
//!
//! Events: `ai://download` (`Progress`), `ai://server` (`ServerStatus`), `ai://infill` (`InfillEvent`).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, State};

use super::dirs::AiDirs;
use super::hash::CANCELLED;
use super::infill::{build_completion_body, build_infill_body, infill_unsupported, parse_piece, InfillParams};
use super::localhttp::{self, Flow, SseParser};
use super::manifest::{self, Catalog, FimMode, ModelEntry};
use super::network::config::{self as net_config, NetworkConfig, NetworkMode, ProxyEndpoint};
use super::network::xray_process::XrayManager;
use super::provision::{self, EngineStatus, LocalModel, ModelStatus, Progress};
use super::server::{Conn, Emit, Launch, ServerConfig, ServerManager, ServerStatus};
use super::{gguf, sys};
use crate::events;
use crate::paths::{to_frontend, to_native, AppPaths};
use crate::util::{blocking, validate_id};

pub const DOWNLOAD_EVENT: &str = "ai://download";
pub const SERVER_EVENT: &str = "ai://server";
pub const INFILL_EVENT: &str = "ai://infill";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

pub struct AiState {
    dirs: AiDirs,
    server: ServerManager,
    xray: XrayManager,
    jobs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    progress: Mutex<HashMap<String, Progress>>,
}

impl AiState {
    pub fn new(app: AppHandle, paths: &AppPaths) -> Self {
        let a = app.clone();
        let emit: Emit = Arc::new(move |s: &ServerStatus| events::emit_json(&a, SERVER_EVENT, s));
        let a2 = app.clone();
        let xray_emit: Arc<dyn Fn(&super::network::xray_process::XrayStatus) + Send + Sync> =
            Arc::new(move |s: &super::network::xray_process::XrayStatus| events::emit_json(&a2, super::network::commands::XRAY_STATUS_EVENT, s));
        AiState {
            dirs: AiDirs::from_paths(paths),
            server: ServerManager::new(emit),
            xray: XrayManager::new(xray_emit),
            jobs: Mutex::new(HashMap::new()),
            progress: Mutex::new(HashMap::new()),
        }
    }

    fn publish(&self, app: &AppHandle, p: Progress) {
        {
            let mut map = lock(&self.progress);
            if p.state == "ready" || p.state == "cancelled" {
                map.remove(&p.target);
            } else {
                map.insert(p.target.clone(), p.clone());
            }
        }
        events::emit_json(app, DOWNLOAD_EVENT, &p);
    }

    /// Application exit: cancel downloads / requests and make sure no model or Xray process survives.
    pub fn shutdown_blocking(&self) {
        for f in lock(&self.jobs).values() {
            f.store(true, Ordering::Release);
        }
        self.server.shutdown_blocking();
        self.xray.shutdown_blocking();
    }
}

type St<'a> = State<'a, Arc<AiState>>;

impl AiState {
    pub(crate) fn dirs(&self) -> &AiDirs {
        &self.dirs
    }

    pub(crate) fn server(&self) -> &ServerManager {
        &self.server
    }

    pub(crate) fn xray(&self) -> &XrayManager {
        &self.xray
    }

    pub(crate) fn network_config(&self) -> NetworkConfig {
        net_config::read_config(&self.dirs.data.join("ai").join("network.json")).unwrap_or_default()
    }

    /// Resolves the active explicit proxy endpoint (Manual HTTP/SOCKS5, running Built-in Xray, or legacy `providers.json` proxy).
    /// When `mode == Xray` and `xray_auto_start` is enabled with an active profile, starts Built-in Xray on demand.
    /// Returns `Ok(None)` when mode is `Direct`, `System`, or `Xray` not started (and auto-start is off).
    pub(crate) fn ensure_active_proxy_endpoint(&self) -> Result<Option<ProxyEndpoint>, String> {
        let cfg = self.network_config();
        match cfg.mode {
            NetworkMode::Direct => Ok(None),
            NetworkMode::System => Ok(None),
            NetworkMode::Xray => {
                if let Some(port) = self.xray.active_port() {
                    return Ok(Some(ProxyEndpoint::Http(format!("http://127.0.0.1:{port}"))));
                }
                if cfg.xray_auto_start && cfg!(windows) {
                    if let Some(pid) = cfg.xray_active_profile.as_deref() {
                        if let (Ok(profile), Ok(exe)) = (
                            super::network::xray_store::load_profile_secret(&self.dirs, pid),
                            super::network::xray_store::xray_exe(&self.dirs),
                        ) {
                            let started = self.xray.start(pid, &profile, &exe, &self.dirs.xray_cache())?;
                            if let Some(port) = started.port {
                                return Ok(Some(ProxyEndpoint::Http(format!("http://127.0.0.1:{port}"))));
                            }
                        }
                    }
                }
                Ok(None)
            }
            NetworkMode::Manual => {
                let (host, port) = net_config::validate_host_port(&cfg.manual_host, cfg.manual_port)?;
                match cfg.manual_kind {
                    super::network::config::ManualProxyKind::Http => {
                        let host_fmt = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host };
                        Ok(Some(ProxyEndpoint::Http(format!("http://{host_fmt}:{port}"))))
                    }
                    super::network::config::ManualProxyKind::Socks5 => {
                        let auth = net_config::load_manual_auth(&self.dirs.secrets()).ok().flatten();
                        Ok(Some(ProxyEndpoint::Socks5 {
                            host,
                            port,
                            username: auth.as_ref().map(|a| a.username.clone()),
                            password: auth.as_ref().map(|a| a.password.clone()),
                        }))
                    }
                }
            }
        }
    }

    /// A cancel flag under `key`, registered with the other jobs so that application exit cancels it too.
    pub(crate) fn begin_job(&self, key: &str) -> Result<Arc<AtomicBool>, String> {
        let mut jobs = lock(&self.jobs);
        if jobs.contains_key(key) {
            return Err(format!("EINVAL: job {key:?} is already running"));
        }
        let flag = Arc::new(AtomicBool::new(false));
        jobs.insert(key.to_string(), flag.clone());
        Ok(flag)
    }

    pub(crate) fn end_job(&self, key: &str) {
        lock(&self.jobs).remove(key);
    }

    pub(crate) fn cancel_job(&self, key: &str) {
        if let Some(f) = lock(&self.jobs).get(key) {
            f.store(true, Ordering::Release);
        }
    }

    /// Starts the local model server on demand (same process as inline completion) and returns its loopback port and key.
    pub(crate) fn ensure_local(&self, req: &StartRequest, cancel: &AtomicBool) -> Result<Conn, String> {
        let (cfg, launch, _) = prepare(self, req)?;
        let conn = self.server.ensure(&cfg, &launch, cancel)?;
        self.server.touch();
        Ok(conn)
    }

    /// Keeps the idle timer from stopping the server during a long local answer.
    pub(crate) fn touch_local(&self) {
        self.server.touch();
    }
}

// ------------------------------------------------------------------------------------------
// Status / catalog
// ------------------------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    pub allowed: bool,
    pub reason: Option<String>,
    pub platform_supported: bool,
    pub data_dir: String,
    pub engine: EngineStatus,
    pub models: Vec<ModelStatus>,
    pub server: ServerStatus,
    pub downloads: Vec<Progress>,
    pub free_disk_bytes: Option<u64>,
    pub free_ram_bytes: Option<u64>,
}

#[tauri::command]
pub async fn ai_catalog() -> Result<Catalog, String> {
    manifest::catalog().cloned()
}

#[tauri::command]
pub async fn ai_status(state: St<'_>) -> Result<AiStatus, String> {
    let st = state.inner().clone();
    blocking(move || {
        let c = manifest::catalog()?;
        let gate = st.dirs.gate();
        Ok(AiStatus {
            allowed: gate.is_ok() && cfg!(windows),
            reason: gate.err().or_else(|| (!cfg!(windows)).then(|| "The local model engine is only provided for 64-bit Windows.".to_string())),
            platform_supported: cfg!(windows),
            data_dir: to_frontend(&st.dirs.data),
            engine: provision::engine_status(&st.dirs, c),
            models: c.models.iter().map(|m| provision::model_status(&st.dirs, m)).collect(),
            server: st.server.status(),
            downloads: lock(&st.progress).values().cloned().collect(),
            free_disk_bytes: sys::free_disk_bytes(&st.dirs.data),
            free_ram_bytes: sys::free_ram_bytes(),
        })
    })
    .await
}

#[tauri::command]
pub async fn ai_list_models(state: St<'_>) -> Result<Vec<LocalModel>, String> {
    let st = state.inner().clone();
    blocking(move || Ok(provision::list_local(&st.dirs, manifest::catalog()?))).await
}

// ------------------------------------------------------------------------------------------
// Downloads
// ------------------------------------------------------------------------------------------

fn start_job<F>(app: AppHandle, st: Arc<AiState>, key: String, work: F) -> Result<(), String>
where
    F: FnOnce(&AiDirs, &AtomicBool, &mut dyn FnMut(Progress)) -> Result<(), String> + Send + 'static,
{
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut jobs = lock(&st.jobs);
        if jobs.contains_key(&key) {
            return Ok(()); // already running: join it (progress events keep coming)
        }
        jobs.insert(key.clone(), cancel.clone());
    }
    drop(tauri::async_runtime::spawn_blocking(move || {
        let result = {
            let mut report = |p: Progress| st.publish(&app, p);
            work(&st.dirs, &*cancel, &mut report)
        };
        let fin = match result {
            Ok(()) => None,
            Err(e) if e == CANCELLED => Some(Progress::new(&key, "cancelled", "Cancelled")),
            Err(e) => {
                log::error!("ai job {key} failed: {e}");
                let mut p = Progress::new(&key, "failed", "Failed");
                p.error = Some(e);
                Some(p)
            }
        };
        lock(&st.jobs).remove(&key);
        if let Some(p) = fin {
            st.publish(&app, p);
        }
    }));
    Ok(())
}

#[tauri::command]
pub async fn ai_download_engine(app: AppHandle, state: St<'_>) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("The local model engine is only provided for 64-bit Windows.".into());
    }
    state.inner().dirs.gate()?;
    start_job(app, state.inner().clone(), "engine".into(), |d, cancel, report| install_engine_job(d, cancel, report))
}

fn install_engine_job(d: &AiDirs, cancel: &AtomicBool, report: &mut dyn FnMut(Progress)) -> Result<(), String> {
    provision::install_engine(d, manifest::catalog()?, cancel, report)
}

#[tauri::command]
pub async fn ai_download_model(app: AppHandle, state: St<'_>, model_id: String) -> Result<(), String> {
    let c = manifest::catalog()?;
    let entry = manifest::model(c, &model_id).ok_or_else(|| format!("EINVAL: unknown model {model_id:?}"))?;
    if !entry.enabled {
        return Err(format!("This model is disabled: {}", entry.disabled_reason.clone().unwrap_or_default()));
    }
    state.inner().dirs.gate()?;
    start_job(app, state.inner().clone(), format!("model:{model_id}"), move |d, cancel, report| provision::download_model(d, &entry, cancel, report).map(|_| ()))
}

#[tauri::command]
pub async fn ai_cancel_download(state: St<'_>, target: String) -> Result<(), String> {
    if let Some(f) = lock(&state.jobs).get(&target) {
        f.store(true, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_import_model(app: AppHandle, state: St<'_>, path: String) -> Result<(), String> {
    let src = to_native(&path)?;
    state.inner().dirs.gate()?;
    start_job(app, state.inner().clone(), "import".into(), move |d, cancel, report| provision::import_model(d, &src, cancel, report).map(|_| ()))
}

// ------------------------------------------------------------------------------------------
// Server
// ------------------------------------------------------------------------------------------

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StartRequest {
    /// `name.gguf` or `imported/name.gguf` inside data/models
    pub model_file: String,
    /// 0 = automatic (half of the logical cores, at most 8)
    #[serde(default)]
    pub threads: u32,
    #[serde(default = "default_context")]
    pub context: u32,
    /// 0 = never stop because of inactivity
    #[serde(default = "default_idle")]
    pub idle_minutes: u32,
    /// Only for a model that is not in the catalog: id of a catalog model whose FIM tokens it uses (sent through `/completion`).
    /// `None` = the GGUF carries its own FIM tokens (`/infill`).
    #[serde(default)]
    pub fim_from: Option<String>,
}

fn default_context() -> u32 {
    4096
}
fn default_idle() -> u32 {
    10
}

fn auto_threads() -> u32 {
    let n = std::thread::available_parallelism().map(|n| n.get() as u32).unwrap_or(2);
    (n / 2).clamp(1, 8)
}

fn prepare(st: &AiState, req: &StartRequest) -> Result<(ServerConfig, Launch, Option<ModelEntry>), String> {
    st.dirs.gate()?;
    if !cfg!(windows) {
        return Err("The local model engine is only provided for 64-bit Windows.".into());
    }
    let c = manifest::catalog()?;
    let exe = provision::engine_exe(&st.dirs, c)?;
    let model_path = st.dirs.resolve_model(&req.model_file)?;
    gguf::check_header(&model_path)?;
    let bytes = std::fs::metadata(&model_path).map(|m| m.len()).map_err(|e| e.to_string())?;
    let entry = c.models.iter().find(|m| m.file == req.model_file).cloned();
    let cfg = ServerConfig {
        model_path,
        model_file: req.model_file.clone(),
        model_bytes: bytes,
        threads: if req.threads == 0 { auto_threads() } else { req.threads },
        context: req.context.clamp(512, 32768),
        idle_minutes: req.idle_minutes.min(24 * 60),
    };
    let launch = Launch { engine_dir: exe.parent().map(|p| p.to_path_buf()).unwrap_or_default(), exe, cache_dir: st.dirs.llama_cache.clone(), log_path: st.dirs.server_log() };
    Ok((cfg, launch, entry))
}

#[tauri::command]
pub async fn ai_start(state: St<'_>, request: StartRequest) -> Result<ServerStatus, String> {
    let st = state.inner().clone();
    blocking(move || {
        let (cfg, launch, _) = prepare(&st, &request)?;
        st.server.ensure(&cfg, &launch, &AtomicBool::new(false))?;
        Ok(st.server.status())
    })
    .await
}

#[tauri::command]
pub async fn ai_stop(state: St<'_>) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || {
        for (k, f) in lock(&st.jobs).iter() {
            if k.starts_with("infill:") {
                f.store(true, Ordering::Release);
            }
        }
        st.server.stop();
        Ok(())
    })
    .await
}

// ------------------------------------------------------------------------------------------
// Infill
// ------------------------------------------------------------------------------------------

#[derive(Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct InfillRequest {
    pub request_id: String,
    #[serde(flatten)]
    pub server: StartRequest,
    pub params: InfillParams,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct InfillEvent {
    pub request_id: String,
    /// delta | done | error | cancelled
    pub kind: String,
    pub text: Option<String>,
    pub message: Option<String>,
    pub tokens_predicted: Option<u64>,
    pub tokens_evaluated: Option<u64>,
    pub startup_ms: Option<u64>,
    pub generate_ms: Option<u64>,
    pub endpoint: Option<String>,
}

impl InfillEvent {
    fn new(id: &str, kind: &str) -> Self {
        InfillEvent { request_id: id.into(), kind: kind.into(), ..InfillEvent::default() }
    }
}

struct CallResult {
    status: u16,
    raw: String,
    error: Option<String>,
    tokens_predicted: Option<u64>,
    tokens_evaluated: Option<u64>,
}

fn call(conn: &Conn, path: &str, body: &Value, cancel: &AtomicBool, id: &str, on_event: &mut dyn FnMut(InfillEvent)) -> Result<CallResult, String> {
    let mut sse = SseParser::default();
    let mut res = CallResult { status: 0, raw: String::new(), error: None, tokens_predicted: None, tokens_evaluated: None };
    let mut finished = false;
    let payload = body.to_string();
    let status = localhttp::request(conn.port, "POST", path, Some(&conn.key), Some(&payload), cancel, Duration::from_secs(120), &mut |bytes| {
        if res.raw.len() < 8192 {
            res.raw.push_str(&String::from_utf8_lossy(bytes));
        }
        for data in sse.feed(bytes) {
            if let Some(p) = parse_piece(&data) {
                if let Some(e) = p.error {
                    res.error = Some(e);
                    finished = true;
                    continue;
                }
                if !p.content.is_empty() {
                    let mut ev = InfillEvent::new(id, "delta");
                    ev.text = Some(p.content);
                    on_event(ev);
                }
                if p.stop {
                    res.tokens_predicted = p.tokens_predicted;
                    res.tokens_evaluated = p.tokens_evaluated;
                    finished = true;
                }
            }
        }
        if finished {
            Flow::Stop
        } else {
            Flow::Continue
        }
    })?;
    res.status = status;
    if status != 200 && res.error.is_none() {
        res.error = parse_piece(res.raw.trim()).and_then(|p| p.error);
    }
    Ok(res)
}

struct InfillStats {
    startup_ms: u64,
    generate_ms: u64,
    tokens_predicted: Option<u64>,
    tokens_evaluated: Option<u64>,
    endpoint: String,
}

fn run_infill(st: &AiState, req: &InfillRequest, cancel: &AtomicBool, on_event: &mut dyn FnMut(InfillEvent)) -> Result<InfillStats, String> {
    let t0 = Instant::now();
    let (cfg, launch, entry) = prepare(st, &req.server)?;
    let conn = st.server.ensure(&cfg, &launch, cancel)?;
    let startup_ms = t0.elapsed().as_millis() as u64;
    st.server.touch();
    let t1 = Instant::now();
    // A custom (not catalog) model may borrow the FIM tokens of a catalog family chosen by the user.
    let custom: Option<ModelEntry> = if entry.is_none() { req.server.fim_from.as_deref().and_then(|fid| manifest::model(manifest::catalog().ok()?, fid)) } else { None };
    let tmpl_src: Option<&ModelEntry> = entry.as_ref().or(custom.as_ref());
    let mode = match (&entry, &custom) {
        (Some(e), _) => e.fim.mode,
        (None, Some(_)) => FimMode::Completion,
        _ => FimMode::Infill,
    };
    let tmpl_stop: Vec<String> = tmpl_src.map(|e| e.fim.template.stop.clone()).unwrap_or_default();
    let id = req.request_id.as_str();
    let (mut path, body) = match (mode, tmpl_src) {
        (FimMode::Completion, Some(e)) => ("/completion", build_completion_body(&req.params, &e.fim.template)),
        _ => ("/infill", build_infill_body(&req.params, &tmpl_stop)),
    };
    let mut r = call(&conn, path, &body, cancel, id, on_event)?;
    if path == "/infill" && r.status != 200 && infill_unsupported(r.status, &r.raw) {
        let Some(e) = tmpl_src else {
            return Err("This model does not support fill-in-the-middle (the server rejected /infill) and it is not in the catalog, so there is no known prompt template for it. Use one of the catalog models or a GGUF that includes FIM tokens.".into());
        };
        path = "/completion";
        r = call(&conn, path, &build_completion_body(&req.params, &e.fim.template), cancel, id, on_event)?;
    }
    st.server.touch();
    if r.status == 401 {
        return Err("The model server rejected the request (authentication). Restart the model server.".into());
    }
    if r.status != 200 || r.error.is_some() {
        return Err(r.error.unwrap_or_else(|| format!("the model server answered HTTP {}", r.status)));
    }
    Ok(InfillStats { startup_ms, generate_ms: t1.elapsed().as_millis() as u64, tokens_predicted: r.tokens_predicted, tokens_evaluated: r.tokens_evaluated, endpoint: path.to_string() })
}

fn finish_event(id: &str, result: Result<InfillStats, String>) -> InfillEvent {
    match result {
        Ok(s) => {
            let mut e = InfillEvent::new(id, "done");
            e.tokens_predicted = s.tokens_predicted;
            e.tokens_evaluated = s.tokens_evaluated;
            e.startup_ms = Some(s.startup_ms);
            e.generate_ms = Some(s.generate_ms);
            e.endpoint = Some(s.endpoint);
            e
        }
        Err(m) if m == CANCELLED => InfillEvent::new(id, "cancelled"),
        Err(m) => {
            let mut e = InfillEvent::new(id, "error");
            e.message = Some(m);
            e
        }
    }
}

/// Starts a streaming fill-in-the-middle request and returns immediately; results arrive as `ai://infill`
/// events carrying `requestId`. Starts the model server on demand.
#[tauri::command]
pub async fn ai_infill(app: AppHandle, state: St<'_>, request: InfillRequest) -> Result<(), String> {
    validate_id("ai_infill", &request.request_id)?;
    let st = state.inner().clone();
    let key = format!("infill:{}", request.request_id);
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let mut jobs = lock(&st.jobs);
        if jobs.contains_key(&key) {
            return Err(format!("EINVAL: ai_infill: request id {:?} is already in use", request.request_id));
        }
        jobs.insert(key.clone(), cancel.clone());
    }
    drop(tauri::async_runtime::spawn_blocking(move || {
        let id = request.request_id.clone();
        let result = run_infill(&st, &request, &*cancel, &mut |ev| events::emit_json(&app, INFILL_EVENT, &ev));
        lock(&st.jobs).remove(&key);
        events::emit_json(&app, INFILL_EVENT, &finish_event(&id, result));
    }));
    Ok(())
}

#[tauri::command]
pub async fn ai_infill_cancel(state: St<'_>, request_id: String) -> Result<(), String> {
    if let Some(f) = lock(&state.jobs).get(&format!("infill:{request_id}")) {
        f.store(true, Ordering::Release);
    }
    Ok(())
}

#[tauri::command]
pub async fn ai_verify_model(app: AppHandle, state: St<'_>, model_id: String) -> Result<(), String> {
    let c = manifest::catalog()?;
    let entry = manifest::model(c, &model_id).ok_or_else(|| format!("EINVAL: unknown model {model_id:?}"))?;
    state.inner().dirs.gate()?;
    start_job(app, state.inner().clone(), format!("verify:{model_id}"), move |d, cancel, report| provision::verify_existing(d, &entry, cancel, report))
}

/// Deletes a model file; the model server is stopped first when it is the one in use.
#[tauri::command]
pub async fn ai_delete_model(state: St<'_>, file: String) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || {
        let cur = st.server.status();
        if cur.state != "stopped" && cur.model_file.as_deref() == Some(file.as_str()) {
            st.server.stop();
        }
        provision::delete_model(&st.dirs, &file)
    })
    .await
}

/// Opens `data/models/` in the file manager (created when missing) so that a model can be copied there by hand.
#[tauri::command]
pub async fn ai_open_models_dir(state: St<'_>) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || {
        st.dirs.gate()?; // fallback (%APPDATA%) mode: nothing is created outside the program folder
        std::fs::create_dir_all(&st.dirs.models).map_err(|e| format!("cannot create {}: {e}", st.dirs.models.display()))?;
        open_folder(&st.dirs.models)
    })
    .await
}

#[cfg(windows)]
fn open_folder(p: &std::path::Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    std::process::Command::new("explorer.exe").arg(p).creation_flags(0x0800_0000).spawn().map(|_| ()).map_err(|e| format!("cannot open {}: {e}", p.display()))
}

#[cfg(not(windows))]
fn open_folder(_p: &std::path::Path) -> Result<(), String> {
    Err("Opening the folder is only supported on Windows.".into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessInfo {
    pub pid: Option<u32>,
    pub rss_bytes: Option<u64>,
}

/// Memory (working set) of the running model process; `pid: null` when no model process is running.
#[tauri::command]
pub async fn ai_process_info(state: St<'_>) -> Result<ProcessInfo, String> {
    let st = state.inner().clone();
    blocking(move || {
        let pid = st.server.status().pid;
        Ok(ProcessInfo { pid, rss_bytes: pid.and_then(sys::process_rss_bytes) })
    })
    .await
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub text: String,
    pub message: String,
    pub startup_ms: u64,
    pub generate_ms: u64,
    pub endpoint: Option<String>,
}

/// "Test model": starts the server if needed and completes a tiny C# snippet. Reports timings.
#[tauri::command]
pub async fn ai_test(state: St<'_>, request: StartRequest) -> Result<TestResult, String> {
    let st = state.inner().clone();
    blocking(move || {
        let req = InfillRequest {
            request_id: "test".into(),
            server: request,
            params: InfillParams { prefix: "public static int Add(int a, int b)\n{\n    return ".into(), suffix: "\n}\n".into(), max_tokens: 16, temperature: 0.0, stop: vec![], extra: vec![] },
        };
        let mut text = String::new();
        let out = run_infill(&st, &req, &AtomicBool::new(false), &mut |ev| {
            if let Some(t) = ev.text {
                text.push_str(&t);
            }
        });
        Ok(match out {
            Ok(s) => {
                let trimmed = text.trim().to_string();
                let ok = !trimmed.is_empty();
                TestResult {
                    ok,
                    message: if ok { format!("OK: the model answered in {} ms (start-up {} ms)", s.generate_ms, s.startup_ms) } else { "The model started but produced an empty completion.".into() },
                    text: trimmed,
                    startup_ms: s.startup_ms,
                    generate_ms: s.generate_ms,
                    endpoint: Some(s.endpoint),
                }
            }
            Err(e) => TestResult { ok: false, text, message: e, startup_ms: 0, generate_ms: 0, endpoint: None },
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_deserialize_with_defaults() {
        let r: InfillRequest = serde_json::from_str(r#"{"requestId":"a1","modelFile":"x.gguf","params":{"prefix":"a","suffix":"b"}}"#).unwrap();
        assert_eq!((r.server.threads, r.server.context, r.server.idle_minutes), (0, 4096, 10));
        assert_eq!(r.params.max_tokens, 64);
        let s: StartRequest = serde_json::from_str(r#"{"modelFile":"imported/y.gguf","threads":2,"context":2048,"idleMinutes":0}"#).unwrap();
        assert_eq!((s.threads, s.idle_minutes), (2, 0));
    }

    #[test]
    fn finish_events() {
        let e = finish_event("r", Err(CANCELLED.to_string()));
        assert_eq!(e.kind, "cancelled");
        let e = finish_event("r", Err("boom".to_string()));
        assert_eq!((e.kind.as_str(), e.message.as_deref()), ("error", Some("boom")));
    }

    #[test]
    fn thread_default_is_bounded() {
        let t = auto_threads();
        assert!((1..=8).contains(&t));
    }
}
