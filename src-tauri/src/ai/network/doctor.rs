//! Connection Doctor probes (run entirely in Rust; respects CSP, never logs keys or headers).
//! Tests each provider over Direct and Proxy routes, measuring latency and classifying outcomes
//! (`ok`, `needs-key`, `bad-key`, `forbidden`, `timeout`, `dns`, `network`, `missing-config`).

use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::super::remote::http::{self, Event, Request, Route};
use super::config::ProxyEndpoint;

pub const PROBE_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DoctorLegResult {
    /// ok | needs-key | bad-key | forbidden | timeout | dns | network | rate-limited | missing-config | disabled | not-configured | skipped
    pub outcome: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DoctorProviderResult {
    pub provider_id: String,
    pub provider_name: String,
    pub enabled: bool,
    pub policy: String,
    pub keyless: bool,
    pub secret_state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signup: Option<String>,
    pub direct: DoctorLegResult,
    pub proxy: DoctorLegResult,
    pub outcome: String,
    pub recommended_route: String,
    pub fix_hint: String,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ProbeSignal {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    /// dns | timeout | network | socks5 | proxy-auth | missing-config
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Probes `GET {baseUrl}/models` once over `route` (20 s timeout) and returns a `ProbeSignal` for `classifyProbe`.
pub fn probe_signal(url: &str, key: Option<String>, route: Route, cancel: &AtomicBool) -> ProbeSignal {
    let t0 = Instant::now();
    let mut status: Option<u16> = None;
    let mut err_msg: Option<String> = None;
    let mut done = false;

    let _ = http::run(
        Request {
            url: url.to_string(),
            body: None,
            key,
            route,
            connect_timeout: Some(PROBE_TIMEOUT),
            read_timeout: Some(PROBE_TIMEOUT),
        },
        cancel,
        &mut |ev| match ev {
            Event::Response { status: code, .. } => status = Some(code),
            Event::Error(m) => {
                err_msg = Some(m);
                done = true;
            }
            Event::End => done = true,
            Event::Sse(_) | Event::Body(_) => {}
        },
    );

    let latency_ms = t0.elapsed().as_millis() as u64;
    if let Some(code) = status {
        return ProbeSignal { status: Some(code), error_code: None, latency_ms: Some(latency_ms), detail: None };
    }
    if cancel.load(Ordering::Acquire) && !done {
        return ProbeSignal { status: None, error_code: None, latency_ms: Some(latency_ms), detail: Some("Cancelled".into()) };
    }
    let msg = err_msg.unwrap_or_else(|| "Connection failed.".into());
    let lower = msg.to_ascii_lowercase();
    let code = if lower.contains("[dns]") || lower.contains("dns") {
        "dns"
    } else if lower.contains("[timeout]") || lower.contains("timed out") || lower.contains("timeout") {
        "timeout"
    } else if lower.contains("proxy authentication") {
        "proxy-auth"
    } else {
        "network"
    };
    let clean = msg
        .trim_start_matches("[dns] ")
        .trim_start_matches("[timeout] ")
        .trim_start_matches("[network] ")
        .to_string();
    ProbeSignal { status: None, error_code: Some(code.into()), latency_ms: Some(latency_ms), detail: Some(clean) }
}

/// Sends one `GET /models` probe through `route` with a bounded timeout and measures latency.
pub fn probe_leg(url: &str, key: Option<String>, route: Route, cancel: &AtomicBool, fixed_models_only: bool) -> DoctorLegResult {
    let sig = probe_signal(url, key, route, cancel);
    let latency_ms = sig.latency_ms.unwrap_or(0);

    if let Some(code) = sig.status {
        if (200..300).contains(&code) || code == 429 || ((code == 404 || code == 405) && fixed_models_only) {
            let detail = if code == 429 {
                Some("Reachable (HTTP 429 rate-limited right now).".into())
            } else if (code == 404 || code == 405) && fixed_models_only {
                Some("Endpoint reachable (model list checked on first chat).".into())
            } else {
                None
            };
            return DoctorLegResult {
                outcome: "ok".into(),
                http_status: Some(code),
                latency_ms: Some(latency_ms),
                detail,
            };
        }
        if code == 401 || code == 402 {
            return DoctorLegResult {
                outcome: "bad-key".into(),
                http_status: Some(code),
                latency_ms: Some(latency_ms),
                detail: Some(if code == 402 {
                    "HTTP 402 (active API plan / billing required).".into()
                } else {
                    "HTTP 401 (API key rejected).".into()
                }),
            };
        }
        if code == 403 {
            return DoctorLegResult {
                outcome: "forbidden".into(),
                http_status: Some(403),
                latency_ms: Some(latency_ms),
                detail: Some("HTTP 403 Forbidden (geo-block or IP restriction).".into()),
            };
        }
        return DoctorLegResult {
            outcome: "network".into(),
            http_status: Some(code),
            latency_ms: Some(latency_ms),
            detail: Some(format!("Unexpected HTTP {code}")),
        };
    }

    if sig.detail.as_deref() == Some("Cancelled") {
        return DoctorLegResult { outcome: "skipped".into(), http_status: None, latency_ms: Some(latency_ms), detail: sig.detail };
    }

    let outcome = match sig.error_code.as_deref() {
        Some("dns") => "dns",
        Some("timeout") => "timeout",
        _ => "network",
    };
    DoctorLegResult {
        outcome: outcome.into(),
        http_status: None,
        latency_ms: Some(latency_ms),
        detail: sig.detail.or_else(|| Some("Connection failed.".into())),
    }
}

/// Computes overall outcome, recommended route, and actionable fix hint from Direct & Proxy legs.
pub fn summarize(
    provider_id: &str,
    provider_name: &str,
    enabled: bool,
    policy: &str,
    keyless: bool,
    secret_state: &str,
    signup: Option<String>,
    direct: DoctorLegResult,
    proxy: DoctorLegResult,
    has_proxy: bool,
) -> DoctorProviderResult {
    let d_ok = direct.outcome == "ok";
    let p_ok = proxy.outcome == "ok";

    let (outcome, recommended_route, fix_hint) = if d_ok && policy != "always" {
        (
            "ok",
            "direct",
            if p_ok {
                "Direct connection works. Keep routing on Auto (direct first, automatic proxy fallback)."
            } else {
                "Direct connection works without needing a proxy."
            },
        )
    } else if p_ok {
        let hint = match direct.outcome.as_str() {
            "forbidden" => "Direct access is blocked (HTTP 403), but the proxy works. Use Auto or Always proxy mode.",
            "dns" => "Local DNS failed, but the proxy works with remote DNS (SOCKS5/Xray). Keep proxy enabled.",
            "timeout" | "network" => "Direct connection is filtered or unreachable, but the proxy works. Keep Built-in Xray or manual proxy active.",
            _ => "Reachable via proxy. Set this provider to Always proxy for faster responses.",
        };
        ("ok", "proxy", hint)
    } else if direct.outcome == "bad-key" || proxy.outcome == "bad-key" {
        let code = direct.http_status.or(proxy.http_status);
        let hint = if code == Some(402) {
            "This provider returned HTTP 402 (free tier does not include API access; check billing/plan)."
        } else {
            "The provider rejected the API key (HTTP 401). Revoke the old key, generate a new one, and save it again."
        };
        ("bad-key", "none", hint)
    } else if direct.outcome == "forbidden" && proxy.outcome == "forbidden" {
        ("forbidden", "none", "Both Direct and Proxy received HTTP 403. Your proxy exit region may also be blocked; try a different Xray/v2ray server.")
    } else if direct.outcome == "forbidden" {
        let route = if has_proxy { "proxy" } else { "none" };
        let hint = if has_proxy {
            "Direct access returned HTTP 403 (geo-block). Switch mode to Built-in Xray, SOCKS5, or HTTP proxy, or set policy to Always proxy."
        } else {
            "Direct access returned HTTP 403 (geo-block). Configure Built-in Xray or a manual SOCKS5/HTTP proxy above."
        };
        ("forbidden", route, hint)
    } else if direct.outcome == "dns" && (proxy.outcome == "not-configured" || proxy.outcome == "skipped") {
        ("dns", "none", "DNS lookup failed on this PC. Enable Built-in Xray or SOCKS5 (remote DNS) to bypass local DNS filtering.")
    } else if direct.outcome == "dns" && proxy.outcome == "dns" {
        ("dns", "none", "DNS failed on both routes. Check your internet connection or try a proxy with remote DNS (SOCKS5/Xray).")
    } else if direct.outcome == "timeout" && (proxy.outcome == "not-configured" || proxy.outcome == "skipped") {
        ("timeout", "none", "Direct connection timed out (endpoint may be filtered). Configure Built-in Xray or v2rayN SOCKS5 (127.0.0.1:10808).")
    } else if proxy.outcome == "timeout" {
        let hint = if d_ok {
            "Proxy timed out, while Direct works. Switch to Direct or choose a faster Xray profile."
        } else {
            "Both Direct and Proxy timed out. Check that v2rayN / Built-in Xray is running and select a working profile."
        };
        ("timeout", "none", hint)
    } else {
        let hint = if !has_proxy {
            "Could not connect directly. If your network filters AI APIs, enable Built-in Xray or manual SOCKS5/HTTP proxy."
        } else if let Some(detail) = &proxy.detail {
            return DoctorProviderResult {
                provider_id: provider_id.to_string(),
                provider_name: provider_name.to_string(),
                enabled,
                policy: policy.to_string(),
                keyless,
                secret_state: secret_state.to_string(),
                signup,
                direct,
                proxy,
                outcome: "network".into(),
                recommended_route: "none".into(),
                fix_hint: format!("Connection failed ({detail}). Verify that your local proxy or Built-in Xray profile is running and reachable."),
            };
        } else {
            "Connection failed on both routes. Check firewall/proxy settings and re-test."
        };
        ("network", "none", hint)
    };

    DoctorProviderResult {
        provider_id: provider_id.to_string(),
        provider_name: provider_name.to_string(),
        enabled,
        policy: policy.to_string(),
        keyless,
        secret_state: secret_state.to_string(),
        signup,
        direct,
        proxy,
        outcome: outcome.into(),
        recommended_route: recommended_route.into(),
        fix_hint: fix_hint.into(),
    }
}
