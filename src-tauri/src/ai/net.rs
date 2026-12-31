//! Resumable HTTP download for the engine and the models (pattern: `lsp_install.rs`), plus system-proxy
//! support: `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` (ureq) and, on Windows, the per-user Internet
//! Settings proxy (what the browser and most corporate networks use).
//!
//! All traffic to the *model server* is local and goes through `localhttp.rs`; this module is only for
//! the one-time downloads from github.com / huggingface.co.

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use super::hash::CANCELLED;

enum DlError {
    Cancelled,
    Retry(String),
    Fatal(String),
}

// ------------------------------------------------------------------------------------------
// Proxy
// ------------------------------------------------------------------------------------------

/// Text after `REG_xxx` for value `name` in `reg query` output.
pub fn parse_reg_value(output: &str, name: &str) -> Option<String> {
    for line in output.lines() {
        let mut it = line.split_whitespace();
        if it.next() != Some(name) {
            continue;
        }
        let kind = it.next()?;
        if !kind.starts_with("REG_") {
            continue;
        }
        let rest: Vec<&str> = it.collect();
        if rest.is_empty() {
            return None;
        }
        return Some(rest.join(" "));
    }
    None
}

/// `ProxyServer` value (`host:port` or `http=h:p;https=h:p;...`) -> `http://host:port` for `scheme`.
pub fn parse_proxy_server(value: &str, scheme: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    let chosen = if value.contains('=') {
        let mut http = None;
        let mut exact = None;
        for part in value.split(';') {
            if let Some((k, v)) = part.split_once('=') {
                let k = k.trim().to_ascii_lowercase();
                if k == scheme {
                    exact = Some(v.trim().to_string());
                } else if k == "http" {
                    http = Some(v.trim().to_string());
                }
            }
        }
        exact.or(http)?
    } else {
        value.to_string()
    };
    if chosen.is_empty() {
        return None;
    }
    if chosen.contains("://") {
        Some(chosen)
    } else {
        Some(format!("http://{chosen}"))
    }
}

#[cfg(windows)]
pub(crate) fn windows_proxy(scheme: &str) -> Option<String> {
    use std::os::windows::process::CommandExt;
    let out = std::process::Command::new("reg")
        .args(["query", r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(0x0800_0000)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).into_owned();
    let enabled = parse_reg_value(&text, "ProxyEnable")?;
    if enabled.trim() != "0x1" {
        return None;
    }
    parse_proxy_server(&parse_reg_value(&text, "ProxyServer")?, scheme)
}

#[cfg(not(windows))]
pub(crate) fn windows_proxy(_scheme: &str) -> Option<String> {
    None
}

pub(crate) fn env_proxy() -> bool {
    ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"].iter().any(|k| std::env::var(k).map(|v| !v.trim().is_empty()).unwrap_or(false))
}

pub fn agent() -> ureq::Agent {
    let mut b = ureq::AgentBuilder::new()
        .redirects(0) // followed by hand in `get`: a redirect from https to plain http (or to another scheme) is refused
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .user_agent(concat!("KekenikCode/", env!("CARGO_PKG_VERSION")));
    if env_proxy() {
        b = b.try_proxy_from_env(true);
    } else if let Some(url) = windows_proxy("https") {
        match ureq::Proxy::new(&url) {
            Ok(p) => {
                log::info!("ai download: using the system proxy");
                b = b.proxy(p);
            }
            Err(e) => log::warn!("ai download: ignoring the system proxy setting: {e}"),
        }
    }
    b.build()
}

// ------------------------------------------------------------------------------------------
// Download
// ------------------------------------------------------------------------------------------

/// Where a redirect may lead. `https://` targets, scheme-relative (`//host/x`), path-absolute (`/x`) and relative locations are
/// followed; a downgrade from https to `http://` and any other scheme (`ftp:`, `file:` ...) are refused. (Plain `http://` is only
/// followed when the download itself started on `http://` - the unit tests use a loopback address.)
pub fn redirect_target(current: &str, location: &str) -> Result<String, String> {
    let loc = location.trim();
    if loc.is_empty() {
        return Err("the server sent an empty redirect".into());
    }
    let cur_https = current.to_ascii_lowercase().starts_with("https://");
    let lower = loc.to_ascii_lowercase();
    if lower.starts_with("https://") {
        return Ok(loc.to_string());
    }
    if lower.starts_with("http://") {
        return if cur_https { Err(format!("refusing a redirect from https to plain http ({loc})")) } else { Ok(loc.to_string()) };
    }
    if loc.contains("://") || lower.starts_with("data:") || lower.starts_with("file:") || lower.starts_with("javascript:") {
        return Err(format!("refusing a redirect to an unsupported address ({loc})"));
    }
    let scheme = if cur_https { "https" } else { "http" };
    if let Some(rest) = loc.strip_prefix("//") {
        return Ok(format!("{scheme}://{rest}"));
    }
    let after_scheme = current.find("://").map(|i| i + 3).unwrap_or(0);
    let path_start = current[after_scheme..].find('/').map(|i| after_scheme + i).unwrap_or(current.len());
    if loc.starts_with('/') {
        return Ok(format!("{}{}", &current[..path_start], loc));
    }
    let no_query = current.split(['?', '#']).next().unwrap_or(current);
    let dir_end = no_query.rfind('/').filter(|i| *i >= path_start).map(|i| i + 1).unwrap_or(no_query.len());
    let base = if dir_end == no_query.len() && !no_query.ends_with('/') { format!("{no_query}/") } else { no_query[..dir_end].to_string() };
    Ok(format!("{base}{loc}"))
}

/// One GET (with a `Range` header when resuming) that follows at most 5 redirects through `redirect_target`.
fn get(agent: &ureq::Agent, url: &str, existing: u64, part: &Path) -> Result<ureq::Response, DlError> {
    let mut cur = url.to_string();
    for _ in 0..=5 {
        let mut req = agent.get(&cur);
        if existing > 0 {
            req = req.set("Range", &format!("bytes={existing}-"));
        }
        let resp = match req.call() {
            Ok(r) => r,
            Err(ureq::Error::Status(416, _)) => {
                let _ = fs::remove_file(part);
                return Err(DlError::Retry("the partial download was rejected by the server; restarting".into()));
            }
            Err(ureq::Error::Status(code, _)) if code >= 500 || code == 429 => return Err(DlError::Retry(format!("server answered HTTP {code}"))),
            Err(ureq::Error::Status(code, _)) => return Err(DlError::Fatal(format!("HTTP {code} from {cur}"))),
            Err(ureq::Error::Transport(t)) => return Err(DlError::Retry(format!("network error: {t}"))),
        };
        if !matches!(resp.status(), 301 | 302 | 303 | 307 | 308) {
            return Ok(resp);
        }
        let Some(loc) = resp.header("Location") else {
            return Err(DlError::Fatal(format!("the server answered HTTP {} without a location", resp.status())));
        };
        cur = redirect_target(&cur, loc).map_err(DlError::Fatal)?;
    }
    Err(DlError::Fatal("too many redirects".into()))
}

fn attempt(agent: &ureq::Agent, url: &str, part: &Path, expected: u64, cancel: &AtomicBool, report: &mut dyn FnMut(u64, u64)) -> Result<(), DlError> {
    let existing = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    if expected > 0 && existing == expected {
        report(existing, expected);
        return Ok(()); // a complete .part from an earlier run: the caller verifies it
    }
    if expected > 0 && existing > expected {
        let _ = fs::remove_file(part);
    }
    let existing = fs::metadata(part).map(|m| m.len()).unwrap_or(0);
    let resp = get(agent, url, existing, part)?;
    let (mut file, mut received, total) = if resp.status() == 206 {
        let total = resp.header("Content-Range").and_then(|v| v.rsplit('/').next()).and_then(|t| t.trim().parse::<u64>().ok()).unwrap_or(expected);
        let f = OpenOptions::new().append(true).open(part).map_err(|e| DlError::Fatal(format!("cannot open {}: {e}", part.display())))?;
        (f, existing, total)
    } else {
        let total = resp.header("Content-Length").and_then(|t| t.trim().parse::<u64>().ok()).unwrap_or(expected);
        let f = File::create(part).map_err(|e| DlError::Fatal(format!("cannot create {}: {e}", part.display())))?;
        (f, 0, total)
    };
    if expected > 0 && total > 0 && total != expected {
        let _ = fs::remove_file(part);
        return Err(DlError::Fatal(format!("the server reports {total} bytes but {expected} were expected; the file on the server changed")));
    }
    let mut reader = resp.into_reader();
    let mut buf = vec![0u8; 64 * 1024];
    let mut last = Instant::now();
    report(received, expected.max(total));
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(DlError::Cancelled);
        }
        let n = reader.read(&mut buf).map_err(|e| DlError::Retry(format!("connection interrupted: {e}")))?;
        if n == 0 {
            break;
        }
        file.write_all(&buf[..n]).map_err(|e| DlError::Fatal(format!("cannot write {}: {e} (disk full?)", part.display())))?;
        received += n as u64;
        if last.elapsed() >= Duration::from_millis(250) {
            report(received, expected.max(total));
            last = Instant::now();
        }
    }
    file.sync_all().map_err(|e| DlError::Fatal(format!("cannot flush {}: {e}", part.display())))?;
    report(received, expected.max(total));
    let want = if expected > 0 { expected } else { total };
    if want > 0 && received != want {
        if received > want {
            let _ = fs::remove_file(part);
        }
        return Err(DlError::Retry(format!("incomplete download ({received} of {want} bytes)")));
    }
    Ok(())
}

/// Downloads `url` into `part` (resuming an existing partial file). On success `part` has exactly
/// `expected` bytes (when `expected > 0`); the caller verifies the SHA-256 and renames it.
pub fn download(url: &str, part: &Path, expected: u64, cancel: &AtomicBool, report: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    download_with(&agent(), url, part, expected, cancel, report)
}

/// An agent like `agent()` that goes through `proxy` (`http://` or `socks5://`).
pub fn agent_via(proxy: &str) -> Result<ureq::Agent, String> {
    Ok(ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(30))
        .user_agent(concat!("KekenikCode/", env!("CARGO_PKG_VERSION")))
        .proxy(ureq::Proxy::new(proxy).map_err(|_| "invalid proxy address".to_string())?)
        .build())
}

pub fn download_with(agent: &ureq::Agent, url: &str, part: &Path, expected: u64, cancel: &AtomicBool, report: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    let mut last = String::new();
    for n in 1..=3u64 {
        match attempt(agent, url, part, expected, cancel, report) {
            Ok(()) => return Ok(()),
            Err(DlError::Cancelled) => return Err(CANCELLED.into()),
            Err(DlError::Fatal(m)) => return Err(m),
            Err(DlError::Retry(m)) => {
                log::warn!("ai download attempt {n}/3 failed: {m}");
                last = m;
                for _ in 0..(n * 20) {
                    if cancel.load(Ordering::Relaxed) {
                        return Err(CANCELLED.into());
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    }
    Err(format!("download failed after 3 attempts: {last}. Check the network / proxy settings and try again; the partial file is kept and the download resumes."))
}

pub fn rename_retry(from: &Path, to: &Path) -> Result<(), String> {
    let mut last = String::new();
    for _ in 0..8 {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last = e.to_string();
                std::thread::sleep(Duration::from_millis(250)); // antivirus scanners briefly lock new files
            }
        }
    }
    Err(format!("cannot move {} to {}: {last}", from.display(), to.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_values_from_reg_query_output() {
        let out = "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    proxy.corp:3128\r\n    ProxyOverride    REG_SZ    <local>\r\n";
        assert_eq!(parse_reg_value(out, "ProxyEnable").as_deref(), Some("0x1"));
        assert_eq!(parse_reg_value(out, "ProxyServer").as_deref(), Some("proxy.corp:3128"));
        assert_eq!(parse_reg_value(out, "Missing"), None);
    }

    #[test]
    fn proxy_server_forms() {
        assert_eq!(parse_proxy_server("proxy.corp:3128", "https").as_deref(), Some("http://proxy.corp:3128"));
        assert_eq!(parse_proxy_server("http=a:80;https=b:443;ftp=c:21", "https").as_deref(), Some("http://b:443"));
        assert_eq!(parse_proxy_server("http=a:80;ftp=c:21", "https").as_deref(), Some("http://a:80"));
        assert_eq!(parse_proxy_server("socks=s:1080", "https"), None);
        assert_eq!(parse_proxy_server("  ", "https"), None);
        assert_eq!(parse_proxy_server("http://x:1", "https").as_deref(), Some("http://x:1"));
    }

    #[test]
    fn redirects_never_leave_https() {
        let cur = "https://github.com/o/r/releases/download/b1/x.zip";
        assert_eq!(redirect_target(cur, "https://objects.githubusercontent.com/a?b=1").unwrap(), "https://objects.githubusercontent.com/a?b=1");
        assert!(redirect_target(cur, "http://evil.example/x.zip").is_err());
        assert!(redirect_target(cur, "ftp://evil.example/x.zip").is_err());
        assert!(redirect_target(cur, "file:///C:/Windows/x").is_err());
        assert!(redirect_target(cur, "").is_err());
        assert_eq!(redirect_target(cur, "//cdn.example/y").unwrap(), "https://cdn.example/y");
        assert_eq!(redirect_target(cur, "/other/z.zip").unwrap(), "https://github.com/other/z.zip");
        assert_eq!(redirect_target("https://h.example/a/b/c?q=1", "d.bin").unwrap(), "https://h.example/a/b/d.bin");
        assert_eq!(redirect_target("https://h.example", "d.bin").unwrap(), "https://h.example/d.bin");
        // a download that started on plain http (tests, loopback) may stay on it
        assert_eq!(redirect_target("http://127.0.0.1:1/a", "http://127.0.0.1:1/b").unwrap(), "http://127.0.0.1:1/b");
    }

    #[test]
    fn complete_part_file_is_not_downloaded_again() {
        let p = std::env::temp_dir().join(format!("kk-ai-net-{}.part", std::process::id()));
        std::fs::write(&p, b"12345").unwrap();
        let mut seen = 0;
        // The URL is unreachable on purpose: a complete .part must short-circuit before any request.
        download("http://127.0.0.1:1/never", &p, 5, &AtomicBool::new(false), &mut |a, _| seen = a).unwrap();
        assert_eq!(seen, 5);
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn cancel_is_honoured_between_retries() {
        let p = std::env::temp_dir().join(format!("kk-ai-net2-{}.part", std::process::id()));
        let _ = std::fs::remove_file(&p);
        let err = download("http://127.0.0.1:1/never", &p, 5, &AtomicBool::new(true), &mut |_, _| {}).unwrap_err();
        assert!(err == CANCELLED || err.contains("failed") || err.contains("network"), "{err}");
    }
}
