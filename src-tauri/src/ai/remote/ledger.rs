//! Usage ledger in `data/ai/usage/`: one JSON line per request (`requests-YYYY-MM.jsonl`) and the router state (`state.json`).
//! The record type has no field that could hold conversation text, and unknown fields are refused.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;

const MAX_STATE: usize = 1024 * 1024;
const MAX_RECORDS: usize = 5000;

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UsageRecord {
    /// Unix time in milliseconds.
    pub ts: u64,
    pub provider: String,
    pub model: String,
    pub request_id: String,
    /// Hash of the conversation, never its text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation: Option<String>,
    /// ok | failed | cancelled | interrupted
    pub status: String,
    /// Failover reason code (`rate-limited`, `empty`, ...), never free text.
    pub reason: Option<String>,
    pub http_status: Option<u16>,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub input_estimated: bool,
    #[serde(default)]
    pub output_estimated: bool,
    pub ttft_ms: Option<u64>,
    pub duration_ms: Option<u64>,
    #[serde(default)]
    pub rate: BTreeMap<String, String>,
}

pub fn validate(r: &UsageRecord) -> Result<(), String> {
    let token = |s: &str, max: usize| !s.is_empty() && s.len() <= max && !s.chars().any(|c| c.is_whitespace() || c.is_control());
    let ok = token(&r.provider, 40)
        && token(&r.model, 200)
        && token(&r.request_id, 64)
        && token(&r.status, 20)
        && r.conversation.as_deref().is_none_or(|s| token(s, 16))
        && r.reason.as_deref().is_none_or(|s| token(s, 40))
        && r.rate.len() <= 16
        && r.rate.iter().all(|(k, v)| (k == "retry-after" || k.starts_with("x-ratelimit-")) && k.len() <= 64 && v.len() <= 64);
    if ok {
        Ok(())
    } else {
        Err("invalid usage record".into())
    }
}

/// `YYYY-MM` (UTC) of a Unix time in milliseconds (civil-from-days, Howard Hinnant).
pub fn month_of(ts_ms: u64) -> String {
    let z = (ts_ms / 86_400_000) as i64 + 719_468;
    let era = z / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}")
}

pub fn append(dir: &Path, r: &UsageRecord) -> Result<(), String> {
    validate(r)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let path = dir.join(format!("requests-{}.jsonl", month_of(r.ts)));
    let mut line = serde_json::to_vec(r).map_err(|e| e.to_string())?;
    line.push(b'\n');
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(&path).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    f.write_all(&line).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

/// Records at or after `since_ms`, oldest first, at most the newest 5000. Damaged lines are skipped.
pub fn read(dir: &Path, since_ms: u64) -> Vec<UsageRecord> {
    let first = format!("requests-{}.jsonl", month_of(since_ms));
    let mut names: Vec<String> = match std::fs::read_dir(dir) {
        Ok(it) => it.filter_map(|e| e.ok()?.file_name().into_string().ok()).filter(|n| n.starts_with("requests-") && n.ends_with(".jsonl") && *n >= first).collect(),
        Err(_) => return Vec::new(),
    };
    names.sort();
    let mut out: Vec<UsageRecord> = names
        .iter()
        .filter_map(|n| std::fs::read_to_string(dir.join(n)).ok())
        .flat_map(|t| t.lines().filter_map(|l| serde_json::from_str::<UsageRecord>(l).ok()).collect::<Vec<_>>())
        .filter(|r| r.ts >= since_ms)
        .collect();
    if out.len() > MAX_RECORDS {
        out.drain(..out.len() - MAX_RECORDS);
    }
    out
}

pub fn load_state(dir: &Path) -> Value {
    std::fs::read_to_string(dir.join("state.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null)
}

pub fn save_json(path: &Path, v: &Value) -> Result<(), String> {
    let text = serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?;
    if text.len() > MAX_STATE {
        return Err("file too large".into());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, text).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    super::super::net::rename_retry(&tmp, path)
}

pub fn clear(dir: &Path) -> Result<(), String> {
    let Ok(it) = std::fs::read_dir(dir) else { return Ok(()) };
    for e in it.filter_map(Result::ok) {
        let n = e.file_name().to_string_lossy().into_owned();
        if n.starts_with("requests-") && n.ends_with(".jsonl") {
            std::fs::remove_file(e.path()).map_err(|e| format!("cannot delete {n}: {e}"))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rec(ts: u64) -> UsageRecord {
        UsageRecord { ts, provider: "groq".into(), model: "m".into(), request_id: "r1".into(), conversation: Some("1a2b".into()), status: "ok".into(), reason: None, http_status: Some(200), input_tokens: Some(3), output_tokens: Some(4), input_estimated: false, output_estimated: true, ttft_ms: Some(5), duration_ms: Some(9), rate: BTreeMap::new() }
    }

    #[test]
    fn months() {
        assert_eq!(month_of(0), "1970-01");
        assert_eq!(month_of(1_798_761_599_000), "2026-12");
        assert_eq!(month_of(1_798_761_600_000), "2027-01");
    }

    #[test]
    fn records_survive_reopening_and_text_fields_are_refused() {
        let d = std::env::temp_dir().join(format!("kk-ai-ledger-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        append(&d, &rec(1_798_761_599_000)).unwrap();
        append(&d, &rec(1_798_761_600_000)).unwrap();
        assert_eq!(read(&d, 0).len(), 2);
        assert_eq!(read(&d, 1_798_761_600_000).len(), 1);
        let mut bad = rec(1);
        bad.reason = Some("the user asked about something".into());
        assert!(append(&d, &bad).is_err());
        assert!(serde_json::from_str::<UsageRecord>(r#"{"ts":1,"provider":"a","model":"b","requestId":"c","status":"ok","content":"hi"}"#).is_err());
        clear(&d).unwrap();
        assert!(read(&d, 0).is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }
}
