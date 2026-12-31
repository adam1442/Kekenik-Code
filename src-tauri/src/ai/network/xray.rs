//! The built-in Xray: one pinned official release of XTLS/Xray-core under `data/tools/xray/`, started on demand.
//!
//! * The only inbound is SOCKS on `127.0.0.1`, on a free port, with a random user / password per run. Nothing changes the
//!   system proxy or the registry, so only the AI requests of this program use it.
//! * The configuration (which contains the server secrets) goes to the process on stdin, never to a file.
//! * No window, member of the kill-on-close Job Object, stopped after 10 idle minutes and on application exit.
//! * Output is kept in memory only, with the server's values removed.

use std::collections::VecDeque;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::ai::{hash, net, sys, zipsafe};

pub const TAG: &str = "v26.12.31";
pub const ASSET: &str = "Xray-windows-64.zip";
pub const URL: &str = "https://github.com/XTLS/Xray-core/releases/download/v26.12.31/Xray-windows-64.zip";
pub const SIZE: u64 = 17_187_063;
pub const SHA256: &str = "541f954e95784443e84a0fe5fd09d636d139e155273b095cd810adc008bcd4b3";
const EXE: &str = "xray.exe";

const IDLE_STOP: Duration = Duration::from_secs(600);
const START_TIMEOUT: Duration = Duration::from_secs(15);
const LOG_LINES: usize = 200;
pub const TEST_URL: &str = "https://www.gstatic.com/generate_204";

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|p| p.into_inner())
}

// ------------------------------------------------------------------------------------------
// Install
// ------------------------------------------------------------------------------------------

pub fn engine_dir(root: &Path) -> PathBuf {
    root.join(TAG)
}

pub fn installed_exe(root: &Path) -> Option<PathBuf> {
    Some(engine_dir(root).join(EXE)).filter(|p| p.is_file())
}

/// Installs from a ZIP (downloaded here or picked by the user). Only the pinned archive is accepted.
pub fn install_zip(root: &Path, zip: &Path, cancel: &AtomicBool) -> Result<(), String> {
    hash::verify_sha256(zip, SHA256, cancel, &mut |_, _| {}).map_err(|e| {
        if e == hash::CANCELLED {
            e
        } else {
            format!("This is not the expected file. Only the official {ASSET} of Xray-core {TAG} is accepted ({e}).")
        }
    })?;
    fs::create_dir_all(root).map_err(|e| format!("cannot create {}: {e}", root.display()))?;
    let tmp = root.join(format!(".tmp-{TAG}"));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
    let result = (|| {
        zipsafe::extract_zip(zip, &tmp, &zipsafe::Limits::default(), cancel, &mut |_, _| {})?;
        if !tmp.join(EXE).is_file() {
            return Err(format!("the archive has no {EXE}"));
        }
        let dir = engine_dir(root);
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("cannot replace {} (stop Xray first): {e}", dir.display()))?;
        }
        net::rename_retry(&tmp, &dir)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&tmp);
    }
    result
}

/// Downloads the pinned archive (resumable) and installs it. `proxy` = the manual proxy, if one is configured.
pub fn download_and_install(root: &Path, downloads: &Path, proxy: Option<&str>, cancel: &AtomicBool, report: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    if installed_exe(root).is_some() {
        return Ok(());
    }
    fs::create_dir_all(downloads).map_err(|e| format!("cannot create {}: {e}", downloads.display()))?;
    let part = downloads.join(format!("{ASSET}.part"));
    let direct = net::download(URL, &part, SIZE, cancel, report);
    match (direct, proxy) {
        (Ok(()), _) => {}
        (Err(e), _) if e == hash::CANCELLED => return Err(e),
        (Err(_), Some(p)) => net::download_with(&net::agent_via(p)?, URL, &part, SIZE, cancel, report)?,
        (Err(e), None) => return Err(format!("{e} If GitHub is blocked, get {ASSET} ({TAG}) another way and use \"Import ZIP\".")),
    }
    let result = install_zip(root, &part, cancel);
    if !matches!(&result, Err(e) if e == hash::CANCELLED) {
        let _ = fs::remove_file(&part);
    }
    result
}

// ------------------------------------------------------------------------------------------
// Configuration and log
// ------------------------------------------------------------------------------------------

pub fn build_config(outbound: &Value, port: u16, user: &str, pass: &str) -> Value {
    json!({
        "log": { "loglevel": "warning", "access": "none" },
        "inbounds": [{
            "tag": "ai-in",
            "listen": "127.0.0.1",
            "port": port,
            "protocol": "socks",
            "settings": { "auth": "password", "accounts": [{ "user": user, "pass": pass }], "udp": false }
        }],
        "outbounds": [outbound]
    })
}

/// Every string of the outbound that could identify the server or the account.
fn secrets_of(v: &Value, key: &str, out: &mut Vec<String>) {
    match v {
        Value::Object(m) => m.iter().for_each(|(k, v)| secrets_of(v, k, out)),
        Value::Array(a) => a.iter().for_each(|v| secrets_of(v, key, out)),
        Value::String(s) => {
            let public = matches!(key, "tag" | "protocol" | "network" | "security" | "fingerprint" | "flow" | "encryption" | "method" | "alpn" | "type" | "mode");
            if !public && s.len() >= 4 {
                out.push(s.clone());
            }
        }
        _ => {}
    }
}

#[derive(Clone)]
pub struct Redactor {
    values: Vec<String>,
}

impl Redactor {
    pub fn new(outbound: &Value, extra: &[&str]) -> Self {
        let mut values = Vec::new();
        secrets_of(outbound, "", &mut values);
        values.extend(extra.iter().map(|s| s.to_string()));
        values.sort_by_key(|v| std::cmp::Reverse(v.len()));
        Redactor { values }
    }

    pub fn line(&self, line: &str) -> String {
        let mut out: String = line.chars().take(500).collect();
        for v in &self.values {
            out = out.replace(v.as_str(), "***");
        }
        // Addresses the server name resolved to, ids Xray derived.
        let ip = regex::Regex::new(r"\b(?:\d{1,3}\.){3}\d{1,3}\b|\[[0-9A-Fa-f:]{3,}\]|\b[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}\b");
        match ip {
            Ok(re) => re.replace_all(&out, |c: &regex::Captures| if c[0].starts_with("127.") { c[0].to_string() } else { "***".to_string() }).into_owned(),
            Err(_) => String::new(),
        }
    }
}

// ------------------------------------------------------------------------------------------
// Process
// ------------------------------------------------------------------------------------------

type Log = Arc<Mutex<VecDeque<String>>>;

fn push_log(log: &Log, line: String) {
    let mut l = lock(log);
    if l.len() >= LOG_LINES {
        l.pop_front();
    }
    l.push_back(line);
}

fn pipe(r: impl Read + Send + 'static, log: Log, redactor: Redactor) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(r);
        let mut buf = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) | Err(_) => break,
                Ok(_) => push_log(&log, redactor.line(String::from_utf8_lossy(&buf).trim_end())),
            }
        }
    });
}

/// A child process that is killed when dropped.
struct Proc(Child);

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

struct Spawned {
    proc: Proc,
    port: u16,
    /// Contains the password: never log or return it to the webview.
    url: String,
}

fn free_port() -> Result<u16, String> {
    TcpListener::bind("127.0.0.1:0").and_then(|l| l.local_addr()).map(|a| a.port()).map_err(|e| format!("no free local port: {e}"))
}

fn spawn(exe: &Path, outbound: &Value, log: &Log) -> Result<Spawned, String> {
    let port = free_port()?;
    let user = sys::random_key()?;
    let pass = sys::random_key()?;
    let config = serde_json::to_vec(&build_config(outbound, port, &user, &pass)).map_err(|e| e.to_string())?;
    let dir = exe.parent().ok_or("invalid engine path")?;
    let mut cmd = Command::new(exe);
    cmd.args(["run", "-c", "stdin:"]).current_dir(dir).env("XRAY_LOCATION_ASSET", dir).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("cannot start Xray: {e}"))?;
    if let Err(e) = crate::job::assign_pid(child.id()) {
        log::warn!("xray: not added to the job object: {e}");
    }
    let redactor = Redactor::new(outbound, &[&user, &pass]);
    if let Some(o) = child.stdout.take() {
        pipe(o, log.clone(), redactor.clone());
    }
    if let Some(e) = child.stderr.take() {
        pipe(e, log.clone(), redactor);
    }
    let stdin = child.stdin.take();
    let proc = Proc(child);
    // Dropping the handle after writing closes the pipe: Xray reads to the end of it.
    stdin.ok_or("cannot write to Xray")?.write_all(&config).map_err(|e| format!("cannot send the configuration to Xray: {e}"))?;
    Ok(Spawned { proc, port, url: format!("socks5://{user}:{pass}@127.0.0.1:{port}") })
}

fn exit_reason(log: &Log) -> String {
    std::thread::sleep(Duration::from_millis(150)); // let the pipe threads catch up
    let tail = lock(log).iter().rev().find(|l| l.contains("Failed") || l.contains("error")).cloned();
    match tail {
        Some(l) => format!("Xray stopped: {l}"),
        None => "Xray stopped right after starting (see its log)".into(),
    }
}

fn port_open(port: u16) -> bool {
    TcpStream::connect_timeout(&SocketAddr::from(([127, 0, 0, 1], port)), Duration::from_millis(200)).is_ok()
}

struct Running {
    proc: Proc,
    run: u64,
    port: u16,
    url: String,
    profile_id: String,
    last_used: Instant,
}

#[derive(Default)]
struct Inner {
    running: Option<Running>,
    error: Option<String>,
}

#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct XrayStatus {
    pub running: bool,
    pub port: Option<u16>,
    pub profile_id: Option<String>,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct XrayManager {
    inner: Arc<Mutex<Inner>>,
    starting: Mutex<()>,
    log: Log,
    runs: AtomicU64,
}

impl XrayManager {
    /// The proxy URL of the running instance for this server, starting it if needed.
    pub fn ensure(&self, exe: &Path, profile_id: &str, outbound: &Value, cancel: &AtomicBool) -> Result<String, String> {
        let _one_at_a_time = lock(&self.starting);
        {
            let mut inner = lock(&self.inner);
            if let Some(r) = inner.running.as_mut() {
                if r.profile_id == profile_id && matches!(r.proc.0.try_wait(), Ok(None)) {
                    r.last_used = Instant::now();
                    return Ok(r.url.clone());
                }
                inner.running = None;
            }
            inner.error = None;
        }
        lock(&self.log).clear();
        let s = spawn(exe, outbound, &self.log)?;
        let run = self.runs.fetch_add(1, Ordering::Relaxed) + 1;
        let (port, url) = (s.port, s.url.clone());
        lock(&self.inner).running = Some(Running { proc: s.proc, run, port, url: s.url, profile_id: profile_id.to_string(), last_used: Instant::now() });
        let started = Instant::now();
        loop {
            {
                let mut inner = lock(&self.inner);
                let Some(r) = inner.running.as_mut().filter(|r| r.run == run) else {
                    return Err("Xray was stopped".into());
                };
                let exited = !matches!(r.proc.0.try_wait(), Ok(None));
                let failure = if exited {
                    Some(exit_reason(&self.log))
                } else if cancel.load(Ordering::Acquire) {
                    Some(hash::CANCELLED.to_string())
                } else if started.elapsed() > START_TIMEOUT {
                    Some("Xray did not open its port in time".to_string())
                } else {
                    None
                };
                if let Some(e) = failure {
                    inner.running = None;
                    inner.error = Some(e.clone());
                    return Err(e);
                }
            }
            if port_open(port) {
                self.watch(run);
                return Ok(url);
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }

    /// Exists only while this run does: notices a crash and stops an idle instance.
    fn watch(&self, run: u64) {
        let inner = self.inner.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(2));
            let mut i = lock(&inner);
            let Some(r) = i.running.as_mut().filter(|r| r.run == run) else { return };
            if !matches!(r.proc.0.try_wait(), Ok(None)) {
                i.running = None;
                i.error = Some("Xray stopped unexpectedly (see its log)".into());
                return;
            }
            if r.last_used.elapsed() > IDLE_STOP {
                i.running = None;
                return;
            }
        });
    }

    /// Call while a request uses the proxy, so that a long answer is not cut off by the idle stop.
    pub fn touch(&self) {
        if let Some(r) = lock(&self.inner).running.as_mut() {
            r.last_used = Instant::now();
        }
    }

    pub fn stop(&self) {
        let mut i = lock(&self.inner);
        i.running = None; // `Proc::drop` kills it
        i.error = None;
    }

    pub fn status(&self) -> XrayStatus {
        let mut i = lock(&self.inner);
        let alive = i.running.as_mut().is_some_and(|r| matches!(r.proc.0.try_wait(), Ok(None)));
        let r = i.running.as_ref().filter(|_| alive);
        XrayStatus { running: alive, port: r.map(|r| r.port), profile_id: r.map(|r| r.profile_id.clone()), error: i.error.clone() }
    }

    pub fn log_lines(&self) -> Vec<String> {
        lock(&self.log).iter().cloned().collect()
    }
}

/// Starts a separate, temporary instance for one server and times one small HTTPS request through it.
pub fn latency(exe: &Path, outbound: &Value, url: &str, cancel: &AtomicBool) -> Result<u64, String> {
    let log: Log = Log::default();
    let mut s = spawn(exe, outbound, &log)?;
    let started = Instant::now();
    while !port_open(s.port) {
        if !matches!(s.proc.0.try_wait(), Ok(None)) {
            return Err(exit_reason(&log));
        }
        if cancel.load(Ordering::Acquire) || started.elapsed() > START_TIMEOUT {
            return Err("Xray did not start".into());
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let proxy = ureq::Proxy::new(&s.url).map_err(|_| "invalid local proxy".to_string())?;
    let agent = ureq::AgentBuilder::new().proxy(proxy).redirects(0).timeout_connect(Duration::from_secs(10)).timeout(Duration::from_secs(12)).build();
    let t = Instant::now();
    match agent.get(url).call() {
        Ok(_) | Err(ureq::Error::Status(..)) => Ok(t.elapsed().as_millis() as u64),
        Err(ureq::Error::Transport(e)) => Err(format!("no connection through this server ({})", e.kind())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::network::links;

    #[test]
    fn the_only_inbound_is_authenticated_loopback_socks() {
        let c = build_config(&json!({"protocol": "vless"}), 4321, "u", "p");
        assert_eq!(c["inbounds"].as_array().map(Vec::len), Some(1));
        assert_eq!(c["inbounds"][0]["listen"], "127.0.0.1");
        assert_eq!(c["inbounds"][0]["settings"]["auth"], "password");
        assert_eq!(c["outbounds"].as_array().map(Vec::len), Some(1));
    }

    #[test]
    fn the_log_loses_server_values_and_addresses() {
        let s = links::parse_link("trojan://hunter2secret@vpn.example.com:443?sni=front.example.net&type=ws&path=/hidden").unwrap();
        let r = Redactor::new(&s.outbound, &["userpass123"]);
        let l = r.line("failed to dial vpn.example.com (203.0.113.9) sni front.example.net pass hunter2secret userpass123 /hidden via 127.0.0.1 b831381d-6324-4d53-ad4f-8cda48b30811");
        for bad in ["vpn.example.com", "203.0.113.9", "front.example.net", "hunter2secret", "userpass123", "/hidden", "b831381d"] {
            assert!(!l.contains(bad), "{bad}: {l}");
        }
        assert!(l.contains("127.0.0.1") && l.contains("failed to dial"));
    }

    #[test]
    fn a_wrong_archive_is_refused() {
        let root = std::env::temp_dir().join(format!("kk-xray-{}", std::process::id()));
        fs::create_dir_all(&root).unwrap();
        let zip = root.join("x.zip");
        fs::write(&zip, b"not the release").unwrap();
        let e = install_zip(&root.join("tools"), &zip, &AtomicBool::new(false)).unwrap_err();
        assert!(e.contains(TAG), "{e}");
        assert!(installed_exe(&root.join("tools")).is_none());
        let _ = fs::remove_dir_all(&root);
    }

    /// Needs the pinned Windows archive (Windows or Wine): `KK_XRAY_ZIP=... cargo test -- --ignored`.
    #[cfg(windows)]
    #[test]
    #[ignore]
    fn the_pinned_archive_installs_and_its_xray_runs_without_a_window() {
        let zip = PathBuf::from(std::env::var("KK_XRAY_ZIP").expect("KK_XRAY_ZIP"));
        let root = std::env::temp_dir().join(format!("kk-xray-real-{}", std::process::id()));
        install_zip(&root, &zip, &AtomicBool::new(false)).unwrap();
        let exe = installed_exe(&root).unwrap();
        let free = json!({"protocol": "freedom", "settings": {"finalRules": [{"action": "allow"}]}});
        let m = XrayManager::default();
        let url = m.ensure(&exe, "p1", &free, &AtomicBool::new(false)).unwrap_or_else(|e| panic!("{e}: {:?}", m.log_lines()));
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://localhost:{}/", l.local_addr().unwrap().port());
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let _ = s.read(&mut [0u8; 1024]);
            let _ = s.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
        });
        let agent = ureq::AgentBuilder::new().proxy(ureq::Proxy::new(&url).unwrap()).timeout(Duration::from_secs(20)).build();
        assert_eq!(agent.get(&target).call().map(|r| r.status()).map_err(|e| e.to_string()), Ok(204), "{:?}", m.log_lines());
        m.stop();
        assert!(!m.status().running);
        let _ = fs::remove_dir_all(&root);
    }

    /// Needs a real Xray of the pinned tag: `KK_XRAY=/path/to/xray cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn real_xray_accepts_every_sample_and_proxies_with_remote_dns() {
        let exe = PathBuf::from(std::env::var("KK_XRAY").expect("KK_XRAY"));
        for link in links::tests::samples() {
            let s = links::parse_link(&link).unwrap();
            let cfg = serde_json::to_vec(&build_config(&s.outbound, 23999, "u", "p")).unwrap();
            let mut c = Command::new(&exe).args(["run", "-test", "-c", "stdin:"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().unwrap();
            c.stdin.take().unwrap().write_all(&cfg).unwrap();
            let o = c.wait_with_output().unwrap();
            assert!(o.status.success(), "{link}\n{}", String::from_utf8_lossy(&o.stdout));
        }
        // A real round trip: SOCKS (user / password) -> Xray -> "freedom" -> a local HTTP server, addressed by name.
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let target = format!("http://localhost:{}/", l.local_addr().unwrap().port());
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let _ = s.read(&mut [0u8; 1024]);
            let _ = s.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
        });
        let free = json!({"protocol": "freedom", "settings": {"finalRules": [{"action": "allow"}]}});
        let m = XrayManager::default();
        let url = m.ensure(&exe, "p1", &free, &AtomicBool::new(false)).unwrap();
        let agent = ureq::AgentBuilder::new().proxy(ureq::Proxy::new(&url).unwrap()).timeout(Duration::from_secs(10)).build();
        assert_eq!(agent.get(&target).call().map(|r| r.status()).map_err(|e| e.to_string()), Ok(204), "{:?}", m.log_lines());
        assert!(m.status().running);
        assert_eq!(m.ensure(&exe, "p1", &free, &AtomicBool::new(false)).unwrap(), url);
        m.stop();
        assert!(!m.status().running);
        assert!(!port_open(url.rsplit(':').next().unwrap().parse().unwrap()));
    }
}
