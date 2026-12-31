//! `data/ai/network.json` (no secrets) and the decision which way one request leaves the computer.
//! The TypeScript router chooses "direct first, then proxy"; this side has the last word, so a provider set to
//! "Always proxy" can never be reached directly and one set to "Never" never touches a proxy.

use std::collections::BTreeMap;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DEFAULT_SOCKS_PORT: u16 = 10808;

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Direct,
    #[default]
    System,
    Manual,
    Xray,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProxyKind {
    Http,
    #[default]
    Socks5,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Policy {
    #[default]
    Auto,
    Proxy,
    Direct,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Manual {
    #[serde(default)]
    pub kind: ProxyKind,
    pub host: String,
    pub port: u16,
}

impl Default for Manual {
    fn default() -> Self {
        Manual { kind: ProxyKind::Socks5, host: "127.0.0.1".into(), port: DEFAULT_SOCKS_PORT }
    }
}

impl Manual {
    /// Proxy URL for the HTTP client. With `socks5` the host *name* of the provider is sent to the proxy (remote DNS).
    pub fn url(&self) -> String {
        let scheme = match self.kind {
            ProxyKind::Http => "http",
            ProxyKind::Socks5 => "socks5",
        };
        format!("{scheme}://{}:{}", self.host, self.port)
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
pub struct NetworkConfig {
    #[serde(default)]
    pub mode: Mode,
    #[serde(default)]
    pub manual: Manual,
    /// provider id -> policy; absent = auto.
    #[serde(default)]
    pub providers: BTreeMap<String, Policy>,
}

impl NetworkConfig {
    pub fn validate(&self) -> Result<(), String> {
        let h = &self.manual.host;
        // IPv4 or a host name. (The HTTP client cannot parse an IPv6 proxy address.)
        if h.is_empty() || h.len() > 253 || !h.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-' || b == b'_') {
            return Err("the proxy host must be a host name or an IPv4 address (without http:// or a port)".into());
        }
        if self.manual.port == 0 {
            return Err("the proxy port must be a number from 1 to 65535".into());
        }
        if self.providers.len() > 64 || self.providers.keys().any(|k| !super::super::remote::config::valid_provider_id(k)) {
            return Err("invalid provider list".into());
        }
        Ok(())
    }

    pub fn policy(&self, provider_id: &str) -> Policy {
        self.providers.get(provider_id).copied().unwrap_or_default()
    }
}

/// The saved file, or the default. A `"proxy"` address in the older `providers.json` becomes the manual HTTP proxy.
pub fn load(file: &Path, legacy_proxy: Option<&str>) -> Result<NetworkConfig, String> {
    match std::fs::read_to_string(file) {
        Ok(text) => {
            let c: NetworkConfig = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("{} is not valid: {e}", file.display()))?;
            c.validate()?;
            Ok(c)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(legacy_proxy.and_then(from_legacy).unwrap_or_default()),
        Err(e) => Err(format!("cannot read {}: {e}", file.display())),
    }
}

fn from_legacy(proxy: &str) -> Option<NetworkConfig> {
    let p = proxy.trim();
    let p = p.strip_prefix("http://").unwrap_or(p).trim_end_matches('/');
    let (host, port) = p.rsplit_once(':')?;
    let c = NetworkConfig { mode: Mode::Manual, manual: Manual { kind: ProxyKind::Http, host: host.into(), port: port.parse().ok()? }, providers: BTreeMap::new() };
    c.validate().ok().map(|()| c)
}

pub fn save(file: &Path, c: &NetworkConfig) -> Result<(), String> {
    c.validate()?;
    let v: Value = serde_json::to_value(c).map_err(|e| e.to_string())?;
    super::super::remote::ledger::save_json(file, &v)
}

/// Where a request goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Via {
    Direct,
    /// Environment or Windows proxy settings.
    System,
    Proxy(String),
    /// The built-in Xray (started on demand).
    Xray,
}

/// The proxy of the current mode; `Err` when the mode has none.
pub fn proxy_of(c: &NetworkConfig, system_proxy: bool) -> Result<Via, String> {
    match c.mode {
        Mode::Direct => Err("the network mode is Direct: no proxy is configured (AI > Network)".into()),
        Mode::System if !system_proxy => Err("no system proxy is configured (AI > Network)".into()),
        Mode::System => Ok(Via::System),
        Mode::Manual => Ok(Via::Proxy(c.manual.url())),
        Mode::Xray => Ok(Via::Xray),
    }
}

/// `requested` = `"proxy"` when the router retries through the proxy; anything else means "first attempt".
pub fn resolve(c: &NetworkConfig, provider_id: &str, requested: Option<&str>, system_proxy: bool) -> Result<Via, String> {
    match c.policy(provider_id) {
        _ if c.mode == Mode::Direct => Ok(Via::Direct),
        Policy::Direct => Ok(Via::Direct),
        // Never falls back to a direct connection.
        Policy::Proxy => proxy_of(c, system_proxy),
        Policy::Auto if requested == Some("proxy") => proxy_of(c, system_proxy),
        Policy::Auto => Ok(Via::Direct),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg(mode: Mode) -> NetworkConfig {
        NetworkConfig { mode, ..NetworkConfig::default() }
    }

    #[test]
    fn defaults_suggest_v2rayn() {
        let c = NetworkConfig::default();
        assert_eq!((c.mode, c.manual.url().as_str()), (Mode::System, "socks5://127.0.0.1:10808"));
        assert_eq!(serde_json::from_str::<NetworkConfig>("{}").unwrap(), c);
    }

    #[test]
    fn routing_follows_mode_and_policy() {
        let mut c = cfg(Mode::Manual);
        let socks = Via::Proxy("socks5://127.0.0.1:10808".into());
        assert_eq!(resolve(&c, "groq", None, false), Ok(Via::Direct));
        assert_eq!(resolve(&c, "groq", Some("proxy"), false), Ok(socks.clone()));
        c.providers.insert("groq".into(), Policy::Proxy);
        assert_eq!(resolve(&c, "groq", Some("direct"), false), Ok(socks));
        c.providers.insert("groq".into(), Policy::Direct);
        assert_eq!(resolve(&c, "groq", Some("proxy"), false), Ok(Via::Direct));
        c.mode = Mode::Direct;
        c.providers.insert("groq".into(), Policy::Proxy);
        assert_eq!(resolve(&c, "groq", Some("proxy"), true), Ok(Via::Direct));
        assert_eq!(resolve(&cfg(Mode::Xray), "x", Some("proxy"), false), Ok(Via::Xray));
        assert_eq!(resolve(&cfg(Mode::System), "x", Some("proxy"), true), Ok(Via::System));
        // "Always proxy" without any proxy fails instead of leaking a direct request.
        let mut s = cfg(Mode::System);
        s.providers.insert("x".into(), Policy::Proxy);
        assert!(resolve(&s, "x", None, false).is_err());
    }

    #[test]
    fn invalid_settings_are_refused_and_legacy_proxy_is_kept() {
        for host in ["", "http://x", "a b", "::1", "x:1"] {
            let mut c = NetworkConfig::default();
            c.manual.host = host.into();
            assert!(c.validate().is_err(), "{host}");
        }
        let none = Path::new("/nonexistent/network.json");
        let c = load(none, Some("http://127.0.0.1:10809")).unwrap();
        assert_eq!((c.mode, c.manual.url().as_str()), (Mode::Manual, "http://127.0.0.1:10809"));
        assert_eq!(load(none, Some("garbage")).unwrap(), NetworkConfig::default());
    }
}
