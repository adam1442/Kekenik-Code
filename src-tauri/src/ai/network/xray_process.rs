//! Built-in Xray process manager (`xray.exe` for AI traffic only).
//!
//! Invariants:
//! * Off by default: zero process, zero timer, zero listener until explicitly started.
//! * Inbound listens ONLY on `127.0.0.1` with an OS-assigned free port (never `0.0.0.0`).
//! * Child process is added to the kill-on-close Job Object (`crate::job::assign_pid`) and runs with `CREATE_NO_WINDOW`.
//! * System proxy and Windows Registry are NEVER modified; only Kekenik Code's own AI requests use the loopback port.
//! * Runtime JSON config lives in `data/cache/xray/` and is deleted on stop / exit; stdout/stderr are sanitized before storage.

use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde::Serialize;

use super::super::hash::CANCELLED;
use super::xray_parse::{build_xray_config, sanitize_xray_log, XrayProfile};

const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MAX_LOG_LINES: usize = 200;
const START_TIMEOUT: Duration = Duration::from_secs(5);

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct XrayStatus {
    /// stopped | starting | running | failed
    pub state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub profile_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pid: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct XrayLatencyResult {
    pub profile_id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// timeout | network | dns | config | binary | cancelled | unknown
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
}

pub type StatusEmit = Arc<dyn Fn(&XrayStatus) + Send + Sync>;

struct RunningHandle {
    stop: Arc<AtomicBool>,
    join: Option<JoinHandle<()>>,
}

struct Shared {
    status: Mutex<XrayStatus>,
    logs: Mutex<VecDeque<String>>,
    emit: StatusEmit,
}

impl Shared {
    fn set_status(&self, f: impl FnOnce(&mut XrayStatus)) {
        let snap = {
            let mut s = lock(&self.status);
            f(&mut s);
            if s.state != "running" {
                s.pid = None;
                s.port = None;
            }
            s.clone()
        };
        (self.emit)(&snap);
    }

    fn push_log(&self, raw_line: &str) {
        let clean = sanitize_xray_log(raw_line.trim());
        if clean.is_empty() {
            return;
        }
        let mut q = lock(&self.logs);
        if q.len() >= MAX_LOG_LINES {
            q.pop_front();
        }
        q.push_back(clean);
    }
}

pub struct XrayManager {
    shared: Arc<Shared>,
    current: Mutex<Option<RunningHandle>>,
}

impl XrayManager {
    pub fn new(emit: StatusEmit) -> Self {
        XrayManager {
            shared: Arc::new(Shared {
                status: Mutex::new(XrayStatus { state: "stopped".into(), ..XrayStatus::default() }),
                logs: Mutex::new(VecDeque::with_capacity(MAX_LOG_LINES)),
                emit,
            }),
            current: Mutex::new(None),
        }
    }

    pub fn status(&self) -> XrayStatus {
        lock(&self.shared.status).clone()
    }

    pub fn active_port(&self) -> Option<u16> {
        let st = lock(&self.shared.status);
        if st.state == "running" { st.port } else { None }
    }

    pub fn logs(&self) -> Vec<String> {
        lock(&self.shared.logs).iter().cloned().collect()
    }

    pub fn clear_logs(&self) {
        lock(&self.shared.logs).clear();
    }

    /// Starts `xray.exe` on a free `127.0.0.1` port, piping JSON config over stdin (`-format json -c stdin:`)
    /// so no plain-text credentials ever touch disk.
    pub fn start(&self, profile_id: &str, profile: &XrayProfile, exe: &Path, cache_dir: &Path) -> Result<XrayStatus, String> {
        self.stop();

        let port = free_loopback_port()?;
        let _ = fs::create_dir_all(cache_dir);
        let cfg_val = build_xray_config(profile, port);
        let cfg_text = serde_json::to_string(&cfg_val).map_err(|e| e.to_string())?;

        self.shared.set_status(|s| {
            s.state = "starting".into();
            s.profile_id = Some(profile_id.to_string());
            s.profile_name = Some(profile.name.clone());
            s.error = None;
            s.message = Some("Starting Built-in Xray...".into());
        });

        let mut child = match spawn_xray_stdin(exe, cache_dir, &cfg_text) {
            Ok(c) => c,
            Err(e) => {
                self.shared.push_log(&format!("Failed to start Xray: {e}"));
                self.shared.set_status(|s| {
                    s.state = "failed".into();
                    s.error = Some(e.clone());
                    s.message = None;
                });
                return Err(e);
            }
        };

        pipe_sanitized_logs(&mut child, self.shared.clone());

        let started = Instant::now();
        let mut ready = false;
        let mut early_exit: Option<String> = None;
        while started.elapsed() < START_TIMEOUT {
            if let Ok(Some(status)) = child.try_wait() {
                early_exit = Some(format!("Xray exited immediately (code {:?}). Check the sanitized Xray logs.", status.code()));
                break;
            }
            if TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(150)).is_ok() {
                ready = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(80));
        }

        if !ready {
            kill_child(&mut child);
            let msg = early_exit.unwrap_or_else(|| "Xray did not open its local loopback port within 5 seconds.".into());
            self.shared.push_log(&msg);
            self.shared.set_status(|s| {
                s.state = "failed".into();
                s.error = Some(msg.clone());
                s.message = None;
            });
            return Err(msg);
        }

        let pid = child.id();
        let stop = Arc::new(AtomicBool::new(false));
        let (sh, stop2) = (self.shared.clone(), stop.clone());
        let join = std::thread::Builder::new()
            .name("ai-xray-sup".into())
            .spawn(move || {
                loop {
                    if stop2.load(Ordering::Relaxed) {
                        break;
                    }
                    if let Ok(Some(status)) = child.try_wait() {
                        let msg = format!("Xray stopped unexpectedly (exit code {:?}).", status.code());
                        sh.push_log(&msg);
                        sh.set_status(|s| {
                            s.state = "failed".into();
                            s.error = Some(msg);
                            s.message = None;
                        });
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                kill_child(&mut child);
            })
            .map_err(|e| {
                kill_child(&mut child);
                format!("cannot start Xray supervisor thread: {e}")
            })?;

        *lock(&self.current) = Some(RunningHandle { stop, join: Some(join) });
        self.shared.push_log(&format!("Built-in Xray started on 127.0.0.1:{port} (profile: {})", profile.name));
        self.shared.set_status(|s| {
            s.state = "running".into();
            s.profile_id = Some(profile_id.to_string());
            s.profile_name = Some(profile.name.clone());
            s.port = Some(port);
            s.pid = Some(pid);
            s.error = None;
            s.message = None;
        });
        Ok(self.status())
    }

    pub fn stop(&self) {
        let handle = lock(&self.current).take();
        if let Some(mut h) = handle {
            h.stop.store(true, Ordering::Release);
            if let Some(j) = h.join.take() {
                let _ = j.join();
            }
        }
        if self.status().state != "stopped" {
            self.shared.push_log("Built-in Xray stopped.");
            self.shared.set_status(|s| {
                s.state = "stopped".into();
                s.error = None;
                s.message = None;
            });
        }
    }

    pub fn shutdown_blocking(&self) {
        self.stop();
    }
}

fn free_loopback_port() -> Result<u16, String> {
    let l = TcpListener::bind("127.0.0.1:0").map_err(|e| format!("no free loopback port: {e}"))?;
    l.local_addr().map(|a| a.port()).map_err(|e| e.to_string())
}

/// Spawns `xray run -format json -c stdin:`, writes the config over stdin, and closes stdin immediately.
/// No plain-text config file is ever written to disk.
fn spawn_xray_stdin(exe: &Path, cache_dir: &Path, config_json: &str) -> Result<Child, String> {
    let work_dir = exe.parent().unwrap_or_else(|| Path::new("."));
    let mut cmd = Command::new(exe);
    cmd.current_dir(work_dir)
        .args(["run", "-format", "json", "-c", "stdin:"])
        .env("TEMP", cache_dir)
        .env("TMP", cache_dir)
        .env("TMPDIR", cache_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = CREATE_NO_WINDOW;
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start {}: {e}", exe.display()))?;
    if let Err(e) = crate::job::assign_pid(child.id()) {
        log::warn!("ai-xray: could not assign process to job object: {e}");
    }
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(config_json.as_bytes());
        let _ = stdin.flush();
    }
    Ok(child)
}

fn pipe_sanitized_logs(child: &mut Child, shared: Arc<Shared>) {
    if let Some(out) = child.stdout.take() {
        let sh = shared.clone();
        let _ = std::thread::Builder::new().name("ai-xray-out".into()).spawn(move || {
            for line in BufReader::new(out).lines().map_while(Result::ok) {
                sh.push_log(&line);
            }
        });
    }
    if let Some(err) = child.stderr.take() {
        let sh = shared;
        let _ = std::thread::Builder::new().name("ai-xray-err".into()).spawn(move || {
            for line in BufReader::new(err).lines().map_while(Result::ok) {
                sh.push_log(&line);
            }
        });
    }
}

fn kill_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

/// Measures round-trip latency of one Xray profile using an ephemeral local Xray process on `127.0.0.1:<free_port>`,
/// terminating the process and deleting its temporary config immediately before returning.
pub fn test_profile_latency(
    profile_id: &str,
    profile: &XrayProfile,
    exe: &Path,
    cache_dir: &Path,
    probe_url: &str,
    cancel: &AtomicBool,
) -> XrayLatencyResult {
    let fail = |error: String, kind: &str| XrayLatencyResult {
        profile_id: profile_id.to_string(),
        ok: false,
        latency_ms: None,
        error: Some(sanitize_xray_log(&error)),
        error_kind: Some(kind.to_string()),
    };

    if cancel.load(Ordering::Relaxed) {
        return fail("Cancelled".into(), "cancelled");
    }
    let port = match free_loopback_port() {
        Ok(p) => p,
        Err(e) => return fail(e, "network"),
    };
    let _ = fs::create_dir_all(cache_dir);
    let cfg_val = build_xray_config(profile, port);
    let cfg_text = match serde_json::to_string(&cfg_val) {
        Ok(s) => s,
        Err(e) => return fail(e.to_string(), "config"),
    };

    let mut child = match spawn_xray_stdin(exe, cache_dir, &cfg_text) {
        Ok(c) => c,
        Err(e) => return fail(e, "binary"),
    };

    let captured = Arc::new(Mutex::new(Vec::<String>::new()));
    if let Some(err_pipe) = child.stderr.take() {
        let cap = captured.clone();
        let _ = std::thread::Builder::new().name("ai-xray-tst".into()).spawn(move || {
            for line in BufReader::new(err_pipe).lines().map_while(Result::ok) {
                let clean = sanitize_xray_log(line.trim());
                if !clean.is_empty() {
                    let mut v = lock(&cap);
                    if v.len() < 10 {
                        v.push(clean);
                    }
                }
            }
        });
    }
    if let Some(out_pipe) = child.stdout.take() {
        let cap = captured.clone();
        let _ = std::thread::Builder::new().name("ai-xray-tso".into()).spawn(move || {
            for line in BufReader::new(out_pipe).lines().map_while(Result::ok) {
                let clean = sanitize_xray_log(line.trim());
                if !clean.is_empty() {
                    let mut v = lock(&cap);
                    if v.len() < 10 {
                        v.push(clean);
                    }
                }
            }
        });
    }

    let result = (|| -> XrayLatencyResult {
        let start_wait = Instant::now();
        let mut listening = false;
        while start_wait.elapsed() < Duration::from_secs(3) {
            if cancel.load(Ordering::Relaxed) {
                return fail("Cancelled".into(), "cancelled");
            }
            if let Ok(Some(st)) = child.try_wait() {
                let detail = lock(&captured).last().cloned().unwrap_or_else(|| format!("Xray exited with code {:?}", st.code()));
                return fail(detail, "config");
            }
            if TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(120)).is_ok() {
                listening = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(60));
        }
        if !listening {
            return fail("Xray did not start listening in time.".into(), "timeout");
        }
        if cancel.load(Ordering::Relaxed) {
            return fail("Cancelled".into(), "cancelled");
        }

        let proxy = match ureq::Proxy::new(&format!("http://127.0.0.1:{port}")) {
            Ok(p) => p,
            Err(e) => return fail(format!("invalid local proxy: {e}"), "config"),
        };
        let agent = ureq::AgentBuilder::new()
            .proxy(proxy)
            .redirects(0)
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(Duration::from_secs(5))
            .user_agent(concat!("KekenikCode/", env!("CARGO_PKG_VERSION")))
            .build();

        let t0 = Instant::now();
        match agent.get(probe_url).call() {
            Ok(resp) => {
                let ms = t0.elapsed().as_millis() as u64;
                let code = resp.status();
                if (200..400).contains(&code) {
                    XrayLatencyResult {
                        profile_id: profile_id.to_string(),
                        ok: true,
                        latency_ms: Some(ms),
                        error: None,
                        error_kind: None,
                    }
                } else {
                    fail(format!("Probe returned HTTP {code}"), "network")
                }
            }
            Err(ureq::Error::Status(code, _)) => {
                // An HTTP response from the probe URL proves the proxy tunnel works.
                let ms = t0.elapsed().as_millis() as u64;
                if code == 403 || code == 404 || code == 204 {
                    XrayLatencyResult {
                        profile_id: profile_id.to_string(),
                        ok: true,
                        latency_ms: Some(ms),
                        error: None,
                        error_kind: None,
                    }
                } else {
                    fail(format!("Probe returned HTTP {code}"), "network")
                }
            }
            Err(ureq::Error::Transport(t)) => {
                let msg = lock(&captured).last().cloned().unwrap_or_else(|| format!("{}", t.kind()));
                let kind = match t.kind() {
                    ureq::ErrorKind::Dns => "dns",
                    ureq::ErrorKind::Io => {
                        let is_to = std::error::Error::source(&t)
                            .and_then(|s| s.downcast_ref::<std::io::Error>())
                            .is_some_and(|ioe| matches!(ioe.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock))
                            || msg.to_ascii_lowercase().contains("timed out");
                        if is_to { "timeout" } else { "network" }
                    }
                    _ => "network",
                };
                fail(msg, kind)
            }
        }
    })();

    kill_child(&mut child);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_loopback_port_is_nonzero() {
        assert!(free_loopback_port().unwrap() > 0);
    }

    #[test]
    fn test_latency_cancellation_returns_cancelled_immediately() {
        let p = XrayProfile {
            name: "test".into(),
            protocol: "vless".into(),
            host: "127.0.0.1".into(),
            port: 1,
            transport: "tcp".into(),
            security: "none".into(),
            uuid: Some("11111111-2222-3333-4444-555555555555".into()),
            password: None,
            encryption: None,
            flow: None,
            alter_id: None,
            cipher: None,
            path: None,
            host_header: None,
            service_name: None,
            grpc_mode: None,
            header_type: None,
            sni: None,
            fingerprint: None,
            alpn: None,
            allow_insecure: None,
            reality_pbk: None,
            reality_sid: None,
            reality_spx: None,
        };
        let r = test_profile_latency(
            "p1",
            &p,
            Path::new("/nonexistent/xray"),
            &std::env::temp_dir(),
            "https://www.gstatic.com/generate_204",
            &AtomicBool::new(true),
        );
        assert!(!r.ok);
        assert_eq!(r.error_kind.as_deref(), Some("cancelled"));
        assert_eq!(r.error.as_deref(), Some(CANCELLED));
    }
}
