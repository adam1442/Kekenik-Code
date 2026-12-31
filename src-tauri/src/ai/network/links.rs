//! Parser for the server descriptions people receive: `vless://`, `vmess://`, `trojan://`, `ss://` links, subscription
//! bodies (plain or base64 lists) and Xray JSON. The result is a sanitized Xray *outbound* in the flat form of the pinned
//! release (`settings.address`, not `vnext` / `servers`). Nothing else of a JSON file is ever used: no inbounds, routing,
//! `sockopt` or file paths.
//!
//! Error messages never repeat the input, so they are safe to show and to log.

use std::net::IpAddr;

use base64::engine::general_purpose::{STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use serde_json::{json, Map, Value};

pub const MAX_INPUT: usize = 1024 * 1024;
pub const MAX_SERVERS: usize = 300;

/// One server, ready to be put into an Xray configuration.
#[derive(Debug, Clone)]
pub struct Server {
    pub name: String,
    /// vless | vmess | trojan | shadowsocks
    pub protocol: String,
    pub address: String,
    pub port: u16,
    /// raw | ws | grpc | xhttp | httpupgrade
    pub network: String,
    /// none | tls | reality
    pub security: String,
    pub outbound: Value,
    /// Things that were changed or ignored while importing.
    pub warnings: Vec<String>,
}

#[derive(Debug, Default)]
pub struct Parsed {
    pub servers: Vec<Server>,
    /// One message per refused entry ("line 3: ...").
    pub errors: Vec<String>,
}

// ------------------------------------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------------------------------------

/// Any of the four base64 flavours, ignoring white space.
fn decode_base64(s: &str) -> Option<String> {
    let clean: String = s.chars().filter(|c| !c.is_ascii_whitespace() && *c != '=').map(|c| match c {
        '-' => '+',
        '_' => '/',
        c => c,
    }).collect();
    if clean.is_empty() {
        return None;
    }
    String::from_utf8(STANDARD_NO_PAD.decode(clean).ok()?).ok()
}

/// `%XX` decoding; `+` stays `+` (it is a normal character in passwords and base64).
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| (c as char).to_digit(16);
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn clean_name(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(80).collect::<String>().trim().to_string()
}

struct Uri {
    user: String,
    host: String,
    port: u16,
    query: Vec<(String, String)>,
    name: String,
}

impl Uri {
    /// Parameter value (percent-decoded); empty values count as absent.
    fn get(&self, key: &str) -> Option<&str> {
        self.query.iter().find(|(k, _)| k.eq_ignore_ascii_case(key)).map(|(_, v)| v.as_str()).filter(|v| !v.is_empty())
    }
}

fn split_host_port(s: &str) -> Result<(String, u16), String> {
    let (host, port) = if let Some(rest) = s.strip_prefix('[') {
        let (h, tail) = rest.split_once(']').ok_or("the IPv6 address is missing its closing bracket")?;
        (h, tail.strip_prefix(':').ok_or("the port is missing")?)
    } else {
        let (h, p) = s.rsplit_once(':').ok_or("the port is missing")?;
        if h.contains(':') {
            return Err("an IPv6 address must be written in [brackets]".into());
        }
        (h, p)
    };
    let port: u16 = port.parse().ok().filter(|p| *p != 0).ok_or("the port must be a number from 1 to 65535")?;
    check_address(host)?;
    Ok((host.to_string(), port))
}

fn check_address(host: &str) -> Result<(), String> {
    let ok = !host.is_empty()
        && host.len() <= 253
        && !host.chars().any(|c| c.is_whitespace() || c.is_control() || "/\\@?#\"'".contains(c));
    if ok {
        Ok(())
    } else {
        Err("the server address is missing or contains characters that are not allowed".into())
    }
}

/// `rest` = everything after `scheme://`.
fn parse_uri(rest: &str) -> Result<Uri, String> {
    let (rest, frag) = rest.split_once('#').unwrap_or((rest, ""));
    let (rest, query) = rest.split_once('?').unwrap_or((rest, ""));
    let (user, hostport) = rest.rsplit_once('@').ok_or("the link has no \"user@server:port\" part")?;
    let hostport = hostport.trim_end_matches('/');
    let (host, port) = split_host_port(hostport)?;
    let query = query
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (percent_decode(k), percent_decode(v))
        })
        .collect();
    Ok(Uri { user: percent_decode(user), host, port, query, name: clean_name(&percent_decode(frag)) })
}

/// Private and loopback targets are the only ones Xray accepts without encryption.
fn is_private(host: &str) -> bool {
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(v)) => v.is_loopback() || v.is_private() || v.is_link_local(),
        Ok(IpAddr::V6(v)) => v.is_loopback() || (v.segments()[0] & 0xfe00) == 0xfc00,
        Err(_) => host.eq_ignore_ascii_case("localhost"),
    }
}

fn valid_user_id(id: &str) -> bool {
    let uuid = id.len() == 36
        && id.char_indices().all(|(i, c)| if matches!(i, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() });
    // Xray also accepts a short free string and derives a UUID from it.
    uuid || (!id.is_empty() && id.len() <= 30 && !id.chars().any(|c| c.is_whitespace() || c.is_control()))
}

// ------------------------------------------------------------------------------------------
// Transport and TLS settings of links
// ------------------------------------------------------------------------------------------

struct Stream {
    network: String,
    security: String,
    value: Value,
}

fn normal_network(n: &str) -> Result<&'static str, String> {
    match n.to_ascii_lowercase().as_str() {
        "" | "tcp" | "raw" => Ok("raw"),
        "ws" | "websocket" => Ok("ws"),
        "grpc" | "gun" => Ok("grpc"),
        "xhttp" | "splithttp" => Ok("xhttp"),
        "httpupgrade" => Ok("httpupgrade"),
        "kcp" | "mkcp" => Err("the mKCP transport is not supported".into()),
        "quic" => Err("the QUIC transport was removed from Xray".into()),
        "h2" | "http" => Err("the HTTP/2 transport was removed from Xray (ask for an XHTTP server)".into()),
        _ => Err("unknown transport type in the link".into()),
    }
}

#[derive(Default)]
struct StreamParams<'a> {
    network: &'a str,
    security: &'a str,
    sni: Option<&'a str>,
    host: Option<&'a str>,
    path: Option<&'a str>,
    fp: Option<&'a str>,
    alpn: Option<&'a str>,
    pbk: Option<&'a str>,
    sid: Option<&'a str>,
    spx: Option<&'a str>,
    service: Option<&'a str>,
    mode: Option<&'a str>,
    authority: Option<&'a str>,
    header_type: Option<&'a str>,
    insecure: bool,
}

fn put(m: &mut Map<String, Value>, key: &str, v: Option<&str>) {
    if let Some(v) = v.filter(|v| !v.is_empty()) {
        m.insert(key.into(), Value::String(v.into()));
    }
}

fn build_stream(p: &StreamParams, address: &str, warnings: &mut Vec<String>) -> Result<Stream, String> {
    let network = normal_network(p.network)?;
    let security = match p.security.to_ascii_lowercase().as_str() {
        "" | "none" => "none",
        "tls" => "tls",
        "reality" => "reality",
        "xtls" => return Err("the old XTLS security was removed from Xray (ask for a REALITY or TLS server)".into()),
        _ => return Err("unknown security type in the link".into()),
    };
    let mut s = Map::new();
    s.insert("network".into(), json!(network));
    s.insert("security".into(), json!(security));

    // SNI defaults to the HTTP host, then to the server name.
    let host_name = p.host.and_then(|h| h.split(',').next());
    let sni = p.sni.or(host_name).or_else(|| address.parse::<IpAddr>().is_err().then_some(address));
    match security {
        "tls" => {
            let mut t = Map::new();
            put(&mut t, "serverName", sni);
            put(&mut t, "fingerprint", p.fp.or(Some("chrome")));
            if let Some(a) = p.alpn {
                let list: Vec<&str> = a.split(',').map(str::trim).filter(|x| !x.is_empty()).collect();
                if !list.is_empty() {
                    t.insert("alpn".into(), json!(list));
                }
            }
            if p.insecure {
                warnings.push("The link asks to skip certificate checks (allowInsecure). Xray removed that option, so the certificate is verified.".into());
            }
            s.insert("tlsSettings".into(), Value::Object(t));
        }
        "reality" => {
            let key = p.pbk.ok_or("a REALITY link needs the public key (pbk)")?;
            if URL_SAFE_NO_PAD.decode(key.trim_end_matches('=')).map(|k| k.len()) != Ok(32) {
                return Err("the REALITY public key (pbk) is not valid".into());
            }
            let sid = p.sid.unwrap_or("");
            if sid.len() > 16 || sid.len() % 2 != 0 || !sid.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err("the REALITY short id (sid) must be up to 16 hexadecimal digits".into());
            }
            if network != "raw" && network != "grpc" && network != "xhttp" {
                return Err("REALITY works only with the raw (tcp), grpc or xhttp transport".into());
            }
            let mut r = Map::new();
            put(&mut r, "serverName", Some(sni.ok_or("a REALITY link needs the server name (sni)")?));
            put(&mut r, "fingerprint", p.fp.or(Some("chrome")));
            put(&mut r, "password", Some(key));
            put(&mut r, "shortId", Some(sid));
            put(&mut r, "spiderX", p.spx);
            s.insert("realitySettings".into(), Value::Object(r));
        }
        _ => {}
    }

    let mut n = Map::new();
    match network {
        "ws" | "httpupgrade" | "xhttp" => {
            put(&mut n, "path", p.path);
            put(&mut n, "host", p.host);
            if network == "xhttp" {
                put(&mut n, "mode", p.mode);
            }
        }
        "grpc" => {
            put(&mut n, "serviceName", p.service.or(p.path));
            put(&mut n, "authority", p.authority);
            if p.mode == Some("multi") {
                n.insert("multiMode".into(), json!(true));
            }
        }
        _ => match p.header_type.unwrap_or("none") {
            "none" | "" => {}
            "http" => {
                let paths: Vec<&str> = p.path.unwrap_or("/").split(',').collect();
                let hosts: Vec<&str> = p.host.unwrap_or("").split(',').filter(|h| !h.is_empty()).collect();
                let mut request = json!({ "path": paths });
                if !hosts.is_empty() {
                    request["headers"] = json!({ "Host": hosts });
                }
                n.insert("header".into(), json!({ "type": "http", "request": request }));
            }
            _ => return Err("this TCP header type is not supported".into()),
        },
    }
    if !n.is_empty() {
        s.insert(format!("{network}Settings"), Value::Object(n));
    }
    Ok(Stream { network: network.into(), security: security.into(), value: Value::Object(s) })
}

fn stream_from_query<'a>(u: &'a Uri, default_security: &'a str) -> StreamParams<'a> {
    let truthy = |k: &str| u.get(k).is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    StreamParams {
        network: u.get("type").unwrap_or(""),
        security: u.get("security").unwrap_or(default_security),
        sni: u.get("sni").or_else(|| u.get("peer")),
        host: u.get("host"),
        path: u.get("path"),
        fp: u.get("fp"),
        alpn: u.get("alpn"),
        pbk: u.get("pbk"),
        sid: u.get("sid"),
        spx: u.get("spx"),
        service: u.get("serviceName"),
        mode: u.get("mode"),
        authority: u.get("authority"),
        header_type: u.get("headerType"),
        insecure: truthy("allowInsecure") || truthy("insecure"),
    }
}

// ------------------------------------------------------------------------------------------
// The four protocols
// ------------------------------------------------------------------------------------------

fn server(protocol: &str, name: String, address: String, port: u16, settings: Value, stream: Stream, warnings: Vec<String>) -> Server {
    let name = if name.is_empty() { format!("{protocol} {address}:{port}") } else { name };
    let outbound = json!({ "tag": "proxy", "protocol": protocol, "settings": settings, "streamSettings": stream.value });
    Server { name, protocol: protocol.into(), address, port, network: stream.network, security: stream.security, outbound, warnings }
}

fn vless(rest: &str) -> Result<Server, String> {
    let u = parse_uri(rest)?;
    if !valid_user_id(&u.user) {
        return Err("the VLESS user id is missing or not valid".into());
    }
    let mut warnings = Vec::new();
    let st = build_stream(&stream_from_query(&u, "none"), &u.host, &mut warnings)?;
    let encryption = u.get("encryption").unwrap_or("none");
    let flow = u.get("flow").unwrap_or("");
    check_flow(flow, &st)?;
    if st.security == "none" && encryption == "none" && !is_private(&u.host) {
        return Err("this VLESS server has no TLS, REALITY or VLESS encryption; Xray refuses such unprotected connections".into());
    }
    let mut settings = json!({ "address": u.host, "port": u.port, "id": u.user, "encryption": encryption });
    if !flow.is_empty() {
        settings["flow"] = json!(flow);
    }
    Ok(server("vless", u.name.clone(), u.host.clone(), u.port, settings, st, warnings))
}

fn check_flow(flow: &str, st: &Stream) -> Result<(), String> {
    match flow {
        "" => Ok(()),
        "xtls-rprx-vision" | "xtls-rprx-vision-udp443" => {
            if st.security == "none" || st.network != "raw" {
                Err("the Vision flow needs the raw (tcp) transport with TLS or REALITY".into())
            } else {
                Ok(())
            }
        }
        _ => Err("this flow type was removed from Xray (only xtls-rprx-vision is supported)".into()),
    }
}

fn trojan(rest: &str) -> Result<Server, String> {
    let u = parse_uri(rest)?;
    if u.user.is_empty() {
        return Err("the Trojan password is missing".into());
    }
    if u.get("flow").is_some() {
        return Err("Trojan with a flow (XTLS) was removed from Xray".into());
    }
    let mut warnings = Vec::new();
    let st = build_stream(&stream_from_query(&u, "tls"), &u.host, &mut warnings)?;
    if st.security == "none" && !is_private(&u.host) {
        return Err("Trojan without TLS or REALITY would send the password unprotected; not supported".into());
    }
    let settings = json!({ "address": u.host, "port": u.port, "password": u.user });
    Ok(server("trojan", u.name.clone(), u.host.clone(), u.port, settings, st, warnings))
}

/// A JSON field that may be written as a string or a number.
fn text(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        _ => String::new(),
    }
}

fn vmess(rest: &str) -> Result<Server, String> {
    let (body, frag) = rest.split_once('#').unwrap_or((rest, ""));
    let decoded = decode_base64(body.split('?').next().unwrap_or(""))
        .ok_or("the vmess link is not base64 (only the common \"v2rayN\" share format is supported)")?;
    let v: Value = serde_json::from_str(&decoded).map_err(|_| "the vmess link does not contain valid JSON")?;
    let address = text(&v, "add");
    check_address(&address)?;
    let port: u16 = text(&v, "port").parse().ok().filter(|p| *p != 0).ok_or("the port must be a number from 1 to 65535")?;
    let id = text(&v, "id");
    if !valid_user_id(&id) {
        return Err("the VMess user id is missing or not valid".into());
    }
    let mut warnings = Vec::new();
    if !matches!(text(&v, "aid").as_str(), "" | "0") {
        warnings.push("alterId is ignored: Xray only speaks the modern (AEAD) VMess.".into());
    }
    let (net, kind, host, path, sni, alpn, fp, tls) =
        (text(&v, "net"), text(&v, "type"), text(&v, "host"), text(&v, "path"), text(&v, "sni"), text(&v, "alpn"), text(&v, "fp"), text(&v, "tls"));
    let opt = |s: &String| (!s.is_empty()).then(|| s.clone());
    let (host, path, sni, alpn, fp) = (opt(&host), opt(&path), opt(&sni), opt(&alpn), opt(&fp));
    let network = normal_network(&net)?;
    let params = StreamParams {
        network,
        security: &tls,
        sni: sni.as_deref(),
        host: host.as_deref(),
        path: path.as_deref(),
        fp: fp.as_deref(),
        alpn: alpn.as_deref(),
        // In this format "type" is the TCP header type, or the gRPC mode.
        header_type: (network == "raw").then_some(kind.as_str()),
        mode: matches!(network, "grpc" | "xhttp").then_some(kind.as_str()).filter(|k| *k != "none"),
        authority: host.as_deref().filter(|_| network == "grpc"),
        insecure: matches!(text(&v, "allowInsecure").as_str(), "1" | "true"),
        ..StreamParams::default()
    };
    let st = build_stream(&params, &address, &mut warnings)?;
    let cipher = match text(&v, "scy").as_str() {
        "" => "auto".to_string(),
        s @ ("auto" | "aes-128-gcm" | "chacha20-poly1305" | "none" | "zero") => s.to_string(),
        _ => return Err("unknown VMess cipher (scy)".into()),
    };
    let name = clean_name(&if text(&v, "ps").is_empty() { percent_decode(frag) } else { text(&v, "ps") });
    let settings = json!({ "address": address, "port": port, "id": id, "security": cipher });
    Ok(server("vmess", name, address, port, settings, st, warnings))
}

fn check_ss(method: &str, password: &str) -> Result<String, String> {
    let method = method.to_ascii_lowercase();
    let supported = [
        "aes-128-gcm", "aes-256-gcm", "chacha20-poly1305", "chacha20-ietf-poly1305", "xchacha20-poly1305", "xchacha20-ietf-poly1305",
        "2022-blake3-aes-128-gcm", "2022-blake3-aes-256-gcm", "2022-blake3-chacha20-poly1305",
    ];
    if !supported.contains(&method.as_str()) {
        return Err("this Shadowsocks cipher is not supported by Xray (old stream ciphers were removed; use an AEAD or 2022 cipher)".into());
    }
    if password.is_empty() {
        return Err("the Shadowsocks password is missing".into());
    }
    Ok(method)
}

fn shadowsocks(rest: &str) -> Result<Server, String> {
    let (body, frag) = rest.split_once('#').unwrap_or((rest, ""));
    let (body, query) = body.split_once('?').unwrap_or((body, ""));
    if query.split('&').any(|p| p.starts_with("plugin=")) {
        return Err("Shadowsocks plugins (obfs, v2ray-plugin) are not supported".into());
    }
    let body = body.trim_end_matches('/');
    // SIP002: base64(method:password)@host:port, or method:percent-password@host:port. Legacy: base64 of everything.
    let full = if body.contains('@') { body.to_string() } else { decode_base64(body).ok_or("the ss link is not valid base64")? };
    let (user, hostport) = full.rsplit_once('@').ok_or("the ss link has no \"@server:port\" part")?;
    let user = if user.contains(':') {
        if body.contains('@') { percent_decode(user) } else { user.to_string() }
    } else {
        decode_base64(&percent_decode(user)).ok_or("the method and password of the ss link are not valid base64")?
    };
    let (method, password) = user.split_once(':').ok_or("the ss link needs \"method:password\"")?;
    let method = check_ss(method, password)?;
    let (address, port) = split_host_port(hostport)?;
    let settings = json!({ "address": address, "port": port, "method": method, "password": password });
    let stream = Stream { network: "raw".into(), security: "none".into(), value: json!({ "network": "raw" }) };
    Ok(server("shadowsocks", clean_name(&percent_decode(frag)), address, port, settings, stream, Vec::new()))
}

/// One link.
pub fn parse_link(link: &str) -> Result<Server, String> {
    let link = link.trim();
    let (scheme, rest) = link.split_once("://").ok_or("this is not a server link (expected vless://, vmess://, trojan:// or ss://)")?;
    match scheme.to_ascii_lowercase().as_str() {
        "vless" => vless(rest),
        "vmess" => vmess(rest),
        "trojan" => trojan(rest),
        "ss" => shadowsocks(rest),
        "ssr" => Err("ShadowsocksR (ssr://) is not supported".into()),
        "hysteria" | "hysteria2" | "hy2" | "tuic" => Err("Hysteria and TUIC links are not supported".into()),
        "wireguard" | "wg" => Err("WireGuard links are not supported".into()),
        "http" | "https" => Err("this is a web address: add it as a subscription".into()),
        _ => Err("unsupported link type (expected vless://, vmess://, trojan:// or ss://)".into()),
    }
}

// ------------------------------------------------------------------------------------------
// Xray JSON
// ------------------------------------------------------------------------------------------

/// Removes, at any depth, the keys that could make Xray touch files or other network paths.
fn strip_dangerous(v: &mut Value) {
    match v {
        Value::Object(m) => {
            for k in ["sockopt", "masterKeyLog", "certificates", "certificateFile", "keyFile", "allowInsecure", "dialerProxy", "proxySettings", "sendThrough"] {
                m.remove(k);
            }
            m.values_mut().for_each(strip_dangerous);
        }
        Value::Array(a) => a.iter_mut().for_each(strip_dangerous),
        _ => {}
    }
}

fn find_insecure(v: &Value) -> bool {
    match v {
        Value::Object(m) => m.get("allowInsecure") == Some(&Value::Bool(true)) || m.values().any(find_insecure),
        Value::Array(a) => a.iter().any(find_insecure),
        _ => false,
    }
}

fn from_outbound(o: &Value, name: &str) -> Result<Server, String> {
    let protocol = o.get("protocol").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
    if !matches!(protocol.as_str(), "vless" | "vmess" | "trojan" | "shadowsocks") {
        return Err("only vless, vmess, trojan and shadowsocks outbounds are supported".into());
    }
    let settings = o.get("settings").ok_or("the outbound has no \"settings\"")?;
    // Old files nest the server in vnext[0].users[0] / servers[0]; the pinned Xray only takes the flat form.
    let entry = settings.get("vnext").or_else(|| settings.get("servers")).and_then(|l| l.get(0)).unwrap_or(settings);
    let user = entry.get("users").and_then(|l| l.get(0)).unwrap_or(entry);
    let address = text(entry, "address");
    check_address(&address)?;
    let port: u16 = text(entry, "port").parse().ok().filter(|p| *p != 0).ok_or("the outbound has no valid port")?;
    let mut flat = json!({ "address": address, "port": port });
    let copy: &[&str] = match protocol.as_str() {
        "vless" => &["id", "flow", "encryption"],
        "vmess" => &["id", "security"],
        "trojan" => &["password"],
        _ => &["method", "password", "uot"],
    };
    for k in copy {
        if let Some(v) = user.get(*k) {
            flat[*k] = v.clone();
        }
    }
    match protocol.as_str() {
        "vless" | "vmess" => {
            if !valid_user_id(&text(&flat, "id")) {
                return Err("the user id is missing or not valid".into());
            }
            if protocol == "vless" && flat.get("encryption").is_none() {
                flat["encryption"] = json!("none");
            }
        }
        "trojan" => {
            if text(&flat, "password").is_empty() {
                return Err("the Trojan password is missing".into());
            }
        }
        _ => {
            let m = check_ss(&text(&flat, "method"), &text(&flat, "password"))?;
            flat["method"] = json!(m);
        }
    }
    let mut warnings = Vec::new();
    let mut stream = o.get("streamSettings").cloned().unwrap_or_else(|| json!({}));
    if !stream.is_object() {
        return Err("\"streamSettings\" must be an object".into());
    }
    if find_insecure(&stream) {
        warnings.push("allowInsecure was removed (Xray no longer has it): the certificate is verified.".into());
    }
    strip_dangerous(&mut stream);
    let network = normal_network(stream.get("network").and_then(Value::as_str).unwrap_or(""))?;
    let security = stream.get("security").and_then(Value::as_str).unwrap_or("none").to_ascii_lowercase();
    let security = match security.as_str() {
        "" | "none" => "none",
        "tls" => "tls",
        "reality" => "reality",
        _ => return Err("this security type is not supported (use tls or reality)".into()),
    };
    stream["network"] = json!(network);
    let st = Stream { network: network.into(), security: security.into(), value: stream };
    if protocol == "vless" {
        check_flow(&text(&flat, "flow"), &st)?;
    }
    let unprotected = st.security == "none" && !is_private(&address);
    if unprotected && (protocol == "trojan" || (protocol == "vless" && text(&flat, "encryption") == "none")) {
        return Err("this server has no TLS or REALITY; Xray refuses such unprotected connections".into());
    }
    Ok(server(&protocol, clean_name(name), address, port, flat, st, warnings))
}

/// A full Xray configuration, a single outbound, or a list of either.
fn from_json(v: &Value, out: &mut Parsed, depth: u8) {
    if out.servers.len() + out.errors.len() >= MAX_SERVERS {
        return;
    }
    if let Some(list) = v.as_array() {
        if depth == 0 {
            list.iter().for_each(|x| from_json(x, out, 1));
        }
        return;
    }
    let name = text(v, "remarks");
    let outbounds: Vec<&Value> = match v.get("outbounds").and_then(Value::as_array) {
        // freedom / blackhole / dns helpers of a full configuration are not servers.
        Some(l) => l.iter().filter(|o| !matches!(o.get("protocol").and_then(Value::as_str), Some("freedom" | "blackhole" | "dns" | "loopback"))).collect(),
        None => vec![v],
    };
    if outbounds.is_empty() {
        out.errors.push("the JSON file contains no proxy outbound".into());
    }
    for o in outbounds {
        let tag = text(o, "tag");
        let n = if !name.is_empty() { name.clone() } else if tag == "proxy" { String::new() } else { tag };
        match from_outbound(o, &n) {
            Ok(s) => out.servers.push(s),
            Err(e) => out.errors.push(e),
        }
    }
}

// ------------------------------------------------------------------------------------------
// Entry point
// ------------------------------------------------------------------------------------------

/// Anything a user may paste or a subscription may return: links (one per line), a base64 list of links, or JSON.
pub fn parse(input: &str) -> Result<Parsed, String> {
    if input.len() > MAX_INPUT {
        return Err("the input is too large".into());
    }
    let text = input.trim_start_matches('\u{feff}').trim();
    if text.is_empty() {
        return Err("nothing to import".into());
    }
    let mut out = Parsed::default();
    if text.starts_with('{') || text.starts_with('[') {
        let v: Value = serde_json::from_str(text).map_err(|e| format!("the JSON is not valid (line {}, column {})", e.line(), e.column()))?;
        from_json(&v, &mut out, 0);
    } else {
        let decoded = if text.contains("://") {
            text.to_string()
        } else {
            decode_base64(text).filter(|d| d.contains("://")).ok_or("no server link found (expected vless://, vmess://, trojan://, ss://, a base64 list or Xray JSON)")?
        };
        for (i, line) in decoded.lines().map(str::trim).enumerate() {
            if line.is_empty() || line.starts_with('#') || line.starts_with("//") {
                continue;
            }
            if out.servers.len() + out.errors.len() >= MAX_SERVERS {
                out.errors.push(format!("only the first {MAX_SERVERS} entries are read"));
                break;
            }
            match parse_link(line) {
                Ok(s) => out.servers.push(s),
                Err(e) => out.errors.push(format!("line {}: {e}", i + 1)),
            }
        }
    }
    if out.servers.is_empty() {
        return Err(out.errors.first().cloned().unwrap_or_else(|| "no server found".into()));
    }
    Ok(out)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;

    const UUID: &str = "b831381d-6324-4d53-ad4f-8cda48b30811";
    const PBK: &str = "SbVKOEMjK0sIlbwg4akyBg5mL5KZwwB-ed4eEE7YnRc";

    fn b64(s: &str) -> String {
        STANDARD.encode(s)
    }

    fn vmess_link(v: Value) -> String {
        format!("vmess://{}", b64(&v.to_string()))
    }

    /// One valid example of every supported shape (also used to check them against a real Xray).
    pub(crate) fn samples() -> Vec<String> {
        vec![
            format!("vless://{UUID}@example.com:443?security=reality&sni=www.example.org&fp=firefox&pbk={PBK}&sid=ab12&spx=%2F&type=tcp&flow=xtls-rprx-vision#My%20REALITY"),
            format!("vless://{UUID}@example.com:443?security=tls&type=ws&host=cdn.example.com&path=%2Fws%3Fed%3D2048&sni=cdn.example.com&alpn=h2%2Chttp%2F1.1"),
            format!("vless://{UUID}@[2001:db8::1]:443?security=reality&sni=a.example&pbk={PBK}&type=grpc&serviceName=svc&mode=multi"),
            format!("vless://{UUID}@example.com:443?security=tls&type=xhttp&path=/x&mode=auto"),
            format!("vless://{UUID}@example.com:443?security=tls&type=httpupgrade&path=/u&host=h.example"),
            format!("vless://{UUID}@192.168.1.5:80?type=tcp&headerType=http&host=a.example&path=/"),
            vmess_link(json!({"v":"2","ps":"vm ws","add":"example.com","port":"443","id":UUID,"aid":"0","net":"ws","type":"none","host":"h.example","path":"/p","tls":"tls"})),
            vmess_link(json!({"v":2,"ps":"vm grpc","add":"1.2.3.4","port":8443,"id":UUID,"aid":64,"net":"grpc","type":"multi","path":"svc","tls":"tls","sni":"s.example","scy":"aes-128-gcm"})),
            vmess_link(json!({"add":"example.com","port":80,"id":UUID,"net":"tcp","type":"http","host":"a.example","tls":""})),
            "trojan://p%40ss@example.com:443?sni=s.example#tr".to_string(),
            "trojan://secret@example.com:443?type=grpc&serviceName=g&security=tls".to_string(),
            format!("ss://{}@example.com:8388#legacy-userinfo", b64("aes-256-gcm:pa:ss")),
            format!("ss://{}#all-base64", b64("chacha20-ietf-poly1305:pw@example.com:8388")),
            "ss://2022-blake3-aes-128-gcm:MTIzNDU2Nzg5MGFiY2RlZg%3D%3D@example.com:8388#2022".to_string(),
        ]
    }

    #[test]
    fn every_supported_link_shape_parses() {
        for l in samples() {
            let s = parse_link(&l).unwrap_or_else(|e| panic!("{l}: {e}"));
            assert!(s.port > 0 && !s.address.is_empty() && !s.name.is_empty());
            assert_eq!(s.outbound["settings"]["address"], json!(s.address));
            assert!(s.outbound["settings"].get("vnext").is_none() && s.outbound["settings"].get("servers").is_none());
        }
    }

    #[test]
    fn reality_and_transport_fields_are_mapped() {
        let s = parse_link(&samples()[0]).unwrap();
        assert_eq!((s.name.as_str(), s.network.as_str(), s.security.as_str()), ("My REALITY", "raw", "reality"));
        let r = &s.outbound["streamSettings"]["realitySettings"];
        assert_eq!((r["password"].as_str(), r["shortId"].as_str(), r["spiderX"].as_str(), r["fingerprint"].as_str()), (Some(PBK), Some("ab12"), Some("/"), Some("firefox")));
        assert_eq!(s.outbound["settings"]["flow"], "xtls-rprx-vision");
        let ws = parse_link(&samples()[1]).unwrap().outbound;
        assert_eq!(ws["streamSettings"]["wsSettings"]["path"], "/ws?ed=2048");
        assert_eq!(ws["streamSettings"]["tlsSettings"]["alpn"], json!(["h2", "http/1.1"]));
        let g = parse_link(&samples()[2]).unwrap();
        assert_eq!(g.address, "2001:db8::1");
        assert_eq!(g.outbound["streamSettings"]["grpcSettings"], json!({"serviceName": "svc", "multiMode": true}));
        let vm = parse_link(&samples()[7]).unwrap();
        assert_eq!(vm.outbound["streamSettings"]["grpcSettings"]["serviceName"], "svc");
        assert_eq!(vm.warnings.len(), 1);
        assert_eq!(parse_link(&samples()[9]).unwrap().outbound["settings"]["password"], "p@ss");
        assert_eq!(parse_link(&samples()[11]).unwrap().outbound["settings"]["password"], "pa:ss");
        assert_eq!(parse_link(&samples()[13]).unwrap().outbound["settings"]["password"], "MTIzNDU2Nzg5MGFiY2RlZg==");
    }

    #[test]
    fn broken_and_unsupported_links_give_a_reason_without_echoing_secrets() {
        let cases: Vec<(String, &str)> = vec![
            ("hello".into(), "not a server link"),
            ("vless://".into(), "user@server:port"),
            (format!("vless://{UUID}@example.com?security=tls"), "port is missing"),
            (format!("vless://{UUID}@example.com:0?security=tls"), "1 to 65535"),
            (format!("vless://{UUID}@example.com:70000?security=tls"), "1 to 65535"),
            (format!("vless://{UUID}@:443?security=tls"), "server address"),
            (format!("vless://{UUID}@2001:db8::1:443?security=tls"), "brackets"),
            ("vless://@example.com:443?security=tls".into(), "user id"),
            (format!("vless://{UUID}@example.com:443"), "unprotected"),
            (format!("vless://{UUID}@example.com:443?security=xtls"), "XTLS"),
            (format!("vless://{UUID}@example.com:443?security=tls&type=kcp"), "mKCP"),
            (format!("vless://{UUID}@example.com:443?security=tls&type=quic"), "QUIC"),
            (format!("vless://{UUID}@example.com:443?security=tls&type=ws&flow=xtls-rprx-vision"), "Vision"),
            (format!("vless://{UUID}@example.com:443?security=reality&sni=a.example"), "public key"),
            (format!("vless://{UUID}@example.com:443?security=reality&sni=a.example&pbk=short"), "not valid"),
            (format!("vless://{UUID}@example.com:443?security=reality&sni=a.example&pbk={PBK}&sid=xyz"), "short id"),
            (format!("vless://{UUID}@1.2.3.4:443?security=reality&pbk={PBK}"), "server name"),
            ("vmess://!!!notbase64".into(), "not base64"),
            (format!("vmess://{}", b64("not json")), "valid JSON"),
            (vmess_link(json!({"add":"a.example","port":"x","id":UUID})), "port"),
            (vmess_link(json!({"add":"a.example","port":1,"id":""})), "user id"),
            (vmess_link(json!({"add":"a.example","port":1,"id":UUID,"net":"h2"})), "HTTP/2"),
            ("trojan://@example.com:443".into(), "password"),
            ("trojan://pw@example.com:443?security=none".into(), "unprotected"),
            (format!("ss://{}@example.com:1", b64("aes-256-cfb:pw")), "not supported"),
            (format!("ss://{}@example.com:1?plugin=obfs-local", b64("aes-256-gcm:pw")), "plugins"),
            ("ss://%%%%@example.com:1".into(), "base64"),
            ("ss://zzzz".into(), "base64"),
            ("ssr://abc".into(), "ShadowsocksR"),
            ("hysteria2://x@y:1".into(), "Hysteria"),
            ("https://example.com/sub".into(), "subscription"),
        ];
        for (link, want) in cases {
            let e = parse_link(&link).expect_err(&link);
            assert!(e.contains(want), "{link} -> {e}");
            assert!(!e.contains(UUID) && !e.contains("example.com"), "{e}");
        }
    }

    #[test]
    fn subscriptions_keep_good_lines_and_report_bad_ones() {
        let list = format!("{}\n\n# comment\nssr://x\n{}\r\n", samples()[9], samples()[0]);
        for input in [list.clone(), b64(&list)] {
            let p = parse(&input).unwrap();
            assert_eq!(p.servers.len(), 2);
            assert_eq!(p.errors.len(), 1);
            assert!(p.errors[0].starts_with("line 4:"), "{}", p.errors[0]);
        }
        assert!(parse("").is_err());
        assert!(parse("<html>blocked</html>").is_err());
        assert!(parse(&"a".repeat(MAX_INPUT + 1)).is_err());
    }

    #[test]
    fn json_is_reduced_to_safe_flat_outbounds() {
        let cfg = json!({
            "inbounds": [{"listen": "0.0.0.0", "port": 1080, "protocol": "socks"}],
            "outbounds": [
                {"protocol": "vless", "tag": "proxy", "sendThrough": "1.1.1.1", "proxySettings": {"tag": "x"},
                 "settings": {"vnext": [{"address": "example.com", "port": 443, "users": [{"id": UUID, "encryption": "none"}]}]},
                 "streamSettings": {"network": "tcp", "security": "tls", "sockopt": {"dialerProxy": "x"},
                   "tlsSettings": {"allowInsecure": true, "masterKeyLog": "C:/x", "certificates": [{"keyFile": "k"}], "serverName": "s"}}},
                {"protocol": "freedom", "tag": "direct"},
                {"protocol": "wireguard"}
            ]
        });
        let p = parse(&cfg.to_string()).unwrap();
        assert_eq!((p.servers.len(), p.errors.len()), (1, 1));
        let o = p.servers[0].outbound.to_string();
        for bad in ["sockopt", "masterKeyLog", "certificates", "allowInsecure", "sendThrough", "proxySettings", "vnext", "0.0.0.0"] {
            assert!(!o.contains(bad), "{bad} in {o}");
        }
        assert_eq!(p.servers[0].outbound["settings"]["id"], UUID);
        assert_eq!(p.servers[0].network, "raw");
        let ss = json!([{"remarks": "A", "outbounds": [{"protocol": "shadowsocks", "settings": {"servers": [{"address": "a.example", "port": 1, "method": "AES-128-GCM", "password": "p"}]}}]}]);
        assert_eq!(parse(&ss.to_string()).unwrap().servers[0].name, "A");
        assert!(parse("{\"outbounds\":[]}").is_err());
        assert!(parse("{broken").unwrap_err().contains("line 1"));
        assert!(parse("{\"protocol\":\"socks\",\"settings\":{}}").is_err());
    }
}
