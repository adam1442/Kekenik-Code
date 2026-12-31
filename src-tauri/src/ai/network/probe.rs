//! One small, bounded request: the Connection Doctor's measurement and the subscription download.
//! Errors are reduced to a category; transport messages (which contain the address) are never passed on.

use std::io::Read;
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::ai::net;
use crate::ai::remote::http::Route;

#[derive(Serialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    /// HTTP status, when a server answered.
    pub status: Option<u16>,
    /// `dns` | `timeout` | `tls` | `connect` | `proxy` | `setup`
    pub error: Option<String>,
    /// Detail of `setup` errors, or the start of an error answer (without the key).
    pub detail: String,
    pub latency_ms: u64,
    pub key_sent: bool,
}

pub fn failed(error: &str, detail: impl Into<String>) -> ProbeResult {
    ProbeResult { error: Some(error.into()), detail: detail.into(), ..ProbeResult::default() }
}

fn agent(route: &Route, timeout: Duration) -> Result<ureq::Agent, &'static str> {
    let mut b = ureq::AgentBuilder::new()
        .redirects(0)
        .timeout_connect(Duration::from_secs(10))
        .timeout(timeout)
        .user_agent(concat!("KekenikCode/", env!("CARGO_PKG_VERSION")));
    match route {
        Route::Direct => {}
        Route::Proxy(url) => b = b.proxy(ureq::Proxy::new(url).map_err(|_| "proxy")?),
        Route::System => {
            if net::env_proxy() {
                b = b.try_proxy_from_env(true);
            } else if let Some(p) = net::windows_proxy("https").and_then(|u| ureq::Proxy::new(&u).ok()) {
                b = b.proxy(p);
            }
        }
    }
    Ok(b.build())
}

/// `true` when something listens on the proxy port (so "the proxy is not running" can be told from "blocked").
pub fn listening(host: &str, port: u16) -> bool {
    (host, port).to_socket_addrs().map(|mut a| a.any(|a| TcpStream::connect_timeout(&a, Duration::from_secs(2)).is_ok())).unwrap_or(false)
}

fn category(t: &ureq::Transport, proxied: bool) -> &'static str {
    let text = t.to_string().to_ascii_lowercase();
    match t.kind() {
        ureq::ErrorKind::ProxyConnect | ureq::ErrorKind::ProxyUnauthorized | ureq::ErrorKind::InvalidProxyUrl => "proxy",
        _ if text.contains("timed out") || text.contains("timeout") => "timeout",
        ureq::ErrorKind::Dns => if proxied { "proxy" } else { "dns" },
        _ if text.contains("certificate") || text.contains("tls") || text.contains("handshake") => "tls",
        _ => "connect",
    }
}

pub fn probe(url: &str, key: Option<&str>, route: &Route) -> ProbeResult {
    let agent = match agent(route, Duration::from_secs(20)) {
        Ok(a) => a,
        Err(e) => return failed(e, "the proxy address is not valid"),
    };
    let mut req = agent.get(url).set("Accept", "application/json");
    if let Some(k) = key {
        req = req.set("Authorization", &format!("Bearer {k}"));
    }
    let started = Instant::now();
    let answer = req.call();
    let latency_ms = started.elapsed().as_millis() as u64;
    let mut out = ProbeResult { latency_ms, key_sent: key.is_some(), ..ProbeResult::default() };
    match answer {
        Ok(r) => out.status = Some(r.status()),
        Err(ureq::Error::Status(code, r)) => {
            out.status = Some(code);
            let mut buf = Vec::new();
            let _ = r.into_reader().take(2048).read_to_end(&mut buf);
            let mut text = String::from_utf8_lossy(&buf).into_owned();
            if let Some(k) = key.filter(|k| !k.is_empty()) {
                text = text.replace(k, "***");
            }
            out.detail = text.chars().take(300).collect();
        }
        Err(ureq::Error::Transport(t)) => out.error = Some(category(&t, *route != Route::Direct).into()),
    }
    out
}

/// GET of a subscription (`https` only, redirects followed but never to plain http, at most `max` bytes).
pub fn fetch_text(url: &str, route: &Route, max: usize) -> Result<String, String> {
    let agent = agent(route, Duration::from_secs(25)).map_err(|_| "the proxy address is not valid".to_string())?;
    let mut cur = url.to_string();
    for _ in 0..=5 {
        let resp = match agent.get(&cur).call() {
            Ok(r) => r,
            Err(ureq::Error::Status(code, _)) => return Err(format!("the subscription server answered HTTP {code}")),
            Err(ureq::Error::Transport(t)) => return Err(format!("cannot reach the subscription server ({})", t.kind())),
        };
        if matches!(resp.status(), 301 | 302 | 303 | 307 | 308) {
            let loc = resp.header("Location").ok_or("the subscription server sent a redirect without a location")?;
            cur = net::redirect_target(&cur, loc).map_err(|_| "the subscription server redirected to an address that is not allowed".to_string())?;
            continue;
        }
        let mut buf = Vec::new();
        resp.into_reader().take(max as u64 + 1).read_to_end(&mut buf).map_err(|_| "the subscription download was interrupted".to_string())?;
        if buf.len() > max {
            return Err("the subscription is too large".into());
        }
        return String::from_utf8(buf).map_err(|_| "the subscription is not text".to_string());
    }
    Err("too many redirects".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    fn serve(answer: &'static str) -> String {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/models", l.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let _ = s.read(&mut [0u8; 2048]);
            let _ = s.write_all(answer.as_bytes());
        });
        url
    }

    #[test]
    fn reports_status_and_hides_the_key() {
        let url = serve("HTTP/1.1 401 Unauthorized\r\nContent-Length: 14\r\nConnection: close\r\n\r\nbad key sk-abc");
        let r = probe(&url, Some("sk-abc"), &Route::Direct);
        assert_eq!((r.status, r.key_sent, r.detail.as_str()), (Some(401), true, "bad key ***"));
    }

    #[test]
    fn transport_failures_are_categorised() {
        let r = probe("http://127.0.0.1:1/", None, &Route::Direct);
        assert_eq!(r.error.as_deref(), Some("connect"));
        let r = probe("http://does-not-exist.invalid/", None, &Route::Direct);
        assert_eq!(r.error.as_deref(), Some("dns"));
        assert!(!listening("127.0.0.1", 1));
    }

    #[test]
    fn a_subscription_is_downloaded_with_a_size_limit() {
        let ok = serve("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello");
        assert_eq!(fetch_text(&ok, &Route::Direct, 10).unwrap(), "hello");
        let big = serve("HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello");
        assert!(fetch_text(&big, &Route::Direct, 3).unwrap_err().contains("too large"));
        assert!(!fetch_text("http://127.0.0.1:1/secret-token", &Route::Direct, 3).unwrap_err().contains("secret-token"));
    }
}
