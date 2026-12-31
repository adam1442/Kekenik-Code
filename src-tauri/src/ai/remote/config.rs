//! Provider catalog (built in, overridable in `data/ai/providers.json`) and the rules that decide where a request may go.
//! The webview names a provider; the address is always resolved here, so a stored key cannot be sent to an address it was not saved for.

use std::path::Path;

use serde_json::{Map, Value};

pub const BUILTIN: &str = include_str!("providers.json");
const MAX_CONFIG: u64 = 256 * 1024;

pub fn builtin() -> Result<Value, String> {
    serde_json::from_str(BUILTIN).map_err(|e| format!("the built-in provider catalog is invalid: {e}"))
}

/// The user's overrides; `{}` when there is no file.
pub fn read_user(file: &Path) -> Result<Value, String> {
    match std::fs::metadata(file) {
        Err(_) => Ok(Value::Object(Map::new())),
        Ok(m) if m.len() > MAX_CONFIG => Err(format!("{} is too large", file.display())),
        Ok(_) => {
            let text = std::fs::read_to_string(file).map_err(|e| format!("cannot read {}: {e}", file.display()))?;
            let v: Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("{} is not valid JSON: {e}", file.display()))?;
            validate_user(&v)?;
            Ok(v)
        }
    }
}

pub fn valid_provider_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
}

pub fn validate_user(v: &Value) -> Result<(), String> {
    let obj = v.as_object().ok_or("the provider configuration must be a JSON object")?;
    if let Some(list) = obj.get("providers") {
        for p in list.as_array().ok_or("\"providers\" must be a list")? {
            let id = p.get("id").and_then(Value::as_str).ok_or("every provider needs an \"id\"")?;
            if !valid_provider_id(id) {
                return Err(format!("invalid provider id {id:?} (a-z, 0-9, '-', '_')"));
            }
            // A key belongs in the encrypted store, never in this plain file.
            if p.get("key").is_some() || p.get("apiKey").is_some() {
                return Err(format!("provider {id:?}: API keys must not be written to the configuration file"));
            }
        }
    }
    Ok(())
}

/// Built-in entries shallow-overridden by the user's entries with the same id; unknown ids are custom providers.
pub fn merge(builtin: &Value, user: &Value) -> Value {
    let mut out = builtin.as_object().cloned().unwrap_or_default();
    for key in ["ranking", "exclude", "proxy"] {
        if let Some(v) = user.get(key) {
            out.insert(key.to_string(), v.clone());
        }
    }
    let mut providers: Vec<Value> = out.get("providers").and_then(Value::as_array).cloned().unwrap_or_default();
    for u in user.get("providers").and_then(Value::as_array).into_iter().flatten() {
        let Some(id) = u.get("id").and_then(Value::as_str) else { continue };
        match providers.iter().position(|p| p.get("id").and_then(Value::as_str) == Some(id)) {
            Some(i) => {
                if let Some(base) = providers[i].as_object_mut() {
                    for (k, v) in u.as_object().into_iter().flatten() {
                        base.insert(k.clone(), v.clone());
                    }
                }
            }
            None => {
                let mut custom = u.as_object().cloned().unwrap_or_default();
                custom.insert("custom".to_string(), Value::Bool(true));
                providers.push(Value::Object(custom));
            }
        }
    }
    out.insert("providers".to_string(), Value::Array(providers));
    Value::Object(out)
}

pub fn provider<'a>(merged: &'a Value, id: &str) -> Result<&'a Value, String> {
    merged.get("providers").and_then(Value::as_array).and_then(|l| l.iter().find(|p| p.get("id").and_then(Value::as_str) == Some(id))).ok_or_else(|| format!("unknown AI provider {id:?}"))
}

#[derive(Debug, PartialEq, Eq)]
pub struct Target {
    /// Without a trailing slash, placeholders filled in.
    pub base_url: String,
    /// `scheme://host[:port]`, lower case. A stored key is bound to this.
    pub origin: String,
}

/// Loopback and private-network hosts may be used over plain http (local model servers).
fn is_local_host(host: &str) -> bool {
    if host.eq_ignore_ascii_case("localhost") || host == "[::1]" {
        return true;
    }
    match host.parse::<std::net::Ipv4Addr>() {
        Ok(ip) => ip.is_loopback() || ip.is_private(),
        Err(_) => false,
    }
}

pub fn check_url(url: &str) -> Result<Target, String> {
    let url = url.trim().trim_end_matches('/');
    let lower = url.to_ascii_lowercase();
    let (scheme, rest) = if let Some(r) = lower.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = lower.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("the provider address must start with https:// (or http:// for a local server)".into());
    };
    if url.chars().any(|c| c.is_whitespace() || c.is_control() || c == '\\' || c == '{' || c == '}' || c == '?' || c == '#') {
        return Err("the provider address contains characters that are not allowed (or an unfilled {placeholder})".into());
    }
    let authority = rest.split('/').next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("the provider address has no host name, or contains a user name".into());
    }
    let host = if authority.starts_with('[') {
        authority.split(']').next().map(|h| format!("{h}]")).unwrap_or_default()
    } else {
        authority.split(':').next().unwrap_or("").to_string()
    };
    if scheme == "http" && !is_local_host(&host) {
        return Err("plain http:// is only allowed for a server on this computer or the local network".into());
    }
    Ok(Target { base_url: url.to_string(), origin: format!("{scheme}://{authority}") })
}

pub fn target(merged: &Value, id: &str) -> Result<Target, String> {
    let p = provider(merged, id)?;
    let mut url = p.get("baseUrl").and_then(Value::as_str).ok_or_else(|| format!("provider {id:?} has no baseUrl"))?.to_string();
    for name in p.get("needs").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
        let value = p.get("params").and_then(|x| x.get(name)).and_then(Value::as_str).unwrap_or("").trim();
        if value.is_empty() || value.len() > 128 || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_') {
            return Err(format!("provider {id:?} needs a valid \"{name}\""));
        }
        url = url.replace(&format!("{{{name}}}"), value);
    }
    check_url(&url)
}

/// One key per service: another provider that reaches the same `https` address and already has a key. A second account of one
/// service (to get around its limits) is not supported.
pub fn key_holder<'a>(merged: &'a Value, id: &str, origin: &str, has_key: impl Fn(&str) -> bool) -> Option<&'a str> {
    if !origin.starts_with("https://") {
        return None; // local servers
    }
    merged
        .get("providers")
        .and_then(Value::as_array)?
        .iter()
        .filter_map(|p| p.get("id").and_then(Value::as_str))
        .find(|other| *other != id && has_key(other) && target(merged, other).is_ok_and(|t| t.origin == origin))
}

/// The user's proxy (`http://host:port`, `socks5://host:port`, or `socks5h://host:port`).
pub fn proxy_url(merged: &Value) -> Result<Option<String>, String> {
    let p = merged.get("proxy").and_then(Value::as_str).unwrap_or("").trim();
    if p.is_empty() {
        return Ok(None);
    }
    let lower = p.to_ascii_lowercase();
    if p.contains("://") && !lower.starts_with("http://") && !lower.starts_with("socks5://") && !lower.starts_with("socks5h://") {
        return Err("only http://, socks5://, and socks5h:// proxies are supported".into());
    }
    Ok(Some(if p.contains("://") { p.to_string() } else { format!("http://{p}") }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn builtin_catalog_is_valid_and_every_address_is_https() {
        let b = builtin().unwrap();
        for p in b["providers"].as_array().unwrap() {
            assert!(valid_provider_id(p["id"].as_str().unwrap()));
            assert!(p["baseUrl"].as_str().unwrap().starts_with("https://"));
        }
    }

    #[test]
    fn overrides_merge_and_custom_entries_are_added() {
        let b = builtin().unwrap();
        let m = merge(&b, &json!({"providers": [{"id": "groq", "enabled": true}, {"id": "my", "baseUrl": "http://127.0.0.1:8080/v1"}]}));
        assert_eq!(provider(&m, "groq").unwrap()["enabled"], true);
        assert_eq!(provider(&m, "groq").unwrap()["name"], "Groq");
        assert_eq!(target(&m, "my").unwrap().origin, "http://127.0.0.1:8080");
    }

    #[test]
    fn addresses_are_checked() {
        assert!(check_url("http://example.com/v1").is_err());
        assert!(check_url("https://user@example.com/v1").is_err());
        assert!(check_url("ftp://x").is_err());
        assert!(check_url("http://192.168.1.4:1234/v1/").is_ok());
        assert_eq!(check_url("HTTPS://Api.Example.com/V1").unwrap().origin, "https://api.example.com");
    }

    #[test]
    fn placeholders_need_a_safe_value() {
        let b = builtin().unwrap();
        assert!(target(&b, "cloudflare").is_err());
        let bad = merge(&b, &json!({"providers": [{"id": "cloudflare", "params": {"account_id": "a/../b"}}]}));
        assert!(target(&bad, "cloudflare").is_err());
        let ok = merge(&b, &json!({"providers": [{"id": "cloudflare", "params": {"account_id": "abc123"}}]}));
        assert!(target(&ok, "cloudflare").unwrap().base_url.ends_with("/accounts/abc123/ai/v1"));
    }

    #[test]
    fn a_second_key_for_the_same_service_is_detected() {
        let m = merge(&builtin().unwrap(), &json!({"providers": [{"id": "groq2", "baseUrl": "https://api.groq.com/openai/v1"}]}));
        assert_eq!(key_holder(&m, "groq2", "https://api.groq.com", |o| o == "groq"), Some("groq"));
        assert_eq!(key_holder(&m, "groq", "https://api.groq.com", |o| o == "groq"), None);
        assert_eq!(key_holder(&m, "groq2", "https://api.groq.com", |_| false), None);
    }

    #[test]
    fn keys_are_refused_in_the_plain_file() {
        assert!(validate_user(&json!({"providers": [{"id": "groq", "apiKey": "x"}]})).is_err());
    }
}
