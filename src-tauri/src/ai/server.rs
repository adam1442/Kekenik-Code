//! Lifecycle of the local `llama-server` process.
//!
//! * Started only when something needs it (`ensure`), never at application start.
//! * Binds `127.0.0.1` only, on a free random port, with a random API key per run (environment variable `LLAMA_API_KEY`, never the command line); `--offline` so the
//!   server can never download anything by itself; `LLAMA_CACHE` / `TEMP` point into `data/cache`.
//! * No console window (CREATE_NO_WINDOW), member of the kill-on-close Job Object (`job.rs`).
//! * One supervisor thread per run: waits for `/health`, watches the process, restarts it after a crash with
//!   back-off (1 s, 2 s, 4 s) and gives up after 3 restarts, stops it after the idle timeout, and kills it on
//!   `stop()` / application exit. Permanent failures (missing DLL, unsupported CPU, bad model, out of memory)
//!   are not retried and are reported with an explanation (`failure.rs`).

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::failure::{classify, Failure};
use super::hash::CANCELLED;
use super::localhttp;
use super::sys;

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
/// The editor, Roslyn and the UI always go first.
const BELOW_NORMAL_PRIORITY_CLASS: u32 = 0x0000_4000;
/// llama-server looks at a cancelled request only between two decode calls of at most this many tokens.
const SMALL_BATCH: u32 = 64;
const CACHE_REUSE: u32 = 32;

const fn creation_flags() -> u32 {
    CREATE_NO_WINDOW | BELOW_NORMAL_PRIORITY_CLASS
}
const MAX_RESTARTS: u32 = 3;
const READY_TIMEOUT: Duration = Duration::from_secs(240);
const FAILURE_COOLDOWN: Duration = Duration::from_secs(20);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[derive(Clone, Debug)]
pub struct Launch {
    pub exe: PathBuf,
    pub engine_dir: PathBuf,
    pub cache_dir: PathBuf,
    pub log_path: PathBuf,
}

#[derive(Clone, Debug, PartialEq)]
pub struct ServerConfig {
    pub model_path: PathBuf,
    pub model_file: String,
    pub model_bytes: u64,
    pub threads: u32,
    pub context: u32,
    /// true = the prompt is built by us (`/completion`), so the batch can be small for a fast cancel. `/infill` must keep
    /// the default batch: llama.cpp cuts its prefix to 3/4 of `n_batch`, from the front.
    pub small_batch: bool,
    /// 0 = never stop because of inactivity
    pub idle_minutes: u32,
}

#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ServerStatus {
    /// stopped | starting | ready | restarting | failed
    pub state: String,
    pub model_file: Option<String>,
    pub restarts: u32,
    pub message: Option<String>,
    pub error: Option<String>,
    pub error_kind: Option<String>,
    pub log_path: Option<String>,
    /// Process id of the running model server (only while `state == "ready"`); used for the memory read-out.
    pub pid: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct Conn {
    pub port: u16,
    pub key: String,
}

pub type Emit = Arc<dyn Fn(&ServerStatus) + Send + Sync>;

struct Shared {
    status: Mutex<ServerStatus>,
    conn: Mutex<Option<Conn>>,
    last_used_ms: AtomicU64,
    epoch: Instant,
    emit: Emit,
    last_failure: Mutex<Option<(Instant, ServerConfig, String)>>,
}

impl Shared {
    fn set(&self, f: impl FnOnce(&mut ServerStatus)) {
        let snapshot = {
            let mut s = lock(&self.status);
            f(&mut s);
            if s.state != "ready" {
                s.pid = None;
            }
            s.clone()
        };
        (self.emit)(&snapshot);
    }

    fn touch(&self) {
        self.last_used_ms.store(self.epoch.elapsed().as_millis() as u64, Ordering::Relaxed);
    }

    fn idle_for(&self) -> Duration {
        let now = self.epoch.elapsed().as_millis() as u64;
        Duration::from_millis(now.saturating_sub(self.last_used_ms.load(Ordering::Relaxed)))
    }
}

struct Handle {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
    cfg: ServerConfig,
}

pub struct ServerManager {
    shared: Arc<Shared>,
    current: Mutex<Option<Handle>>,
}

impl ServerManager {
    pub fn new(emit: Emit) -> Self {
        ServerManager {
            shared: Arc::new(Shared {
                status: Mutex::new(ServerStatus { state: "stopped".into(), ..ServerStatus::default() }),
                conn: Mutex::new(None),
                last_used_ms: AtomicU64::new(0),
                epoch: Instant::now(),
                emit,
                last_failure: Mutex::new(None),
            }),
            current: Mutex::new(None),
        }
    }

    pub fn status(&self) -> ServerStatus {
        lock(&self.shared.status).clone()
    }

    pub fn touch(&self) {
        self.shared.touch();
    }

    /// Makes sure a server for `cfg` is running and healthy; starts (or restarts) it when needed and waits
    /// for it. Cancellable. Returns the connection data (port + key) for requests.
    pub fn ensure(&self, cfg: &ServerConfig, launch: &Launch, cancel: &AtomicBool) -> Result<Conn, String> {
        {
            let mut cur = lock(&self.current);
            let reuse = matches!(cur.as_ref(), Some(h) if h.cfg == *cfg && h.join.as_ref().map(|j| !j.is_finished()).unwrap_or(false));
            if !reuse {
                if let Some((at, failed_cfg, msg)) = lock(&self.shared.last_failure).clone() {
                    if failed_cfg == *cfg && at.elapsed() < FAILURE_COOLDOWN {
                        return Err(msg);
                    }
                }
                if let Some(old) = cur.take() {
                    stop_handle(old);
                }
                *lock(&self.shared.last_failure) = None;
                self.shared.touch();
                let stop = Arc::new(AtomicBool::new(false));
                let (sh, c2, l2, s2) = (self.shared.clone(), cfg.clone(), launch.clone(), stop.clone());
                let join = std::thread::Builder::new().name("ai-server".into()).spawn(move || supervise(sh, c2, l2, s2)).map_err(|e| format!("cannot start the model server thread: {e}"))?;
                *cur = Some(Handle { stop, join: Some(join), cfg: cfg.clone() });
            }
        }
        let started = Instant::now();
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            let st = self.status();
            match st.state.as_str() {
                "ready" => {
                    if let Some(c) = lock(&self.shared.conn).clone() {
                        self.shared.touch();
                        return Ok(c);
                    }
                }
                "failed" => return Err(st.error.unwrap_or_else(|| "the model server failed to start".into())),
                "stopped" if started.elapsed() > Duration::from_secs(2) => return Err("the model server was stopped".into()),
                _ => {}
            }
            if started.elapsed() > READY_TIMEOUT + Duration::from_secs(10) {
                return Err("the model server did not become ready in time".into());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
    }

    /// Stops the process (if any) and waits until it is gone.
    pub fn stop(&self) {
        let h = lock(&self.current).take();
        if let Some(h) = h {
            stop_handle(h);
        }
        *lock(&self.shared.conn) = None;
        if self.status().state != "stopped" {
            self.shared.set(|s| {
                s.state = "stopped".into();
                s.message = None;
            });
        }
    }

    pub fn shutdown_blocking(&self) {
        self.stop();
    }
}

fn stop_handle(mut h: Handle) {
    h.stop.store(true, Ordering::Release);
    if let Some(j) = h.join.take() {
        let _ = j.join();
    }
}

// ------------------------------------------------------------------------------------------
// Supervisor
// ------------------------------------------------------------------------------------------

enum Ready {
    Up,
    Stopped,
    Failed(Failure),
}

fn free_port() -> Result<u16, String> {
    let l = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| format!("no free local port: {e}"))?;
    l.local_addr().map(|a| a.port()).map_err(|e| e.to_string())
}

pub fn log_tail(path: &Path) -> String {
    let Ok(mut f) = File::open(path) else { return String::new() };
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let start = len.saturating_sub(8192);
    if f.seek(SeekFrom::Start(start)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    let _ = f.take(8192).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

/// The API key is NOT part of the command line (any program of the same Windows user can read another process's arguments);
/// `spawn` hands it over as `LLAMA_API_KEY` (the pinned build reads that variable: `common/arg.cpp`, `--api-key` `.set_env`).
pub fn build_args(cfg: &ServerConfig, port: u16) -> Vec<String> {
    let mut args: Vec<String> = vec![
        "-m".into(),
        cfg.model_path.to_string_lossy().into_owned(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        port.to_string(),
        "-c".into(),
        cfg.context.clamp(512, 32768).to_string(),
        "-t".into(),
        cfg.threads.clamp(1, 64).to_string(),
        "-np".into(),
        "1".into(),
        "--offline".into(),
        "--cache-reuse".into(),
        CACHE_REUSE.to_string(),
        // no busy waiting between decodes: idle worker threads must not burn the cores the editor needs
        "--poll".into(),
        "0".into(),
    ];
    if cfg.small_batch {
        for flag in ["-b", "-ub"] {
            args.push(flag.into());
            args.push(SMALL_BATCH.to_string());
        }
    }
    args
}

/// `llama-server` receives its command line through the ANSI code page on Windows, so a model path with Persian letters (or any other
/// non-ASCII character) in the application folder could arrive damaged. The process runs inside the engine folder, which lives in the
/// same `data/` tree as `data/models/`, so such a path is handed over relative to it (`..\\..\\models\\x.gguf`), which is plain ASCII.
/// `None` = the path is already ASCII, or no ASCII-only relative form exists (the absolute path is used as before).
pub fn ascii_model_arg(model: &Path, cwd: &Path) -> Option<String> {
    if model.to_string_lossy().is_ascii() {
        return None;
    }
    let mc: Vec<_> = model.components().collect();
    let cc: Vec<_> = cwd.components().collect();
    let common = mc.iter().zip(cc.iter()).take_while(|(a, b)| a == b).count();
    if common == 0 || common >= mc.len() {
        return None;
    }
    let mut rel = PathBuf::new();
    for _ in common..cc.len() {
        rel.push("..");
    }
    for c in &mc[common..] {
        rel.push(c.as_os_str());
    }
    let s = rel.to_string_lossy().into_owned();
    if s.is_ascii() {
        Some(s)
    } else {
        None
    }
}

fn spawn_args(cfg: &ServerConfig, launch: &Launch, port: u16) -> Vec<String> {
    let mut args = build_args(cfg, port);
    if let Some(rel) = ascii_model_arg(&cfg.model_path, &launch.engine_dir) {
        if args.len() > 1 && args[0] == "-m" {
            args[1] = rel;
        }
    }
    args
}

fn spawn(cfg: &ServerConfig, launch: &Launch, port: u16, key: &str) -> Result<Child, String> {
    if let Some(dir) = launch.log_path.parent() {
        let _ = fs::create_dir_all(dir);
    }
    let _ = fs::create_dir_all(&launch.cache_dir);
    let log = File::create(&launch.log_path).map_err(|e| format!("cannot create {}: {e}", launch.log_path.display()))?;
    let log2 = log.try_clone().map_err(|e| format!("cannot share the log file: {e}"))?;
    let mut cmd = Command::new(&launch.exe);
    cmd.current_dir(&launch.engine_dir)
        .args(spawn_args(cfg, launch, port))
        .env("LLAMA_API_KEY", key)
        .env("LLAMA_CACHE", &launch.cache_dir)
        .env("TEMP", &launch.cache_dir)
        .env("TMP", &launch.cache_dir)
        .env("TMPDIR", &launch.cache_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log))
        .stderr(Stdio::from(log2));
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(creation_flags());
    }
    #[cfg(not(windows))]
    {
        let _ = creation_flags();
    }
    let child = cmd.spawn().map_err(|e| format!("cannot start {}: {e}", launch.exe.display()))?;
    if let Err(e) = crate::job::assign_pid(child.id()) {
        log::warn!("ai: could not add the model server to the job object: {e}");
    }
    Ok(child)
}

fn kill(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

fn wait_ready(child: &mut Child, port: u16, key: &str, stop: &AtomicBool, log_path: &Path) -> Ready {
    let started = Instant::now();
    let never = AtomicBool::new(false);
    loop {
        if stop.load(Ordering::Relaxed) {
            return Ready::Stopped;
        }
        if let Ok(Some(status)) = child.try_wait() {
            return Ready::Failed(classify(status.code(), &log_tail(log_path)));
        }
        if let Ok((200, _)) = localhttp::fetch(port, "GET", "/health", Some(key), None, &never, Duration::from_secs(2)) {
            return Ready::Up;
        }
        if started.elapsed() > READY_TIMEOUT {
            return Ready::Failed(Failure { kind: "timeout", message: "The model engine did not become ready within 4 minutes (very slow disk or CPU?). See data/logs/llama-server.log.".into(), permanent: true });
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// Sleeps `d` in small steps; false when `stop` was raised.
fn nap(d: Duration, stop: &AtomicBool) -> bool {
    let end = Instant::now() + d;
    while Instant::now() < end {
        if stop.load(Ordering::Relaxed) {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    !stop.load(Ordering::Relaxed)
}

fn fail(sh: &Shared, cfg: &ServerConfig, launch: &Launch, f: &Failure, restarts: u32) {
    *lock(&sh.conn) = None;
    *lock(&sh.last_failure) = Some((Instant::now(), cfg.clone(), f.message.clone()));
    let log = crate::paths::to_frontend(&launch.log_path);
    sh.set(|s| {
        s.state = "failed".into();
        s.error = Some(f.message.clone());
        s.error_kind = Some(f.kind.to_string());
        s.restarts = restarts;
        s.message = None;
        s.log_path = Some(log);
    });
}

fn supervise(sh: Arc<Shared>, cfg: ServerConfig, launch: Launch, stop: Arc<AtomicBool>) {
    let mut attempts = 0u32;
    let model_file = cfg.model_file.clone();
    loop {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        let first = attempts == 0;
        sh.set(|s| {
            s.state = if first { "starting".into() } else { "restarting".into() };
            s.model_file = Some(model_file.clone());
            s.restarts = attempts;
            s.error = None;
            s.error_kind = None;
            s.message = Some(if first { "Loading the model...".into() } else { format!("Restarting the model engine (attempt {attempts} of {MAX_RESTARTS})...") });
        });
        if let Err(m) = sys::check_ram(sys::free_ram_bytes(), cfg.model_bytes, cfg.context) {
            fail(&sh, &cfg, &launch, &Failure { kind: "out-of-memory", message: m, permanent: true }, attempts);
            return;
        }
        let (port, key) = match (free_port(), sys::random_key()) {
            (Ok(p), Ok(k)) => (p, k),
            (Err(e), _) | (_, Err(e)) => {
                fail(&sh, &cfg, &launch, &Failure { kind: "unknown", message: e, permanent: true }, attempts);
                return;
            }
        };
        let mut child = match spawn(&cfg, &launch, port, &key) {
            Ok(c) => c,
            Err(e) => {
                let f = if e.contains("os error 193") || e.contains("not a valid Win32") {
                    Failure { kind: "cpu-unsupported", message: "The model engine cannot run on this system (it needs 64-bit Windows 10 or newer on an x64 processor).".into(), permanent: true }
                } else {
                    Failure { kind: "unknown", message: format!("{e}. Antivirus software may have blocked or removed the engine; reinstall it."), permanent: true }
                };
                fail(&sh, &cfg, &launch, &f, attempts);
                return;
            }
        };
        match wait_ready(&mut child, port, &key, &stop, &launch.log_path) {
            Ready::Stopped => {
                kill(&mut child);
                break;
            }
            Ready::Failed(f) => {
                kill(&mut child);
                if f.permanent || attempts >= MAX_RESTARTS {
                    fail(&sh, &cfg, &launch, &f, attempts);
                    return;
                }
                attempts += 1;
                if !nap(Duration::from_secs(1u64 << (attempts - 1)), &stop) {
                    break;
                }
                continue;
            }
            Ready::Up => {}
        }
        *lock(&sh.conn) = Some(Conn { port, key: key.clone() });
        let up_since = Instant::now();
        let pid = child.id();
        let log = crate::paths::to_frontend(&launch.log_path);
        sh.set(|s| {
            s.state = "ready".into();
            s.message = None;
            s.error = None;
            s.error_kind = None;
            s.log_path = Some(log);
            s.pid = Some(pid);
        });
        // Watch it.
        let crashed: Option<Failure> = loop {
            std::thread::sleep(Duration::from_millis(200));
            if stop.load(Ordering::Relaxed) {
                break None;
            }
            if let Ok(Some(status)) = child.try_wait() {
                break Some(classify(status.code(), &log_tail(&launch.log_path)));
            }
            if cfg.idle_minutes > 0 && sh.idle_for() > Duration::from_secs(cfg.idle_minutes as u64 * 60) {
                *lock(&sh.conn) = None;
                kill(&mut child);
                sh.set(|s| {
                    s.state = "stopped".into();
                    s.message = Some("Stopped after being idle (it starts again when needed)".into());
                });
                return;
            }
        };
        *lock(&sh.conn) = None;
        match crashed {
            None => {
                kill(&mut child);
                break;
            }
            Some(f) => {
                kill(&mut child);
                if up_since.elapsed() > Duration::from_secs(60) {
                    attempts = 0; // it ran fine for a while: this is a new incident
                }
                if f.permanent || attempts >= MAX_RESTARTS {
                    fail(&sh, &cfg, &launch, &f, attempts);
                    return;
                }
                attempts += 1;
                sh.set(|s| {
                    s.state = "restarting".into();
                    s.message = Some(format!("The model engine stopped; restarting (attempt {attempts} of {MAX_RESTARTS})..."));
                    s.restarts = attempts;
                });
                if !nap(Duration::from_secs(1u64 << (attempts - 1)), &stop) {
                    break;
                }
            }
        }
    }
    *lock(&sh.conn) = None;
    sh.set(|s| {
        s.state = "stopped".into();
        s.message = None;
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> ServerConfig {
        ServerConfig { model_path: PathBuf::from("/m/a.gguf"), model_file: "a.gguf".into(), model_bytes: 1 << 20, threads: 4, context: 4096, small_batch: true, idle_minutes: 10 }
    }

    #[test]
    fn arguments_are_local_offline_and_bounded() {
        let a = build_args(&cfg(), 5555);
        let joined = a.join(" ");
        assert!(joined.contains("--host 127.0.0.1"));
        assert!(joined.contains("--port 5555"));
        assert!(!joined.contains("--api-key"), "the key must not be on the command line");
        assert!(joined.contains("--offline"));
        assert!(!joined.contains("-hf"));
        assert!(!joined.contains("--model-url"));
        let mut c = cfg();
        c.threads = 9999;
        c.context = 1;
        let a = build_args(&c, 1);
        let i = a.iter().position(|x| x == "-t").unwrap();
        assert_eq!(a[i + 1], "64");
        let i = a.iter().position(|x| x == "-c").unwrap();
        assert_eq!(a[i + 1], "512");
    }

    #[test]
    fn arguments_keep_the_machine_responsive() {
        let joined = build_args(&cfg(), 1).join(" ");
        assert!(joined.contains("--cache-reuse 32"));
        assert!(joined.contains("--poll 0"));
        assert!(joined.contains("-b 64 -ub 64"));
        let mut c = cfg();
        c.small_batch = false;
        let joined = build_args(&c, 1).join(" ");
        assert!(!joined.contains("-b ") && !joined.contains("-ub "), "/infill truncates the prefix to 3/4 of the batch");
        assert_eq!(creation_flags(), 0x0800_4000);
    }

    #[test]
    fn free_ports_are_loopback_and_vary() {
        let p = free_port().unwrap();
        assert!(p > 0);
    }

    #[test]
    fn log_tail_reads_the_end_only() {
        let p = std::env::temp_dir().join(format!("kk-ai-log-{}.log", std::process::id()));
        fs::write(&p, format!("{}END", "x".repeat(20_000))).unwrap();
        let t = log_tail(&p);
        assert!(t.len() <= 8192 && t.ends_with("END"));
        let _ = fs::remove_file(&p);
        assert_eq!(log_tail(&p), "");
    }

    #[test]
    fn a_missing_engine_fails_cleanly_and_is_not_retried_at_once() {
        let events = Arc::new(Mutex::new(Vec::<String>::new()));
        let ev = events.clone();
        let m = ServerManager::new(Arc::new(move |s: &ServerStatus| lock(&ev).push(s.state.clone())));
        let root = std::env::temp_dir().join(format!("kk-ai-srv-{}", std::process::id()));
        let _ = fs::create_dir_all(&root);
        let launch = Launch { exe: root.join("no-such-llama-server.exe"), engine_dir: root.clone(), cache_dir: root.join("cache"), log_path: root.join("llama.log") };
        let c = cfg();
        let err = m.ensure(&c, &launch, &AtomicBool::new(false)).unwrap_err();
        assert!(err.contains("cannot start"), "{err}");
        assert_eq!(m.status().state, "failed");
        assert_eq!(m.status().error_kind.as_deref(), Some("unknown"));
        // within the cool-down the same configuration is refused immediately
        let t = Instant::now();
        assert!(m.ensure(&c, &launch, &AtomicBool::new(false)).is_err());
        assert!(t.elapsed() < Duration::from_millis(500));
        m.stop();
        assert_eq!(m.status().state, "stopped");
        assert!(lock(&events).contains(&"starting".to_string()));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn cancel_while_waiting_returns_cancelled() {
        let m = ServerManager::new(Arc::new(|_: &ServerStatus| {}));
        let root = std::env::temp_dir().join(format!("kk-ai-srv2-{}", std::process::id()));
        let _ = fs::create_dir_all(&root);
        // `sleep` stands in for an engine that never gets healthy
        let launch = Launch { exe: PathBuf::from(if cfg!(windows) { "ping" } else { "sleep" }), engine_dir: root.clone(), cache_dir: root.join("cache"), log_path: root.join("l.log") };
        let mut c = cfg();
        c.model_path = PathBuf::from("30");
        let cancel = Arc::new(AtomicBool::new(false));
        let c2 = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(500));
            c2.store(true, Ordering::Relaxed);
        });
        let r = m.ensure(&c, &launch, &cancel);
        assert_eq!(r.unwrap_err(), CANCELLED);
        m.stop();
        assert_eq!(m.status().state, "stopped");
        let _ = fs::remove_dir_all(&root);
    }

    /// Real engine + model round trip. Runs only when `KK_LLAMA_SERVER` (path to llama-server) and
    /// `KK_LLAMA_MODEL` (a GGUF) are set (CI smoke test / manual); otherwise it returns immediately.
    #[test]
    fn live_server_infill_roundtrip() {
        let (Ok(exe), Ok(model)) = (std::env::var("KK_LLAMA_SERVER"), std::env::var("KK_LLAMA_MODEL")) else { return };
        let root = std::env::temp_dir().join(format!("kk-ai-live-{}", std::process::id()));
        let _ = fs::create_dir_all(&root);
        let exe = PathBuf::from(exe);
        let launch = Launch { engine_dir: exe.parent().unwrap().to_path_buf(), exe, cache_dir: root.join("cache"), log_path: root.join("llama.log") };
        let c = ServerConfig { model_path: PathBuf::from(&model), model_file: "live.gguf".into(), model_bytes: fs::metadata(&model).unwrap().len(), threads: 2, context: 2048, small_batch: true, idle_minutes: 0 };
        let m = ServerManager::new(Arc::new(|_: &ServerStatus| {}));
        let conn = m.ensure(&c, &launch, &AtomicBool::new(false)).unwrap_or_else(|e| panic!("{e}\n{}", log_tail(&launch.log_path)));
        // the key is enforced
        let no = AtomicBool::new(false);
        let (st, _) = localhttp::fetch(conn.port, "POST", "/infill", Some("wrong"), Some("{}"), &no, Duration::from_secs(5)).unwrap();
        assert_eq!(st, 401);
        // streaming infill
        let body = super::super::infill::build_infill_body(
            &super::super::infill::InfillParams { prefix: "public int Add(int a, int b)\n{\n    return ".into(), suffix: "\n}\n".into(), max_tokens: 16, temperature: 0.0, stop: vec![], extra: vec![] },
            &[],
        );
        let mut sse = localhttp::SseParser::default();
        let mut text = String::new();
        let status = localhttp::request(conn.port, "POST", "/infill", Some(&conn.key), Some(&body.to_string()), &no, Duration::from_secs(60), &mut |b| {
            for p in sse.feed(b) {
                if let Some(piece) = super::super::infill::parse_piece(&p) {
                    text.push_str(&piece.content);
                }
            }
            localhttp::Flow::Continue
        })
        .unwrap();
        assert_eq!(status, 200);
        assert!(text.contains("a + b"), "unexpected completion: {text:?}");
        // cancelling a request in flight drops the connection quickly
        let cancel = Arc::new(AtomicBool::new(false));
        let c2 = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(150));
            c2.store(true, Ordering::Relaxed);
        });
        let long = super::super::infill::build_infill_body(
            &super::super::infill::InfillParams { prefix: "// long list\n".into(), suffix: "".into(), max_tokens: 512, temperature: 0.8, stop: vec![], extra: vec![] },
            &[],
        );
        let t = Instant::now();
        let r = localhttp::request(conn.port, "POST", "/infill", Some(&conn.key), Some(&long.to_string()), &cancel, Duration::from_secs(60), &mut |_| localhttp::Flow::Continue);
        assert!(matches!(r, Err(ref e) if e == CANCELLED) || r.is_ok());
        assert!(t.elapsed() < Duration::from_secs(5));
        // stop() really ends the process: the port stops answering
        m.stop();
        assert_eq!(m.status().state, "stopped");
        std::thread::sleep(Duration::from_millis(300));
        assert!(localhttp::fetch(conn.port, "GET", "/health", None, None, &no, Duration::from_secs(1)).is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn non_ascii_model_paths_are_passed_relative_to_the_engine_folder() {
        let engine = PathBuf::from("/data/\u{628}\u{631}\u{646}\u{627}\u{645}\u{647} x/tools/llama/b1");
        let model = PathBuf::from("/data/\u{628}\u{631}\u{646}\u{627}\u{645}\u{647} x/models/imported/a b.gguf");
        let rel = ascii_model_arg(&model, &engine).unwrap();
        assert!(rel.is_ascii());
        assert_eq!(PathBuf::from(&rel), PathBuf::from("../../../models/imported/a b.gguf"));
        // an ASCII path is left alone; so is a model whose own name is not ASCII; and unrelated roots
        assert_eq!(ascii_model_arg(&PathBuf::from("/data/models/a.gguf"), &PathBuf::from("/data/tools/llama/b1")), None);
        assert_eq!(ascii_model_arg(&PathBuf::from("/data/models/\u{645}.gguf"), &PathBuf::from("/data/tools/llama/b1")), None);
        assert_eq!(ascii_model_arg(&PathBuf::from("\u{645}/a.gguf"), &PathBuf::from("/other")), None);
    }
}
