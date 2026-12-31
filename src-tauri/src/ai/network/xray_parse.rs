//! Rust parser & validator for Xray share links (`vless://`, `vmess://`, `trojan://`, `ss://`),
//! subscriptions (raw or base64), JSON configs/outbounds, hardened runtime config builder (loopback `127.0.0.1` only),
//! and strict log sanitization.

use std::collections::BTreeMap;
use std::sync::OnceLock;

use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const SUPPORTED_TRANSPORTS: [&str; 6] = ["tcp", "ws", "grpc", "httpupgrade", "xhttp", "kcp"];
const SUPPORTED_SS_CIPHERS: [&str; 11] = [
    "aes-128-gcm",
    "aes-256-gcm",
    "chacha20-poly1305",
    "chacha20-ietf-poly1305",
    "xchacha20-poly1305",
    "xchacha20-ietf-poly1305",
    "2022-blake3-aes-128-gcm",
    "2022-blake3-aes-256-gcm",
    "2022-blake3-chacha20-poly1305",
    "none",
    "plain",
];
const SUPPORTED_VMESS_CIPHERS: [&str; 5] = ["auto", "none", "zero", "aes-128-gcm", "chacha20-poly1305"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct XrayProfile {
    pub name: String,
    /// vless | vmess | trojan | shadowsocks
    pub protocol: String,
    pub host: String,
    pub port: u16,
    /// tcp | ws | grpc | httpupgrade | xhttp | kcp
    pub transport: String,
    /// none | tls | reality
    pub security: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uuid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub encryption: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flow: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alter_id: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cipher: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_header: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub service_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grpc_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub header_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sni: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alpn: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_insecure: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reality_pbk: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reality_sid: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reality_spx: Option<String>,
}

/// Non-secret summary returned to the webview and stored in `data/ai/xray-profiles.json`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct XrayProfileSummary {
    pub id: String,
    pub name: String,
    pub protocol: String,
    pub host: String,
    pub port: u16,
    pub transport: String,
    pub security: String,
    /// link | subscription | json
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_tested_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_error: Option<String>,
}

impl XrayProfile {
    pub fn to_summary(&self, id: String, source: &str) -> XrayProfileSummary {
        XrayProfileSummary {
            id,
            name: self.name.clone(),
            protocol: self.protocol.clone(),
            host: self.host.clone(),
            port: self.port,
            transport: self.transport.clone(),
            security: self.security.clone(),
            source: source.to_string(),
            latency_ms: None,
            last_tested_at: None,
            last_error: None,
        }
    }
}

pub fn decode_base64_text(input: &str) -> Option<String> {
    let cleaned: String = input.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if cleaned.is_empty() {
        return None;
    }
    let bytes = STANDARD
        .decode(&cleaned)
        .or_else(|_| STANDARD_NO_PAD.decode(&cleaned))
        .or_else(|_| URL_SAFE.decode(&cleaned))
        .or_else(|_| URL_SAFE_NO_PAD.decode(&cleaned))
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn is_valid_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b[8] == b'-'
        && b[13] == b'-'
        && b[18] == b'-'
        && b[23] == b'-'
        && b.iter().enumerate().all(|(i, &c)| matches!(i, 8 | 13 | 18 | 23) || c.is_ascii_hexdigit())
}

fn clean_host(raw: &str) -> Option<String> {
    let h = raw.trim().trim_start_matches('[').trim_end_matches(']').trim();
    if h.is_empty() || h.chars().any(|c| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '@' | '\\')) {
        return None;
    }
    Some(h.to_string())
}

fn split_host_port(authority: &str) -> Option<(String, u16)> {
    let t = authority.trim();
    if t.is_empty() {
        return None;
    }
    if let Some(after) = t.strip_prefix('[') {
        let (inside, rest) = after.split_once(']')?;
        let port = rest.strip_prefix(':')?.trim().parse::<u16>().ok().filter(|&p| p > 0)?;
        return Some((clean_host(inside)?, port));
    }
    let (host_raw, port_raw) = t.rsplit_once(':')?;
    let port = port_raw.trim().parse::<u16>().ok().filter(|&p| p > 0)?;
    Some((clean_host(host_raw)?, port))
}

fn parse_query(raw: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    for part in raw.split('&').filter(|p| !p.is_empty()) {
        if let Some((k, v)) = part.split_once('=') {
            let key = percent_decode(k).trim().to_ascii_lowercase();
            let val = percent_decode(v).trim().to_string();
            if !key.is_empty() {
                map.insert(key, val);
            }
        } else {
            let key = percent_decode(part).trim().to_ascii_lowercase();
            if !key.is_empty() {
                map.insert(key, String::new());
            }
        }
    }
    map
}

fn parse_transport(raw: Option<&str>) -> Result<String, String> {
    let v = raw.unwrap_or("").trim().to_ascii_lowercase();
    if v.is_empty() || v == "raw" || v == "h2" {
        return Ok("tcp".into());
    }
    if SUPPORTED_TRANSPORTS.contains(&v.as_str()) {
        Ok(v)
    } else {
        Err(format!("Unsupported transport {raw:?}. Supported: tcp, ws, grpc, httpupgrade, xhttp, kcp."))
    }
}

fn parse_security(raw: Option<&str>, default: &str) -> Result<String, String> {
    let v = raw.unwrap_or("").trim().to_ascii_lowercase();
    if v.is_empty() {
        return Ok(default.to_string());
    }
    match v.as_str() {
        "none" | "false" | "0" => Ok("none".into()),
        "tls" | "true" | "1" => Ok("tls".into()),
        "reality" => Ok("reality".into()),
        _ => Err(format!("Unsupported security mode {raw:?}. Supported: none, tls, reality.")),
    }
}

fn opt_non_empty(map: &BTreeMap<String, String>, key: &str) -> Option<String> {
    map.get(key).map(|s| s.trim()).filter(|s| !s.is_empty()).map(str::to_string)
}

fn parse_alpn(raw: Option<&str>) -> Option<Vec<String>> {
    let items: Vec<String> = raw?.split(',').map(|s| s.trim()).filter(|s| !s.is_empty()).map(str::to_string).collect();
    (!items.is_empty()).then_some(items)
}

pub fn parse_link(raw_link: &str) -> Result<XrayProfile, String> {
    let trimmed = raw_link.trim();
    if trimmed.is_empty() {
        return Err("Empty proxy link.".into());
    }
    let Some((scheme, rest)) = trimmed.split_once("://") else {
        return Err("Input does not start with a supported proxy URI (vless://, vmess://, trojan://, ss://).".into());
    };
    match scheme.to_ascii_lowercase().as_str() {
        "vless" => parse_vless(rest),
        "vmess" => parse_vmess(rest),
        "trojan" => parse_trojan(rest),
        "ss" => parse_shadowsocks(rest),
        other => Err(format!("Unsupported protocol \"{other}://\". Built-in Xray supports vless://, vmess://, trojan://, and ss:// links.")),
    }
}

fn is_public_non_local_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h == "localhost" || h == "::1" || h == "[::1]" {
        return false;
    }
    if let Ok(v4) = h.parse::<std::net::Ipv4Addr>() {
        return !(v4.is_loopback() || v4.is_private() || v4.is_link_local());
    }
    if let Ok(v6) = h.parse::<std::net::Ipv6Addr>() {
        let s = v6.segments();
        let is_ula = (s[0] & 0xfe00) == 0xfc00;
        let is_ll = (s[0] & 0xffc0) == 0xfe80;
        return !(v6.is_loopback() || is_ula || is_ll);
    }
    true
}

fn parse_vless(body: &str) -> Result<XrayProfile, String> {
    let (without_hash, name) = match body.split_once('#') {
        Some((b, n)) => (b, percent_decode(n).trim().to_string()),
        None => (body, String::new()),
    };
    let (before_q, query) = match without_hash.split_once('?') {
        Some((b, q)) => (b, parse_query(q)),
        None => (without_hash, BTreeMap::new()),
    };
    let (user_raw, hp_raw) = before_q.split_once('@').ok_or_else(|| "VLESS link is missing user@host:port.".to_string())?;
    let uuid = percent_decode(user_raw).trim().to_string();
    if !is_valid_uuid(&uuid) {
        return Err("VLESS link has an invalid or missing UUID.".into());
    }
    let (host, port) = split_host_port(hp_raw).ok_or_else(|| "VLESS link has an invalid host or port.".to_string())?;
    let security = parse_security(query.get("security").map(String::as_str), "none")?;
    let encryption = opt_non_empty(&query, "encryption").unwrap_or_else(|| "none".into());
    if security == "none" && encryption.eq_ignore_ascii_case("none") && is_public_non_local_host(&host) {
        return Err("Xray v26 rejects unencrypted VLESS (security=none, encryption=none) to public servers; use security=tls or security=reality.".into());
    }
    let transport = parse_transport(query.get("type").map(String::as_str))?;
    let reality_pbk = opt_non_empty(&query, "pbk");
    if security == "reality" && reality_pbk.is_none() {
        return Err("VLESS REALITY link is missing the required \"pbk\" (public key) parameter.".into());
    }
    let header_type = if query.get("headertype").map(|s| s.eq_ignore_ascii_case("http")).unwrap_or(false) { "http" } else { "none" };
    let grpc_mode = (transport == "grpc").then(|| match query.get("mode").map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("multi") | Some("multimode") => "multi".to_string(),
        _ if header_type == "http" => "multi".to_string(),
        _ => "gun".to_string(),
    });
    Ok(XrayProfile {
        name: if name.is_empty() { format!("{host}:{port}") } else { name },
        protocol: "vless".into(),
        host: host.clone(),
        port,
        uuid: Some(uuid),
        encryption: Some(encryption),
        flow: opt_non_empty(&query, "flow"),
        alter_id: None,
        cipher: None,
        password: None,
        path: opt_non_empty(&query, "path"),
        host_header: opt_non_empty(&query, "host"),
        service_name: opt_non_empty(&query, "servicename"),
        grpc_mode,
        header_type: Some(header_type.into()),
        sni: opt_non_empty(&query, "sni").or_else(|| (security != "none").then_some(host)),
        fingerprint: opt_non_empty(&query, "fp"),
        alpn: parse_alpn(query.get("alpn").map(String::as_str)),
        allow_insecure: query.get("allowinsecure").map(|v| v == "1" || v.eq_ignore_ascii_case("true")),
        reality_pbk,
        reality_sid: (security == "reality").then(|| query.get("sid").cloned().unwrap_or_default()),
        reality_spx: opt_non_empty(&query, "spx"),
    })
}

fn parse_vmess(body: &str) -> Result<XrayProfile, String> {
    let b64 = body.split('#').next().unwrap_or("").trim();
    if b64.is_empty() {
        return Err("VMess link is empty.".into());
    }
    let decoded = decode_base64_text(b64).ok_or_else(|| "VMess link payload is not valid base64.".to_string())?;
    let v: Value = serde_json::from_str(&decoded).map_err(|_| "VMess link payload is not valid JSON.".to_string())?;
    let obj = v.as_object().ok_or_else(|| "VMess link JSON must be an object.".to_string())?;
    let host = obj.get("add").and_then(Value::as_str).and_then(clean_host).ok_or_else(|| "VMess link is missing a valid server address (\"add\").".to_string())?;
    let port = match obj.get("port") {
        Some(Value::Number(n)) => n.as_u64().and_then(|x| u16::try_from(x).ok()).filter(|&p| p > 0),
        Some(Value::String(s)) => s.trim().parse::<u16>().ok().filter(|&p| p > 0),
        _ => None,
    }
    .ok_or_else(|| "VMess link has an invalid server port (\"port\").".to_string())?;
    let uuid = obj.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
    if !is_valid_uuid(&uuid) {
        return Err("VMess link has an invalid UUID format.".into());
    }
    let alter_id = match obj.get("aid") {
        None | Some(Value::Null) => 0u32,
        Some(Value::String(s)) if s.trim().is_empty() => 0u32,
        Some(Value::Number(n)) => n.as_u64().and_then(|x| u32::try_from(x).ok()).filter(|&x| x <= 65535).ok_or_else(|| "VMess link has an invalid alterId (\"aid\").".to_string())?,
        Some(Value::String(s)) => s.trim().parse::<u32>().ok().filter(|&x| x <= 65535).ok_or_else(|| "VMess link has an invalid alterId (\"aid\").".to_string())?,
        _ => return Err("VMess link has an invalid alterId (\"aid\").".into()),
    };
    let cipher = obj.get("scy").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).unwrap_or_else(|| "auto".into());
    if !SUPPORTED_VMESS_CIPHERS.contains(&cipher.as_str()) {
        return Err(format!("Unsupported VMess cipher \"{cipher}\"."));
    }
    let transport = parse_transport(obj.get("net").and_then(Value::as_str))?;
    let security = parse_security(obj.get("tls").and_then(Value::as_str), "none")?;
    let reality_pbk = obj.get("pbk").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    if security == "reality" && reality_pbk.is_none() {
        return Err("VMess REALITY link is missing the required \"pbk\" (public key) parameter.".into());
    }
    let ps = obj.get("ps").and_then(Value::as_str).map(str::trim).unwrap_or("");
    let path = obj.get("path").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    let service_name = obj
        .get("serviceName")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| (transport == "grpc").then(|| path.clone().filter(|p| !p.starts_with('/'))).flatten());
    let raw_type = obj.get("type").and_then(Value::as_str).map(|s| s.trim().to_ascii_lowercase()).unwrap_or_default();
    Ok(XrayProfile {
        name: if ps.is_empty() { format!("{host}:{port}") } else { ps.to_string() },
        protocol: "vmess".into(),
        host: host.clone(),
        port,
        uuid: Some(uuid),
        alter_id: Some(alter_id),
        cipher: Some(cipher),
        password: None,
        encryption: None,
        flow: None,
        transport: transport.clone(),
        security: security.clone(),
        path,
        host_header: obj.get("host").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        service_name,
        grpc_mode: (transport == "grpc").then(|| if raw_type == "multi" { "multi".into() } else { "gun".into() }),
        header_type: Some(if raw_type == "http" { "http".into() } else { "none".into() }),
        sni: obj.get("sni").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string).or_else(|| (security != "none").then_some(host)),
        fingerprint: obj.get("fp").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        alpn: parse_alpn(obj.get("alpn").and_then(Value::as_str)),
        allow_insecure: obj.get("allowInsecure").and_then(|x| x.as_bool().or_else(|| x.as_str().map(|s| s == "1" || s.eq_ignore_ascii_case("true")))),
        reality_pbk,
        reality_sid: (security == "reality").then(|| obj.get("sid").and_then(Value::as_str).unwrap_or("").trim().to_string()),
        reality_spx: obj.get("spx").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
    })
}

fn parse_trojan(body: &str) -> Result<XrayProfile, String> {
    let (without_hash, name) = match body.split_once('#') {
        Some((b, n)) => (b, percent_decode(n).trim().to_string()),
        None => (body, String::new()),
    };
    let (before_q, query) = match without_hash.split_once('?') {
        Some((b, q)) => (b, parse_query(q)),
        None => (without_hash, BTreeMap::new()),
    };
    let (pw_raw, hp_raw) = before_q.rsplit_once('@').ok_or_else(|| "Trojan link is missing password@host:port.".to_string())?;
    let password = percent_decode(pw_raw).trim().to_string();
    if password.is_empty() {
        return Err("Trojan link has an empty password.".into());
    }
    let (host, port) = split_host_port(hp_raw).ok_or_else(|| "Trojan link has an invalid host or port.".to_string())?;
    let security = parse_security(query.get("security").map(String::as_str), "tls")?;
    let transport = parse_transport(query.get("type").map(String::as_str))?;
    let reality_pbk = opt_non_empty(&query, "pbk");
    if security == "reality" && reality_pbk.is_none() {
        return Err("Trojan REALITY link is missing the required \"pbk\" (public key) parameter.".into());
    }
    let header_type = if query.get("headertype").map(|s| s.eq_ignore_ascii_case("http")).unwrap_or(false) { "http" } else { "none" };
    let grpc_mode = (transport == "grpc").then(|| match query.get("mode").map(|s| s.to_ascii_lowercase()).as_deref() {
        Some("multi") | Some("multimode") => "multi".to_string(),
        _ if header_type == "http" => "multi".to_string(),
        _ => "gun".to_string(),
    });
    Ok(XrayProfile {
        name: if name.is_empty() { format!("{host}:{port}") } else { name },
        protocol: "trojan".into(),
        host: host.clone(),
        port,
        password: Some(password),
        uuid: None,
        encryption: None,
        flow: None,
        alter_id: None,
        cipher: None,
        transport: transport.clone(),
        security: security.clone(),
        path: opt_non_empty(&query, "path"),
        host_header: opt_non_empty(&query, "host"),
        service_name: opt_non_empty(&query, "servicename"),
        grpc_mode,
        header_type: Some(header_type.into()),
        sni: opt_non_empty(&query, "sni").or_else(|| opt_non_empty(&query, "peer")).or_else(|| (security != "none").then_some(host)),
        fingerprint: opt_non_empty(&query, "fp"),
        alpn: parse_alpn(query.get("alpn").map(String::as_str)),
        allow_insecure: query.get("allowinsecure").map(|v| v == "1" || v.eq_ignore_ascii_case("true")),
        reality_pbk,
        reality_sid: (security == "reality").then(|| query.get("sid").cloned().unwrap_or_default()),
        reality_spx: opt_non_empty(&query, "spx"),
    })
}

fn parse_shadowsocks(body: &str) -> Result<XrayProfile, String> {
    if body.trim().is_empty() {
        return Err("Shadowsocks link is empty.".into());
    }
    let (without_hash, name) = match body.split_once('#') {
        Some((b, n)) => (b, percent_decode(n).trim().to_string()),
        None => (body, String::new()),
    };
    let (main_part, query) = match without_hash.split_once('?') {
        Some((b, q)) => (b, parse_query(q)),
        None => (without_hash, BTreeMap::new()),
    };
    if let Some(plugin) = opt_non_empty(&query, "plugin") {
        let plugin_name = plugin.split(';').next().unwrap_or("unknown");
        return Err(format!("Shadowsocks plugin \"{plugin_name}\" is not supported by Built-in Xray."));
    }
    let (method, password, host, port) = if let Some((ui_raw, hp_raw)) = main_part.rsplit_once('@') {
        let (host, port) = split_host_port(hp_raw).ok_or_else(|| "Shadowsocks link has an invalid host or port.".to_string())?;
        let ui_decoded = percent_decode(ui_raw);
        let ui = if ui_decoded.contains(':') {
            ui_decoded
        } else {
            decode_base64_text(&ui_decoded).ok_or_else(|| "Shadowsocks userinfo is not valid base64 or method:password.".to_string())?
        };
        let (m, p) = ui.split_once(':').ok_or_else(|| "Shadowsocks userinfo must contain method:password.".to_string())?;
        (m.trim().to_ascii_lowercase(), p.to_string(), host, port)
    } else {
        let dec = decode_base64_text(main_part).ok_or_else(|| "Legacy Shadowsocks link is not valid base64.".to_string())?;
        let (ui, hp_raw) = dec.rsplit_once('@').ok_or_else(|| "Legacy Shadowsocks payload is missing method:password@host:port.".to_string())?;
        let (m, p) = ui.split_once(':').ok_or_else(|| "Legacy Shadowsocks payload must contain method:password.".to_string())?;
        let (host, port) = split_host_port(hp_raw).ok_or_else(|| "Legacy Shadowsocks payload has an invalid host or port.".to_string())?;
        (m.trim().to_ascii_lowercase(), p.to_string(), host, port)
    };
    if !SUPPORTED_SS_CIPHERS.contains(&method.as_str()) {
        return Err(format!("Unsupported Shadowsocks cipher \"{method}\"."));
    }
    if password.is_empty() {
        return Err("Shadowsocks link has an empty password.".into());
    }
    Ok(XrayProfile {
        name: if name.is_empty() { format!("{host}:{port}") } else { name },
        protocol: "shadowsocks".into(),
        host,
        port,
        cipher: Some(method),
        password: Some(password),
        uuid: None,
        encryption: None,
        flow: None,
        alter_id: None,
        transport: "tcp".into(),
        security: "none".into(),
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
    })
}

pub fn parse_subscription_text(raw: &str) -> (Vec<XrayProfile>, Vec<String>) {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return (vec![], vec!["Subscription content is empty.".into()]);
    }
    let looks_like_uri = trimmed.lines().any(|l| {
        let t = l.trim().to_ascii_lowercase();
        t.starts_with("vless://") || t.starts_with("vmess://") || t.starts_with("trojan://") || t.starts_with("ss://") || t.contains("://")
    });
    let text = if !looks_like_uri && trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'=' | b'_' | b'-' | b'\r' | b'\n' | b' ')) {
        match decode_base64_text(trimmed) {
            Some(dec) => dec,
            None => return (vec![], vec!["Input is neither valid proxy links nor valid base64 subscription text.".into()]),
        }
    } else {
        trimmed.to_string()
    };
    let mut profiles = Vec::new();
    let mut errors = Vec::new();
    for (idx, line) in text.lines().enumerate() {
        let l = line.trim();
        if l.is_empty() || l.starts_with('#') || l.starts_with("//") {
            continue;
        }
        match parse_link(l) {
            Ok(p) => profiles.push(p),
            Err(e) => errors.push(format!("Line {}: {e}", idx + 1)),
        }
    }
    if profiles.is_empty() && errors.is_empty() {
        errors.push("No proxy links were found in the subscription.".into());
    }
    (profiles, errors)
}

pub fn parse_xray_json(raw: &str, fallback_name: Option<&str>) -> (Vec<XrayProfile>, Vec<String>) {
    let trimmed = raw.trim_start_matches('\u{feff}').trim();
    if trimmed.is_empty() {
        return (vec![], vec!["Xray JSON input is empty.".into()]);
    }
    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(e) => return (vec![], vec![format!("Invalid JSON: {e}")]),
    };
    let outbounds: Vec<&serde_json::Map<String, Value>> = match &parsed {
        Value::Array(arr) => arr.iter().filter_map(Value::as_object).collect(),
        Value::Object(obj) => {
            if let Some(arr) = obj.get("outbounds").and_then(Value::as_array) {
                arr.iter().filter_map(Value::as_object).collect()
            } else if obj.get("protocol").and_then(Value::as_str).is_some() {
                vec![obj]
            } else {
                return (vec![], vec!["JSON must be an Xray config with \"outbounds\", an array of outbounds, or a single outbound object.".into()]);
            }
        }
        _ => return (vec![], vec!["Xray JSON must be a JSON object or array.".into()]),
    };
    if outbounds.is_empty() {
        return (vec![], vec!["Xray JSON contains no outbounds.".into()]);
    }
    let mut profiles = Vec::new();
    let mut errors = Vec::new();
    for (i, obj) in outbounds.iter().enumerate() {
        let proto = obj.get("protocol").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
        if matches!(proto.as_str(), "freedom" | "blackhole" | "dns" | "loopback") {
            continue;
        }
        match parse_json_outbound(obj, i, if outbounds.len() == 1 { fallback_name } else { None }) {
            Ok(p) => profiles.push(p),
            Err(e) => errors.push(e),
        }
    }
    if profiles.is_empty() && errors.is_empty() {
        errors.push("Xray JSON only contains direct/block helper outbounds (freedom/blackhole); no proxy outbound was found.".into());
    }
    (profiles, errors)
}

fn parse_json_outbound(obj: &serde_json::Map<String, Value>, idx: usize, override_name: Option<&str>) -> Result<XrayProfile, String> {
    let proto = obj.get("protocol").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
    let settings = obj.get("settings").and_then(Value::as_object).ok_or_else(|| format!("Outbound #{} is missing \"settings\".", idx + 1))?;
    let stream = obj.get("streamSettings").and_then(Value::as_object);
    let transport = parse_transport(stream.and_then(|s| s.get("network")).and_then(Value::as_str))?;
    let security = parse_security(stream.and_then(|s| s.get("security")).and_then(Value::as_str), "none")?;
    let tag = obj.get("tag").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("proxy"));

    let ws = stream.and_then(|s| s.get("wsSettings")).and_then(Value::as_object);
    let grpc = stream.and_then(|s| s.get("grpcSettings")).and_then(Value::as_object);
    let tls = stream.and_then(|s| s.get("tlsSettings")).and_then(Value::as_object);
    let reality = stream.and_then(|s| s.get("realitySettings")).and_then(Value::as_object);
    let sni = tls
        .and_then(|t| t.get("serverName"))
        .and_then(Value::as_str)
        .or_else(|| reality.and_then(|r| r.get("serverName")).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let fp = tls
        .and_then(|t| t.get("fingerprint"))
        .and_then(Value::as_str)
        .or_else(|| reality.and_then(|r| r.get("fingerprint")).and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let reality_pbk = reality.and_then(|r| r.get("publicKey")).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    if security == "reality" && reality_pbk.is_none() {
        return Err(format!("Outbound #{} ({proto}) uses REALITY without realitySettings.publicKey.", idx + 1));
    }
    let ws_host = ws
        .and_then(|w| w.get("host").and_then(Value::as_str).or_else(|| {
            w.get("headers").and_then(Value::as_object).and_then(|h| h.get("Host").or_else(|| h.get("host"))).and_then(Value::as_str)
        }))
        .map(str::to_string);

    if proto == "vless" || proto == "vmess" {
        // Support both Xray v26 flat settings and legacy vnext arrays on import.
        let vnext = settings.get("vnext").and_then(Value::as_array).and_then(|a| a.first()).and_then(Value::as_object);
        let src = vnext.unwrap_or(settings);
        let user = vnext.and_then(|v| v.get("users")).and_then(Value::as_array).and_then(|a| a.first()).and_then(Value::as_object);
        let user_src = user.unwrap_or(settings);
        let host = src.get("address").and_then(Value::as_str).and_then(clean_host).ok_or_else(|| format!("Outbound #{} ({proto}) has an invalid address.", idx + 1))?;
        let port = src.get("port").and_then(Value::as_u64).and_then(|x| u16::try_from(x).ok()).filter(|&p| p > 0).ok_or_else(|| format!("Outbound #{} ({proto}) has an invalid port.", idx + 1))?;
        let uuid = user_src.get("id").and_then(Value::as_str).unwrap_or("").trim().to_string();
        if !is_valid_uuid(&uuid) {
            return Err(format!("Outbound #{} ({proto}) has an invalid UUID.", idx + 1));
        }
        return Ok(XrayProfile {
            name: override_name.map(str::to_string).or_else(|| tag.map(str::to_string)).unwrap_or_else(|| format!("{proto}://{host}:{port}")),
            protocol: proto.clone(),
            host: host.clone(),
            port,
            uuid: Some(uuid),
            encryption: (proto == "vless").then(|| user_src.get("encryption").and_then(Value::as_str).unwrap_or("none").to_string()),
            flow: (proto == "vless").then(|| user_src.get("flow").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string)).flatten(),
            alter_id: (proto == "vmess").then(|| user_src.get("alterId").and_then(Value::as_u64).unwrap_or(0) as u32),
            cipher: (proto == "vmess").then(|| user_src.get("security").and_then(Value::as_str).unwrap_or("auto").to_string()),
            password: None,
            transport: transport.clone(),
            security: security.clone(),
            path: ws.and_then(|w| w.get("path")).and_then(Value::as_str).map(str::to_string),
            host_header: ws_host,
            service_name: grpc.and_then(|g| g.get("serviceName")).and_then(Value::as_str).map(str::to_string),
            grpc_mode: (transport == "grpc").then(|| if grpc.and_then(|g| g.get("multiMode")).and_then(Value::as_bool).unwrap_or(false) { "multi".into() } else { "gun".into() }),
            header_type: Some("none".into()),
            sni: sni.or_else(|| (security != "none").then_some(host)),
            fingerprint: fp,
            alpn: None,
            allow_insecure: tls.and_then(|t| t.get("allowInsecure")).and_then(Value::as_bool),
            reality_pbk,
            reality_sid: (security == "reality").then(|| reality.and_then(|r| r.get("shortId")).and_then(Value::as_str).unwrap_or("").to_string()),
            reality_spx: reality.and_then(|r| r.get("spiderX")).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
        });
    }

    if proto == "trojan" || proto == "shadowsocks" {
        let servers = settings.get("servers").and_then(Value::as_array).and_then(|a| a.first()).and_then(Value::as_object);
        let srv = servers.unwrap_or(settings);
        let host = srv.get("address").and_then(Value::as_str).and_then(clean_host).ok_or_else(|| format!("Outbound #{} ({proto}) has an invalid address.", idx + 1))?;
        let port = srv.get("port").and_then(Value::as_u64).and_then(|x| u16::try_from(x).ok()).filter(|&p| p > 0).ok_or_else(|| format!("Outbound #{} ({proto}) has an invalid port.", idx + 1))?;
        let password = srv.get("password").and_then(Value::as_str).filter(|s| !s.is_empty()).ok_or_else(|| format!("Outbound #{} ({proto}) has an empty password.", idx + 1))?.to_string();
        let cipher = if proto == "shadowsocks" {
            let m = srv.get("method").and_then(Value::as_str).unwrap_or("").trim().to_ascii_lowercase();
            if !SUPPORTED_SS_CIPHERS.contains(&m.as_str()) {
                return Err(format!("Outbound #{} (shadowsocks) uses unsupported cipher \"{m}\".", idx + 1));
            }
            Some(m)
        } else {
            None
        };
        return Ok(XrayProfile {
            name: override_name.map(str::to_string).or_else(|| tag.map(str::to_string)).unwrap_or_else(|| format!("{proto}://{host}:{port}")),
            protocol: proto.clone(),
            host: host.clone(),
            port,
            password: Some(password),
            cipher,
            uuid: None,
            encryption: None,
            flow: None,
            alter_id: None,
            transport: if proto == "shadowsocks" { "tcp".into() } else { transport.clone() },
            security: if proto == "shadowsocks" { "none".into() } else { security.clone() },
            path: ws.and_then(|w| w.get("path")).and_then(Value::as_str).map(str::to_string),
            host_header: ws_host,
            service_name: grpc.and_then(|g| g.get("serviceName")).and_then(Value::as_str).map(str::to_string),
            grpc_mode: (transport == "grpc").then(|| if grpc.and_then(|g| g.get("multiMode")).and_then(Value::as_bool).unwrap_or(false) { "multi".into() } else { "gun".into() }),
            header_type: Some("none".into()),
            sni: sni.or_else(|| (security != "none").then_some(host)),
            fingerprint: fp,
            alpn: None,
            allow_insecure: tls.and_then(|t| t.get("allowInsecure")).and_then(Value::as_bool),
            reality_pbk,
            reality_sid: (security == "reality").then(|| reality.and_then(|r| r.get("shortId")).and_then(Value::as_str).unwrap_or("").to_string()),
            reality_spx: reality.and_then(|r| r.get("spiderX")).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string),
        });
    }

    Err(format!("Outbound #{} uses unsupported protocol \"{}\".", idx + 1, if proto.is_empty() { "unknown" } else { &proto }))
}

/// Builds a hardened Xray runtime JSON config whose ONLY inbound listens on `127.0.0.1:<local_http_port>`.
/// Never binds `0.0.0.0`, never creates a TUN device, and never modifies system proxy settings.
pub fn build_xray_config(profile: &XrayProfile, local_http_port: u16) -> Value {
    let mut stream = serde_json::Map::new();
    stream.insert("network".into(), json!(profile.transport));
    stream.insert("security".into(), json!(if profile.security == "none" { "" } else { &profile.security }));

    match profile.transport.as_str() {
        "ws" => {
            // Use `wsSettings.host` (Xray v26; `wsSettings.headers.Host` is deprecated).
            let mut ws = serde_json::Map::new();
            ws.insert("path".into(), json!(profile.path.as_deref().unwrap_or("/")));
            if let Some(h) = &profile.host_header {
                ws.insert("host".into(), json!(h));
            }
            stream.insert("wsSettings".into(), Value::Object(ws));
        }
        "grpc" => {
            stream.insert(
                "grpcSettings".into(),
                json!({
                    "serviceName": profile.service_name.as_deref().unwrap_or(""),
                    "multiMode": profile.grpc_mode.as_deref() == Some("multi")
                }),
            );
        }
        "httpupgrade" => {
            let mut u = serde_json::Map::new();
            u.insert("path".into(), json!(profile.path.as_deref().unwrap_or("/")));
            if let Some(h) = &profile.host_header {
                u.insert("host".into(), json!(h));
            }
            stream.insert("httpupgradeSettings".into(), Value::Object(u));
        }
        "xhttp" => {
            let mut x = serde_json::Map::new();
            x.insert("path".into(), json!(profile.path.as_deref().unwrap_or("/")));
            if let Some(h) = &profile.host_header {
                x.insert("host".into(), json!(h));
            }
            stream.insert("xhttpSettings".into(), Value::Object(x));
        }
        "tcp" if profile.header_type.as_deref() == Some("http") => {
            let mut headers = serde_json::Map::new();
            if let Some(h) = &profile.host_header {
                headers.insert("Host".into(), json!([h]));
            }
            stream.insert("tcpSettings".into(), json!({ "header": { "type": "http", "request": { "headers": headers } } }));
        }
        _ => {}
    }

    if profile.security == "tls" {
        // Do not emit `allowInsecure` (removed in Xray v26.12.31; certificates are always verified).
        let mut tls = serde_json::Map::new();
        tls.insert("serverName".into(), json!(profile.sni.as_deref().unwrap_or(&profile.host)));
        if let Some(fp) = &profile.fingerprint {
            tls.insert("fingerprint".into(), json!(fp));
        }
        if let Some(alpn) = &profile.alpn {
            if !alpn.is_empty() {
                tls.insert("alpn".into(), json!(alpn));
            }
        }
        stream.insert("tlsSettings".into(), Value::Object(tls));
    } else if profile.security == "reality" {
        let mut reality = serde_json::Map::new();
        reality.insert("show".into(), json!(false));
        reality.insert("serverName".into(), json!(profile.sni.as_deref().unwrap_or(&profile.host)));
        reality.insert("fingerprint".into(), json!(profile.fingerprint.as_deref().unwrap_or("chrome")));
        reality.insert("publicKey".into(), json!(profile.reality_pbk.as_deref().unwrap_or("")));
        reality.insert("shortId".into(), json!(profile.reality_sid.as_deref().unwrap_or("")));
        if let Some(spx) = &profile.reality_spx {
            reality.insert("spiderX".into(), json!(spx));
        }
        stream.insert("realitySettings".into(), Value::Object(reality));
    }

    // Xray v26.12.31 uses flat outbound `settings` (legacy `vnext` / `servers` were removed).
    let outbound = match profile.protocol.as_str() {
        "vless" => {
            let mut s = serde_json::Map::new();
            s.insert("address".into(), json!(profile.host));
            s.insert("port".into(), json!(profile.port));
            s.insert("id".into(), json!(profile.uuid.as_deref().unwrap_or("")));
            s.insert("encryption".into(), json!(profile.encryption.as_deref().unwrap_or("none")));
            if let Some(flow) = &profile.flow {
                if !flow.is_empty() {
                    s.insert("flow".into(), json!(flow));
                }
            }
            json!({
                "tag": "proxy",
                "protocol": "vless",
                "settings": Value::Object(s),
                "streamSettings": Value::Object(stream)
            })
        }
        "vmess" => {
            json!({
                "tag": "proxy",
                "protocol": "vmess",
                "settings": {
                    "address": profile.host,
                    "port": profile.port,
                    "id": profile.uuid.as_deref().unwrap_or(""),
                    "security": profile.cipher.as_deref().unwrap_or("auto")
                },
                "streamSettings": Value::Object(stream)
            })
        }
        "trojan" => {
            json!({
                "tag": "proxy",
                "protocol": "trojan",
                "settings": {
                    "address": profile.host,
                    "port": profile.port,
                    "password": profile.password.as_deref().unwrap_or("")
                },
                "streamSettings": Value::Object(stream)
            })
        }
        _ => {
            json!({
                "tag": "proxy",
                "protocol": "shadowsocks",
                "settings": {
                    "address": profile.host,
                    "port": profile.port,
                    "method": profile.cipher.as_deref().unwrap_or("aes-256-gcm"),
                    "password": profile.password.as_deref().unwrap_or("")
                },
                "streamSettings": Value::Object(stream)
            })
        }
    };

    json!({
        "log": { "loglevel": "warning" },
        "inbounds": [{
            "tag": "ai-http-in",
            "listen": "127.0.0.1",
            "port": local_http_port,
            "protocol": "http",
            "sniffing": { "enabled": false },
            "settings": { "timeout": 0 }
        }],
        "outbounds": [outbound]
    })
}

// ------------------------------------------------------------------------------------------ log sanitization

fn uri_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?i)\b(?:vless|vmess|trojan|ss|ssr|hysteria2?|hy2|tuic)://[^\s\x22'<>]+").unwrap())
}

fn uuid_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| regex::Regex::new(r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b").unwrap())
}

fn kv_re() -> &'static regex::Regex {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(r#"(?i)\b(password|passwd|pbk|publicKey|privateKey|shortId|sid|uuid|token|secret|authorization|api[-_]?key)\s*([:=])\s*("[^"]*"|'[^']*'|[^\s,;&"']+)"#)
            .unwrap()
    })
}

/// Redacts proxy URIs, UUIDs, and secret key-value pairs before storing or returning Xray logs.
pub fn sanitize_xray_log(line: &str) -> String {
    let step1 = uri_re().replace_all(line, "<redacted-uri>");
    let step2 = uuid_re().replace_all(&step1, "<redacted-uuid>");
    kv_re().replace_all(&step2, "$1$2<redacted>").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    const UUID: &str = "11111111-2222-3333-4444-555555555555";
    const PBK: &str = "6vA8nQ9yP2kL5mR7tU1wX3zB4cD6eF8gH0iJ2kL4mN6";

    #[test]
    fn parses_all_four_schemes_and_builds_loopback_config() {
        let vless = parse_link(&format!(
            "vless://{UUID}@edge.example.com:443?encryption=none&security=reality&sni=www.cloudflare.com&fp=chrome&pbk={PBK}&sid=ab12&flow=xtls-rprx-vision&type=grpc&serviceName=api#DE"
        ))
        .unwrap();
        assert_eq!((vless.protocol.as_str(), vless.transport.as_str(), vless.security.as_str()), ("vless", "grpc", "reality"));
        let cfg = build_xray_config(&vless, 41234);
        assert_eq!(cfg["inbounds"][0]["listen"], "127.0.0.1");
        assert_eq!(cfg["inbounds"][0]["port"], 41234);
        assert!(cfg["outbounds"][0]["settings"].get("vnext").is_none(), "Xray v26 requires flat settings");
        assert_eq!(cfg["outbounds"][0]["settings"]["address"], "edge.example.com");
        assert_eq!(cfg["outbounds"][0]["settings"]["port"], 443);
        assert_eq!(cfg["outbounds"][0]["settings"]["id"], UUID);
        assert_eq!(cfg["outbounds"][0]["streamSettings"]["realitySettings"]["publicKey"], PBK);

        let vmess_json = format!(r#"{{"ps":"VM","add":"v.example.com","port":"443","id":"{UUID}","net":"ws","path":"/ws","tls":"tls"}}"#);
        let vmess = parse_link(&format!("vmess://{}", STANDARD.encode(vmess_json))).unwrap();
        assert_eq!((vmess.protocol.as_str(), vmess.transport.as_str(), vmess.security.as_str()), ("vmess", "ws", "tls"));

        let trojan = parse_link("trojan://p%40ss@t.example.com:443?security=tls&type=ws&path=%2Ft#TR").unwrap();
        assert_eq!((trojan.protocol.as_str(), trojan.password.as_deref()), ("trojan", Some("p@ss")));

        let ss = parse_link(&format!("ss://{}@1.2.3.4:8388#SS", STANDARD.encode("aes-256-gcm:secret"))).unwrap();
        assert_eq!((ss.protocol.as_str(), ss.cipher.as_deref()), ("shadowsocks", Some("aes-256-gcm")));
    }

    #[test]
    fn rejects_malformed_and_unsupported_links() {
        assert!(parse_link("hysteria2://x@y:443").unwrap_err().contains("Unsupported protocol"));
        assert!(parse_link(&format!("vless://{UUID}@a.com:443?security=reality")).unwrap_err().contains("pbk"));
        assert!(parse_link(&format!("vless://{UUID}@a.com:443?security=none")).unwrap_err().contains("unencrypted VLESS"));
        assert!(parse_link("vless://not-uuid@a.com:443").unwrap_err().contains("UUID"));
        assert!(parse_link("trojan://secret@a.com:0").is_err());
        assert!(parse_link(&format!("ss://{}@1.2.3.4:8388?plugin=obfs-local", STANDARD.encode("aes-256-gcm:pw"))).is_err());
    }

    #[test]
    fn sanitizes_logs_and_parses_subscriptions_and_json() {
        let dirty = format!("dial vless://{UUID}@secret.host:443?pbk={PBK} password=\"topsec\" uuid={UUID}");
        let clean = sanitize_xray_log(&dirty);
        assert!(!clean.contains(UUID));
        assert!(!clean.contains(PBK));
        assert!(!clean.contains("topsec"));
        assert!(!clean.contains("secret.host"));

        let sub = format!("vless://{UUID}@a.com:443#A\nhysteria2://bad@b.com:443\ntrojan://pw@c.com:443#C");
        let (ok, errs) = parse_subscription_text(&STANDARD.encode(&sub));
        assert_eq!(ok.len(), 2);
        assert_eq!(errs.len(), 1);

        let json_cfg = format!(
            r#"{{"inbounds":[{{"listen":"0.0.0.0","port":1080}}],"outbounds":[{{"protocol":"vless","settings":{{"vnext":[{{"address":"x.com","port":443,"users":[{{"id":"{UUID}"}}]}}]}},"streamSettings":{{"network":"tcp","security":"none"}}}},{{"protocol":"freedom"}}]}}"#
        );
        let (jok, jerrs) = parse_xray_json(&json_cfg, Some("Custom"));
        assert!(jerrs.is_empty());
        assert_eq!(jok.len(), 1);
        let built = build_xray_config(&jok[0], 55555);
        assert_eq!(built["inbounds"][0]["listen"], "127.0.0.1");
    }
}
