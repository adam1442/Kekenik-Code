//! Minimal HTTP/1.1 client for the loopback model server, built on `TcpStream`.
//!
//! Why not ureq: streaming completions must be cancellable *immediately* (typing cancels the request in
//! flight; dropping the connection makes llama-server stop generating) and ureq cannot be interrupted while
//! it waits for the next chunk. Here the socket has a short read timeout, so the cancel flag is polled
//! ~10x per second. It speaks only to `127.0.0.1`, never uses a proxy and always sends `Connection: close`.

use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use super::hash::CANCELLED;

const POLL: Duration = Duration::from_millis(100);
const MAX_HEADER: usize = 32 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub enum Flow {
    Continue,
    Stop,
}

// ------------------------------------------------------------------------------------------
// Chunked transfer decoding
// ------------------------------------------------------------------------------------------

#[derive(Debug)]
enum ChunkState {
    Size(Vec<u8>),
    Data(usize),
    DataEnd(u8), // bytes of the CRLF after a chunk still to skip
    Trailer(Vec<u8>),
    Done,
}

#[derive(Debug)]
pub struct ChunkedDecoder {
    state: ChunkState,
}

impl Default for ChunkedDecoder {
    fn default() -> Self {
        ChunkedDecoder { state: ChunkState::Size(Vec::new()) }
    }
}

impl ChunkedDecoder {
    pub fn is_done(&self) -> bool {
        matches!(self.state, ChunkState::Done)
    }

    /// Feeds raw body bytes, appends decoded bytes to `out`. Returns true once the terminating chunk is complete.
    pub fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<bool, String> {
        let mut i = 0;
        while i < input.len() {
            match &mut self.state {
                ChunkState::Size(line) => {
                    let b = input[i];
                    i += 1;
                    if b == b'\n' {
                        let text = String::from_utf8_lossy(line).into_owned();
                        let hex = text.trim().split(';').next().unwrap_or("").trim().to_string();
                        let size = usize::from_str_radix(&hex, 16).map_err(|_| format!("invalid chunk size {hex:?} from the model server"))?;
                        self.state = if size == 0 { ChunkState::Trailer(Vec::new()) } else { ChunkState::Data(size) };
                    } else {
                        if line.len() > 64 {
                            return Err("chunk size line too long".into());
                        }
                        line.push(b);
                    }
                }
                ChunkState::Data(remaining) => {
                    let take = (*remaining).min(input.len() - i);
                    out.extend_from_slice(&input[i..i + take]);
                    i += take;
                    *remaining -= take;
                    if *remaining == 0 {
                        self.state = ChunkState::DataEnd(2);
                    }
                }
                ChunkState::DataEnd(n) => {
                    let b = input[i];
                    i += 1;
                    if b == b'\n' || b == b'\r' {
                        *n -= 1;
                        if *n == 0 || b == b'\n' {
                            self.state = ChunkState::Size(Vec::new());
                        }
                    } else {
                        return Err("malformed chunk terminator from the model server".into());
                    }
                }
                ChunkState::Trailer(line) => {
                    let b = input[i];
                    i += 1;
                    if b == b'\n' {
                        // An empty line ends the trailer section.
                        if line.iter().all(|c| *c == b'\r') {
                            self.state = ChunkState::Done;
                        } else {
                            line.clear();
                        }
                    } else {
                        line.push(b);
                    }
                }
                ChunkState::Done => break,
            }
        }
        Ok(self.is_done())
    }
}

// ------------------------------------------------------------------------------------------
// Server-sent events
// ------------------------------------------------------------------------------------------

/// Incremental parser for `data: ...` lines (llama-server streams `data: {json}\n\n`).
#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
}

impl SseParser {
    /// Returns the payload of every complete `data:` line received so far.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(bytes);
        let mut out = Vec::new();
        while let Some(pos) = self.buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = self.buf.drain(..=pos).collect();
            let text = String::from_utf8_lossy(&line);
            let text = text.trim_end_matches(['\r', '\n']);
            if let Some(rest) = text.strip_prefix("data:") {
                out.push(rest.trim_start().to_string());
            }
        }
        out
    }
}

// ------------------------------------------------------------------------------------------
// Request
// ------------------------------------------------------------------------------------------

enum Body {
    Chunked(ChunkedDecoder),
    Length(u64),
    UntilClose,
}

fn find(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).position(|w| w == needle)
}

fn parse_head(head: &str) -> Result<(u16, Body), String> {
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let status = status_line.split_whitespace().nth(1).and_then(|s| s.parse::<u16>().ok()).ok_or_else(|| format!("unexpected answer from the model server: {status_line:?}"))?;
    let mut chunked = false;
    let mut length = None;
    for l in lines {
        if let Some((k, v)) = l.split_once(':') {
            let k = k.trim().to_ascii_lowercase();
            let v = v.trim().to_ascii_lowercase();
            if k == "transfer-encoding" && v.contains("chunked") {
                chunked = true;
            } else if k == "content-length" {
                length = v.parse::<u64>().ok();
            }
        }
    }
    let body = if chunked {
        Body::Chunked(ChunkedDecoder::default())
    } else if let Some(n) = length {
        Body::Length(n)
    } else {
        Body::UntilClose
    };
    Ok((status, body))
}

/// Sends one request to `127.0.0.1:port` and streams the decoded response body to `on_body`.
/// Returns the HTTP status. `cancel` aborts promptly (connection dropped) with `Err("cancelled")`.
pub fn request(
    port: u16,
    method: &str,
    path: &str,
    api_key: Option<&str>,
    json_body: Option<&str>,
    cancel: &AtomicBool,
    timeout: Duration,
    on_body: &mut dyn FnMut(&[u8]) -> Flow,
) -> Result<u16, String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let started = Instant::now();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(1500)).map_err(|e| format!("cannot reach the model server on port {port}: {e}"))?;
    let _ = stream.set_nodelay(true);
    stream.set_read_timeout(Some(POLL)).map_err(|e| e.to_string())?;
    stream.set_write_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nAccept: */*\r\n");
    if let Some(k) = api_key {
        req.push_str(&format!("Authorization: Bearer {k}\r\n"));
    }
    if let Some(b) = json_body {
        req.push_str(&format!("Content-Type: application/json\r\nContent-Length: {}\r\n\r\n{b}", b.len()));
    } else {
        req.push_str("\r\n");
    }
    stream.write_all(req.as_bytes()).map_err(|e| format!("cannot send the request to the model server: {e}"))?;

    let mut buf = vec![0u8; 16 * 1024];
    let mut head: Vec<u8> = Vec::new();
    let mut status = 0u16;
    let mut body: Option<Body> = None;
    let mut received_body = 0u64;
    let mut scratch: Vec<u8> = Vec::new();
    loop {
        if cancel.load(Ordering::Relaxed) {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(CANCELLED.into());
        }
        if started.elapsed() > timeout {
            let _ = stream.shutdown(Shutdown::Both);
            return Err(format!("the model server did not answer within {} s", timeout.as_secs()));
        }
        let n = match stream.read(&mut buf) {
            Ok(0) => {
                // EOF
                return match body {
                    Some(Body::UntilClose) => Ok(status),
                    Some(Body::Length(n)) if received_body < n => Err("the model server closed the connection early".into()),
                    Some(Body::Chunked(_)) => Err("the model server closed the connection before the answer was complete".into()),
                    Some(_) => Ok(status),
                    None => Err("the model server closed the connection without answering (it may have crashed)".into()),
                };
            }
            Ok(n) => n,
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => continue,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(format!("connection to the model server failed: {e}")),
        };
        let mut data = &buf[..n];
        if body.is_none() {
            head.extend_from_slice(data);
            let Some(end) = find(&head, b"\r\n\r\n") else {
                if head.len() > MAX_HEADER {
                    return Err("the model server sent an oversized header".into());
                }
                continue;
            };
            let head_text = String::from_utf8_lossy(&head[..end]).into_owned();
            let (s, b) = parse_head(&head_text)?;
            status = s;
            body = Some(b);
            let rest = head[end + 4..].to_vec();
            head.clear();
            scratch = rest;
            data = &[];
            // fallthrough to body handling with `scratch`
        }
        let b = body.as_mut().expect("body state");
        let mut decoded: Vec<u8> = Vec::new();
        let chunk: Vec<u8> = if data.is_empty() { std::mem::take(&mut scratch) } else { data.to_vec() };
        let mut finished = false;
        match b {
            Body::Chunked(d) => {
                finished = d.feed(&chunk, &mut decoded)?;
            }
            Body::Length(total) => {
                received_body += chunk.len() as u64;
                decoded = chunk;
                if received_body >= *total {
                    finished = true;
                }
            }
            Body::UntilClose => {
                decoded = chunk;
            }
        }
        if !decoded.is_empty() && on_body(&decoded) == Flow::Stop {
            let _ = stream.shutdown(Shutdown::Both);
            return Ok(status);
        }
        if finished {
            return Ok(status);
        }
    }
}

/// Convenience: whole body as text (capped at 1 MB).
pub fn fetch(port: u16, method: &str, path: &str, api_key: Option<&str>, json_body: Option<&str>, cancel: &AtomicBool, timeout: Duration) -> Result<(u16, String), String> {
    let mut all: Vec<u8> = Vec::new();
    let status = request(port, method, path, api_key, json_body, cancel, timeout, &mut |b| {
        if all.len() < 1_048_576 {
            all.extend_from_slice(b);
        }
        Flow::Continue
    })?;
    Ok((status, String::from_utf8_lossy(&all).into_owned()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::Arc;

    fn fake_server(responses: Vec<(Duration, Vec<u8>)>) -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut s, _)) = l.accept() {
                let mut req = [0u8; 4096];
                let _ = s.read(&mut req);
                for (delay, bytes) in responses {
                    std::thread::sleep(delay);
                    if s.write_all(&bytes).is_err() {
                        return;
                    }
                    let _ = s.flush();
                }
            }
        });
        port
    }

    #[test]
    fn chunked_decoder_handles_arbitrary_splits() {
        let wire = b"5\r\nhello\r\n6;ext=1\r\n world\r\n0\r\n\r\n";
        for step in 1..wire.len() {
            let mut d = ChunkedDecoder::default();
            let mut out = Vec::new();
            let mut done = false;
            for part in wire.chunks(step) {
                done = d.feed(part, &mut out).unwrap();
            }
            assert!(done, "step {step}");
            assert_eq!(out, b"hello world", "step {step}");
        }
        assert!(ChunkedDecoder::default().feed(b"zz\r\n", &mut Vec::new()).is_err());
    }

    #[test]
    fn sse_parser_returns_complete_data_lines_only() {
        let mut p = SseParser::default();
        assert!(p.feed(b"data: {\"a\":1}\n\ndata: {\"b\"").is_empty() == false);
        let mut p = SseParser::default();
        assert_eq!(p.feed(b"data: {\"a\":1}\n\nda"), vec!["{\"a\":1}".to_string()]);
        assert_eq!(p.feed(b"ta: [DONE]\r\n\r\n: comment\n"), vec!["[DONE]".to_string()]);
    }

    #[test]
    fn get_with_content_length() {
        let port = fake_server(vec![(Duration::ZERO, b"HTTP/1.1 200 OK\r\nContent-Length: 15\r\n\r\n{\"status\":\"ok\"}".to_vec())]);
        let (st, body) = fetch(port, "GET", "/health", Some("k"), None, &AtomicBool::new(false), Duration::from_secs(5)).unwrap();
        assert_eq!((st, body.as_str()), (200, "{\"status\":\"ok\"}"));
    }

    #[test]
    fn streams_chunked_sse_in_order() {
        let head = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/event-stream\r\n\r\n".to_vec();
        let c1 = b"11\r\ndata: {\"c\":\"a\"}\n\n\r\n".to_vec();
        let c2 = b"11\r\ndata: {\"c\":\"b\"}\n\n\r\n0\r\n\r\n".to_vec();
        let port = fake_server(vec![(Duration::ZERO, head), (Duration::from_millis(50), c1), (Duration::from_millis(50), c2)]);
        let mut parser = SseParser::default();
        let mut got = Vec::new();
        let st = request(port, "POST", "/infill", None, Some("{}"), &AtomicBool::new(false), Duration::from_secs(5), &mut |b| {
            got.extend(parser.feed(b));
            Flow::Continue
        })
        .unwrap();
        assert_eq!(st, 200);
        assert_eq!(got, vec!["{\"c\":\"a\"}".to_string(), "{\"c\":\"b\"}".to_string()]);
    }

    #[test]
    fn cancel_aborts_a_stalled_stream_quickly() {
        let head = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n".to_vec();
        let port = fake_server(vec![(Duration::ZERO, head), (Duration::from_secs(10), b"0\r\n\r\n".to_vec())]);
        let cancel = Arc::new(AtomicBool::new(false));
        let c2 = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            c2.store(true, Ordering::Relaxed);
        });
        let t = Instant::now();
        let r = request(port, "POST", "/infill", None, Some("{}"), &cancel, Duration::from_secs(30), &mut |_| Flow::Continue);
        assert_eq!(r.unwrap_err(), CANCELLED);
        assert!(t.elapsed() < Duration::from_secs(2), "took {:?}", t.elapsed());
    }

    #[test]
    fn stop_flow_ends_the_request_and_timeout_is_reported() {
        let head = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n".to_vec();
        let port = fake_server(vec![(Duration::ZERO, head), (Duration::from_secs(5), b"0\r\n\r\n".to_vec())]);
        let st = request(port, "POST", "/x", None, Some("{}"), &AtomicBool::new(false), Duration::from_secs(10), &mut |_| Flow::Stop).unwrap();
        assert_eq!(st, 200);
        let port = fake_server(vec![(Duration::from_secs(5), b"x".to_vec())]);
        let e = fetch(port, "GET", "/slow", None, None, &AtomicBool::new(false), Duration::from_millis(400)).unwrap_err();
        assert!(e.contains("did not answer"), "{e}");
    }

    #[test]
    fn connection_refused_is_a_readable_error() {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        drop(l);
        let e = fetch(port, "GET", "/health", None, None, &AtomicBool::new(false), Duration::from_secs(2)).unwrap_err();
        assert!(e.contains("cannot reach the model server"), "{e}");
    }
}
