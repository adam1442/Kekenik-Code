//! AI Network configuration (`data/ai/network.json`) and DPAPI-protected manual proxy credentials (`data/secrets/manual-proxy.bin`).
//! Never writes outside `data/` (`AppPaths`) and never modifies Windows proxy or Registry settings.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};

use super::super::net::rename_retry;
use super::super::remote::secrets::dpapi;

pub const DEFAULT_MANUAL_HOST: &str = "127.0.0.1";
pub const DEFAULT_MANUAL_SOCKS5_PORT: u16 = 10808;
pub const DEFAULT_PROBE_URL: &str = "https://www.gstatic.com/generate_204";
const MAX_CONFIG_BYTES: u64 = 128 * 1024;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum NetworkMode {
    Direct,
    System,
    Manual,
    Xray,
}

impl Default for NetworkMode {
    fn default() -> Self {
        NetworkMode::System
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ManualProxyKind {
    Http,
    Socks5,
}

impl Default for ManualProxyKind {
    fn default() -> Self {
        ManualProxyKind::Socks5
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProviderProxyPolicy {
    Auto,
    Always,
    Never,
}

impl Default for ProviderProxyPolicy {
    fn default() -> Self {
        ProviderProxyPolicy::Auto
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NetworkConfig {
    #[serde(default)]
    pub mode: NetworkMode,
    #[serde(default)]
    pub manual_kind: ManualProxyKind,
    #[serde(default = "default_manual_host")]
    pub manual_host: String,
    #[serde(default = "default_manual_port")]
    pub manual_port: u16,
    #[serde(default)]
    pub xray_active_profile: Option<String>,
    #[serde(default)]
    pub xray_auto_start: bool,
    #[serde(default)]
    pub provider_policies: BTreeMap<String, ProviderProxyPolicy>,
    #[serde(default)]
    pub probe_url: Option<String>,
}

fn default_manual_host() -> String {
    DEFAULT_MANUAL_HOST.into()
}

fn default_manual_port() -> u16 {
    DEFAULT_MANUAL_SOCKS5_PORT
}

impl Default for NetworkConfig {
    fn default() -> Self {
        NetworkConfig {
            mode: NetworkMode::System,
            manual_kind: ManualProxyKind::Socks5,
            manual_host: default_manual_host(),
            manual_port: default_manual_port(),
            xray_active_profile: None,
            xray_auto_start: false,
            provider_policies: BTreeMap::new(),
            probe_url: None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Default, PartialEq, Eq)]
pub struct ManualProxyAuth {
    pub username: String,
    pub password: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ProxyEndpoint {
    Http(String),
    /// Always resolves destination hostnames remotely at the SOCKS5 proxy (`ATYP = 0x03`).
    Socks5 {
        host: String,
        port: u16,
        username: Option<String>,
        password: Option<String>,
    },
}

pub fn validate_host_port(host: &str, port: u16) -> Result<(String, u16), String> {
    let h = host.trim();
    if h.is_empty() {
        return Err("proxy host is required (for example 127.0.0.1)".into());
    }
    if h.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, '/' | '?' | '#' | '@' | '\\')) {
        return Err("proxy host contains invalid characters".into());
    }
    if port == 0 {
        return Err("proxy port must be between 1 and 65535".into());
    }
    Ok((h.to_string(), port))
}

pub fn validate_config(cfg: &NetworkConfig) -> Result<(), String> {
    let (_, _) = validate_host_port(&cfg.manual_host, cfg.manual_port)?;
    if let Some(url) = &cfg.probe_url {
        let u = url.trim();
        if !u.is_empty() && !u.starts_with("https://") && !u.starts_with("http://") {
            return Err("probeUrl must start with http:// or https://".into());
        }
    }
    for id in cfg.provider_policies.keys() {
        if !super::super::remote::config::valid_provider_id(id) {
            return Err(format!("invalid provider id {id:?} in providerPolicies"));
        }
    }
    Ok(())
}

pub fn read_config(file: &Path) -> Result<NetworkConfig, String> {
    match fs::metadata(file) {
        Err(_) => Ok(NetworkConfig::default()),
        Ok(m) if m.len() > MAX_CONFIG_BYTES => Err(format!("{} is too large", file.display())),
        Ok(_) => {
            let text = fs::read_to_string(file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
            let cfg: NetworkConfig =
                serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("{} is not valid JSON: {e}", file.display()))?;
            validate_config(&cfg)?;
            Ok(cfg)
        }
    }
}

pub fn save_config(file: &Path, cfg: &NetworkConfig) -> Result<(), String> {
    validate_config(cfg)?;
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let tmp = file.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    fs::write(&tmp, json).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    rename_retry(&tmp, file)
}

pub fn manual_auth_state(secrets_dir: &Path) -> bool {
    load_manual_auth(secrets_dir).ok().flatten().is_some()
}

pub fn load_manual_auth(secrets_dir: &Path) -> Result<Option<ManualProxyAuth>, String> {
    let path = secrets_dir.join("manual-proxy.bin");
    let blob = match fs::read(&path) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read {}: {e}", path.display())),
    };
    let plain = dpapi::unprotect(&blob).map_err(|_| "saved proxy credentials cannot be decrypted on this Windows account".to_string())?;
    let auth: ManualProxyAuth = serde_json::from_slice(&plain).map_err(|_| "saved proxy credentials are damaged".to_string())?;
    if auth.username.is_empty() {
        return Ok(None);
    }
    Ok(Some(auth))
}

pub fn save_manual_auth(secrets_dir: &Path, username: &str, password: &str) -> Result<(), String> {
    let u = username.trim();
    if u.is_empty() {
        return delete_manual_auth(secrets_dir);
    }
    if u.len() > 255 || password.len() > 255 {
        return Err("proxy username/password must be at most 255 bytes (RFC 1929)".into());
    }
    let plain = serde_json::to_vec(&ManualProxyAuth { username: u.to_string(), password: password.to_string() }).map_err(|e| e.to_string())?;
    let blob = dpapi::protect(&plain)?;
    fs::create_dir_all(secrets_dir).map_err(|e| format!("cannot create {}: {e}", secrets_dir.display()))?;
    let path = secrets_dir.join("manual-proxy.bin");
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, blob).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    rename_retry(&tmp, &path)
}

pub fn delete_manual_auth(secrets_dir: &Path) -> Result<(), String> {
    let path = secrets_dir.join("manual-proxy.bin");
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("cannot delete {}: {e}", path.display())),
    }
}

/// Parses a legacy or manual proxy URL (`http://...`, `socks5://...`, `socks5h://...`, or `host:port`).
pub fn parse_proxy_url(raw: &str) -> Result<ProxyEndpoint, String> {
    let s = raw.trim();
    if s.is_empty() {
        return Err("proxy address is empty".into());
    }
    let lower = s.to_ascii_lowercase();
    if lower.starts_with("socks5://") || lower.starts_with("socks5h://") {
        let rest = &s[s.find("://").unwrap() + 3..];
        let rest = rest.trim_end_matches('/');
        let (username, password, hostport) = match rest.rsplit_once('@') {
            Some((creds, hp)) => match creds.split_once(':') {
                Some((u, p)) => (Some(u.to_string()), Some(p.to_string()), hp),
                None => (Some(creds.to_string()), Some(String::new()), hp),
            },
            None => (None, None, rest),
        };
        let (host, port) = split_host_port(hostport, 1080)?;
        return Ok(ProxyEndpoint::Socks5 { host, port, username, password });
    }
    if lower.starts_with("http://") {
        let rest = s[7..].trim_end_matches('/');
        let (host, port) = split_host_port(rest, 8080)?;
        let host_fmt = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host };
        return Ok(ProxyEndpoint::Http(format!("http://{host_fmt}:{port}")));
    }
    if s.contains("://") {
        return Err("unsupported proxy scheme; use http:// or socks5://".into());
    }
    let (host, port) = split_host_port(s, 10808)?;
    let host_fmt = if host.contains(':') && !host.starts_with('[') { format!("[{host}]") } else { host };
    Ok(ProxyEndpoint::Http(format!("http://{host_fmt}:{port}")))
}

fn split_host_port(raw: &str, default_port: u16) -> Result<(String, u16), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("proxy host is empty".into());
    }
    if let Some(after_open) = trimmed.strip_prefix('[') {
        let (inside, rest) = after_open.split_once(']').ok_or_else(|| "invalid IPv6 proxy address".to_string())?;
        let port = if rest.is_empty() {
            default_port
        } else if let Some(p) = rest.strip_prefix(':') {
            p.parse::<u16>().ok().filter(|&n| n > 0).ok_or_else(|| format!("invalid proxy port {p:?}"))?
        } else {
            return Err("invalid IPv6 proxy address".into());
        };
        let (h, p) = validate_host_port(inside, port)?;
        return Ok((h, p));
    }
    if let Some((h, p)) = trimmed.rsplit_once(':') {
        let port = p.parse::<u16>().ok().filter(|&n| n > 0).ok_or_else(|| format!("invalid proxy port {p:?}"))?;
        return validate_host_port(h, port);
    }
    validate_host_port(trimmed, default_port)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_use_v2rayn_socks5_10808() {
        let cfg = NetworkConfig::default();
        assert_eq!(cfg.mode, NetworkMode::System);
        assert_eq!(cfg.manual_kind, ManualProxyKind::Socks5);
        assert_eq!(cfg.manual_host, "127.0.0.1");
        assert_eq!(cfg.manual_port, 10808);
        assert!(!cfg.xray_auto_start);
    }

    #[test]
    fn parses_http_and_socks5_urls() {
        assert_eq!(parse_proxy_url("http://127.0.0.1:10809").unwrap(), ProxyEndpoint::Http("http://127.0.0.1:10809".into()));
        assert_eq!(
            parse_proxy_url("socks5://127.0.0.1:10808").unwrap(),
            ProxyEndpoint::Socks5 { host: "127.0.0.1".into(), port: 10808, username: None, password: None }
        );
        assert_eq!(
            parse_proxy_url("socks5h://u:p@[::1]:10808").unwrap(),
            ProxyEndpoint::Socks5 { host: "::1".into(), port: 10808, username: Some("u".into()), password: Some("p".into()) }
        );
        assert!(parse_proxy_url("ftp://127.0.0.1:21").is_err());
        assert!(parse_proxy_url("http://127.0.0.1:0").is_err());
    }

    #[test]
    fn config_roundtrips_and_rejects_bad_values() {
        let p = std::env::temp_dir().join(format!("kk-ai-netcfg-{}.json", std::process::id()));
        let mut cfg = NetworkConfig::default();
        cfg.mode = NetworkMode::Manual;
        cfg.provider_policies.insert("groq".into(), ProviderProxyPolicy::Always);
        save_config(&p, &cfg).unwrap();
        let read = read_config(&p).unwrap();
        assert_eq!(read, cfg);
        let _ = fs::remove_file(&p);

        cfg.manual_port = 0;
        assert!(validate_config(&cfg).is_err());
    }
}
