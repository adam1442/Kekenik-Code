//! One HTTP request with a streamed answer. The blocking `ureq` call runs on its own thread and reports through a channel, so a
//! cancel takes effect at once even while the socket is silent: the receiver is dropped, and the reader thread ends at its next
//! read (bounded by the read timeout), which closes the connection.

use std::collections::BTreeMap;
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{sync_channel, RecvTimeoutError, SyncSender};
use std::time::Duration;

use std::error::Error as StdError;

use super::super::localhttp::SseParser;
use super::super::net;
use super::super::network::config::ProxyEndpoint;

const MAX_BODY: u64 = 4 * 1024 * 1024;
const MAX_ERROR_BODY: u64 = 64 * 1024;
const MAX_STREAM: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub enum Route {
    /// No proxy at all (never uses env or Windows proxy).
    Direct,
    /// Environment variables or the Windows Internet Settings proxy.
    System,
    /// Explicit HTTP CONNECT or SOCKS5 proxy (`ureq 2.12.1` sends hostnames as ATYP 0x03 = remote DNS for SOCKS5).
    Proxy(ProxyEndpoint),
}

pub struct Request {
    pub url: String,
    /// `Some` = POST with this JSON body, `None` = GET.
    pub body: Option<String>,
    pub key: Option<String>,
    pub route: Route,
    pub connect_timeout: Option<Duration>,
    pub read_timeout: Option<Duration>,
}

#[derive(Debug)]
pub enum Event {
    Response { status: u16, headers: BTreeMap<String, String> },
    /// Payloads of complete `data:` lines.
    Sse(Vec<String>),
    /// The whole body of an answer that is not an event stream.
    Body(String),
    End,
    Error(String),
}

/// Builds a `ureq::Proxy` from a URL string (`http://`, `socks5://`, or `socks5h://`).
/// In `ureq 2.12.1`, `socks5://` sends `TargetAddr::Domain` (ATYP 0x03, remote DNS).
pub(crate) fn ureq_proxy_from_url(url: &str) -> Result<ureq::Proxy, String> {
    let normalized = if url.to_ascii_lowercase().starts_with("socks5h://") {
        format!("socks5://{}", &url[9..])
    } else {
        url.to_string()
    };
    ureq::Proxy::new(&normalized).map_err(|e| format!("invalid proxy: {}", e.kind()))
}

pub(crate) fn ureq_proxy_from_endpoint(ep: &ProxyEndpoint) -> Result<ureq::Proxy, String> {
    match ep {
        ProxyEndpoint::Http(url) => ureq_proxy_from_url(url),
        ProxyEndpoint::Socks5 { host, port, username, password } => {
            let host_fmt = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host.as_str() };
            let url = match (username, password) {
                (Some(u), Some(p)) => format!("socks5://{u}:{p}@{host_fmt}:{port}"),
                (Some(u), None) => format!("socks5://{u}:@{host_fmt}:{port}"),
                _ => format!("socks5://{host_fmt}:{port}"),
            };
            ureq_proxy_from_url(&url)
        }
    }
}

fn agent(route: &Route, connect_timeout: Duration, read_timeout: Duration) -> Result<ureq::Agent, String> {
    let mut b = ureq::AgentBuilder::new()
        .redirects(0) // never carry the Authorization header to another address
        .timeout_connect(connect_timeout)
        .timeout_read(read_timeout)
        .user_agent(concat!("KekenikCode/", env!("CARGO_PKG_VERSION")));
    match route {
        Route::Direct => {}
        Route::Proxy(ep) => b = b.proxy(ureq_proxy_from_endpoint(ep)?),
        Route::System => {
            if net::env_proxy() {
                b = b.try_proxy_from_env(true);
            } else if let Some(url) = net::windows_proxy("https") {
                if let Ok(p) = ureq_proxy_from_url(&url) {
                    b = b.proxy(p);
                }
            }
        }
    }
    Ok(b.build())
}

fn classify_transport_err(t: &ureq::Error) -> String {
    match t.kind() {
        ureq::ErrorKind::Dns => "[dns] DNS resolution failed".into(),
        ureq::ErrorKind::ProxyUnauthorized => "[network] proxy authentication failed".into(),
        ureq::ErrorKind::ProxyConnect => "[network] proxy connection failed".into(),
        ureq::ErrorKind::Io => {
            let is_to = StdError::source(t)
                .and_then(|s| s.downcast_ref::<std::io::Error>())
                .is_some_and(|ioe| matches!(ioe.kind(), std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock));
            if is_to {
                "[timeout] connection timed out".into()
            } else {
                format!("[network] {}", t.kind())
            }
        }
        _ => format!("[network] {}", t.kind()),
    }
}

/// Only the headers the router needs; never anything from the request.
fn headers_of(resp: &ureq::Response) -> BTreeMap<String, String> {
    resp.headers_names()
        .into_iter()
        .map(|n| n.to_ascii_lowercase())
        .filter(|n| n == "retry-after" || n == "content-type" || n.starts_with("x-ratelimit-"))
        .filter_map(|n| resp.header(&n).map(|v| (n.clone(), v.chars().take(64).collect())))
        .collect()
}

fn read_capped(resp: ureq::Response, max: u64) -> Result<String, String> {
    let mut buf = Vec::new();
    resp.into_reader().take(max).read_to_end(&mut buf).map_err(|e| format!("connection interrupted: {e}"))?;
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn worker(req: Request, tx: SyncSender<Event>) {
    // A send error means the request was cancelled: just return and drop the connection.
    let ct = req.connect_timeout.unwrap_or_else(|| Duration::from_secs(15));
    let rt = req.read_timeout.unwrap_or_else(|| Duration::from_secs(90));
    let agent = match agent(&req.route, ct, rt) {
        Ok(a) => a,
        Err(m) => {
            let _ = tx.send(Event::Error(m));
            return;
        }
    };
    let mut r = if req.body.is_some() { agent.post(&req.url) } else { agent.get(&req.url) };
    if let Some(k) = &req.key {
        r = r.set("Authorization", &format!("Bearer {k}"));
    }
    let sent = match &req.body {
        Some(b) => r.set("Content-Type", "application/json").set("Accept", "text/event-stream, application/json").send_string(b),
        None => r.set("Accept", "application/json").call(),
    };
    let resp = match sent {
        Ok(r) | Err(ureq::Error::Status(_, r)) => r,
        Err(ureq::Error::Transport(t)) => {
            let _ = tx.send(Event::Error(classify_transport_err(&ureq::Error::Transport(t))));
            return;
        }
    };
    let status = resp.status();
    let headers = headers_of(&resp);
    let stream = status == 200 && headers.get("content-type").is_some_and(|c| c.to_ascii_lowercase().starts_with("text/event-stream"));
    if tx.send(Event::Response { status, headers }).is_err() {
        return;
    }
    if !stream {
        let max = if status == 200 { MAX_BODY } else { MAX_ERROR_BODY };
        let _ = match read_capped(resp, max) {
            Ok(text) => tx.send(Event::Body(text)).and_then(|()| tx.send(Event::End)),
            Err(m) => tx.send(Event::Error(m)),
        };
        return;
    }
    let mut reader = resp.into_reader();
    let mut parser = SseParser::default();
    let mut buf = [0u8; 8192];
    let mut total = 0usize;
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                total += n;
                if total > MAX_STREAM {
                    let _ = tx.send(Event::Error("the answer is too large".into()));
                    return;
                }
                let lines = parser.feed(&buf[..n]);
                let done = lines.iter().any(|l| l == "[DONE]");
                if !lines.is_empty() && tx.send(Event::Sse(lines)).is_err() {
                    return;
                }
                if done {
                    break;
                }
            }
            Err(e) => {
                let _ = tx.send(Event::Error(format!("connection interrupted: {}", e.kind())));
                return;
            }
        }
    }
    let _ = tx.send(Event::End);
}

/// Runs `req`, calling `on` for every event. Returns `false` when cancelled.
pub fn run(req: Request, cancel: &AtomicBool, on: &mut dyn FnMut(Event)) -> bool {
    let (tx, rx) = sync_channel(64);
    if let Err(e) = std::thread::Builder::new().name("ai-http".into()).spawn(move || worker(req, tx)) {
        on(Event::Error(format!("cannot start the request: {e}")));
        return true;
    }
    loop {
        if cancel.load(Ordering::Acquire) {
            return false;
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(ev) => {
                let last = matches!(ev, Event::End | Event::Error(_));
                on(ev);
                if last {
                    return true;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => {
                on(Event::Error("the request ended unexpectedly".into()));
                return true;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    fn serve(answer: &'static str) -> (String, std::thread::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/v1/chat/completions", l.local_addr().unwrap());
        let h = std::thread::spawn(move || {
            let (mut s, _) = l.accept().unwrap();
            let mut got = Vec::new();
            let mut b = [0u8; 4096];
            while !got.windows(2).any(|w| w == b"{}") {
                let n = s.read(&mut b).unwrap();
                if n == 0 {
                    break;
                }
                got.extend_from_slice(&b[..n]);
            }
            s.write_all(answer.as_bytes()).unwrap();
            String::from_utf8_lossy(&got).into_owned()
        });
        (url, h)
    }

    fn collect(url: String, key: Option<String>) -> Vec<Event> {
        let mut out = Vec::new();
        assert!(run(
            Request { url, body: Some("{}".into()), key, route: Route::Direct, connect_timeout: None, read_timeout: None },
            &AtomicBool::new(false),
            &mut |e| out.push(e)
        ));
        out
    }

    #[test]
    fn streams_data_lines_and_sends_the_key() {
        let (url, h) = serve("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: a\n\ndata: [DONE]\n\n");
        let ev = collect(url, Some("k123".into()));
        assert!(h.join().unwrap().contains("Authorization: Bearer k123"));
        assert!(matches!(ev.first(), Some(Event::Response { status: 200, .. })));
        assert!(matches!(ev.last(), Some(Event::End)));
    }

    #[test]
    fn reports_status_and_retry_after() {
        let (url, _h) = serve("HTTP/1.1 429 Too Many Requests\r\nRetry-After: 7\r\nContent-Length: 4\r\nConnection: close\r\n\r\nslow");
        let ev = collect(url, None);
        match &ev[0] {
            Event::Response { status, headers } => {
                assert_eq!(*status, 429);
                assert_eq!(headers.get("retry-after").map(String::as_str), Some("7"));
            }
            other => panic!("{other:?}"),
        }
        assert!(matches!(&ev[1], Event::Body(b) if b == "slow"));
    }

    #[test]
    fn cancel_returns_without_waiting_for_the_server() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", l.local_addr().unwrap());
        let t = std::time::Instant::now();
        assert!(!run(
            Request { url, body: None, key: None, route: Route::Direct, connect_timeout: None, read_timeout: None },
            &AtomicBool::new(true),
            &mut |_| {}
        ));
        assert!(t.elapsed() < Duration::from_secs(2));
    }
}
