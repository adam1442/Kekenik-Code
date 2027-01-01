//! The pinned catalog (`catalog.json`): the llama.cpp engine release and the known GGUF models.
//!
//! The catalog is DATA. Everything that is downloaded is described here with an exact URL (fixed tag /
//! fixed revision, never `latest` / `main`), a byte size and a SHA-256. `validate` refuses a catalog whose
//! entries do not follow those rules, so a careless edit fails the unit tests (and CI) instead of shipping.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

pub const CATALOG_JSON: &str = include_str!("catalog.json");

const ENGINE_URL_PREFIX: &str = "https://github.com/ggml-org/llama.cpp/releases/download/";
const HF_URL_PREFIX: &str = "https://huggingface.co/";

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Catalog {
    pub schema: u32,
    pub engine: Engine,
    pub models: Vec<ModelEntry>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Engine {
    pub name: String,
    pub tag: String,
    pub license: String,
    pub license_url: String,
    pub platform: String,
    pub asset: Asset,
    pub server_exe: String,
    pub required_files: Vec<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Asset {
    pub file: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Deserialize, Serialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FimMode {
    /// llama-server `/infill` (the server knows the FIM tokens of the GGUF).
    Infill,
    /// llama-server `/completion` with the prompt built from `FimTemplate`.
    Completion,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct FimTemplate {
    pub prefix: String,
    pub suffix: String,
    pub middle: String,
    #[serde(default)]
    pub stop: Vec<String>,
    /// Repository / file separator tokens of the family, used to lay out related code the way `/infill` does.
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub file: Option<String>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Fim {
    pub mode: FimMode,
    pub verified: String,
    pub template: FimTemplate,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelEntry {
    pub id: String,
    pub label: String,
    pub family: String,
    pub quant: String,
    pub repo: String,
    pub revision: String,
    pub file: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub license: String,
    pub license_url: String,
    pub enabled: bool,
    #[serde(default)]
    pub disabled_reason: Option<String>,
    #[serde(default)]
    pub recommended: bool,
    pub default_context: u32,
    pub fim: Fim,
    #[serde(default)]
    pub note: Option<String>,
}

pub fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A plain file name: no separators, no drive / stream colon, no `..`, not hidden, bounded length.
pub fn is_safe_file_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 128
        && !name.starts_with('.')
        && !name.contains("..")
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'+'))
}

fn is_valid_tag(tag: &str) -> bool {
    tag.len() >= 2 && tag.starts_with('b') && tag[1..].bytes().all(|b| b.is_ascii_digit())
}

fn is_valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
}

/// Structural and security checks. Returns every problem found (empty = valid).
pub fn validate(c: &Catalog) -> Vec<String> {
    let mut errs = Vec::new();
    if c.schema != 1 {
        errs.push(format!("unsupported catalog schema {}", c.schema));
    }
    let e = &c.engine;
    if !is_valid_tag(&e.tag) {
        errs.push(format!("engine tag {:?} must be a fixed release tag like b1234 (never latest)", e.tag));
    }
    if !is_safe_file_name(&e.asset.file) || !e.asset.file.contains(&e.tag) || !e.asset.file.ends_with(".zip") {
        errs.push(format!("engine asset file {:?} must be a .zip whose name contains the tag", e.asset.file));
    }
    let want = format!("{ENGINE_URL_PREFIX}{}/{}", e.tag, e.asset.file);
    if e.asset.url != want {
        errs.push(format!("engine url must be exactly {want}"));
    }
    if !is_hex(&e.asset.sha256, 64) {
        errs.push("engine sha256 must be 64 hex characters".into());
    }
    if e.asset.size == 0 {
        errs.push("engine size must be known".into());
    }
    if !e.required_files.iter().any(|f| f == &e.server_exe) {
        errs.push("requiredFiles must contain serverExe".into());
    }
    for f in &e.required_files {
        if !is_safe_file_name(f) {
            errs.push(format!("unsafe required file name {f:?}"));
        }
    }
    let mut seen = std::collections::HashSet::new();
    for m in &c.models {
        if !is_valid_id(&m.id) {
            errs.push(format!("invalid model id {:?}", m.id));
        }
        if !seen.insert(m.id.clone()) {
            errs.push(format!("duplicate model id {:?}", m.id));
        }
        if !is_safe_file_name(&m.file) || !m.file.to_ascii_lowercase().ends_with(".gguf") {
            errs.push(format!("{}: file {:?} must be a plain .gguf file name", m.id, m.file));
        }
        if !is_hex(&m.revision, 40) {
            errs.push(format!("{}: revision must be a 40 hex commit id (never main)", m.id));
        }
        let want = format!("{HF_URL_PREFIX}{}/resolve/{}/{}", m.repo, m.revision, m.file);
        if m.url != want {
            errs.push(format!("{}: url must be exactly {want}", m.id));
        }
        if !is_hex(&m.sha256, 64) {
            errs.push(format!("{}: sha256 must be 64 hex characters", m.id));
        }
        if m.size < 1024 * 1024 {
            errs.push(format!("{}: size must be the exact byte size", m.id));
        }
        if m.license.trim().is_empty() || !m.license_url.starts_with("https://") {
            errs.push(format!("{}: license and licenseUrl are required", m.id));
        }
        if !m.enabled && m.disabled_reason.as_deref().unwrap_or("").trim().is_empty() {
            errs.push(format!("{}: a disabled model needs disabledReason", m.id));
        }
        if m.fim.template.prefix.is_empty() || m.fim.template.suffix.is_empty() || m.fim.template.middle.is_empty() {
            errs.push(format!("{}: fim template tokens are required (fallback for /completion)", m.id));
        }
        if m.fim.verified.trim().is_empty() {
            errs.push(format!("{}: fim.verified must say how FIM support was checked", m.id));
        }
        if !(512..=32768).contains(&m.default_context) {
            errs.push(format!("{}: defaultContext out of range", m.id));
        }
    }
    errs
}

pub fn parse(json: &str) -> Result<Catalog, String> {
    let c: Catalog = serde_json::from_str(json).map_err(|e| format!("catalog.json is invalid: {e}"))?;
    let errs = validate(&c);
    if errs.is_empty() {
        Ok(c)
    } else {
        Err(format!("catalog.json is invalid: {}", errs.join("; ")))
    }
}

/// The embedded catalog (parsed and validated once).
pub fn catalog() -> Result<&'static Catalog, String> {
    static CATALOG: OnceLock<Result<Catalog, String>> = OnceLock::new();
    CATALOG.get_or_init(|| parse(CATALOG_JSON)).as_ref().map_err(|e| e.clone())
}

pub fn model(c: &Catalog, id: &str) -> Option<ModelEntry> {
    c.models.iter().find(|m| m.id == id).cloned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_catalog_is_valid() {
        let c = catalog().expect("catalog");
        assert_eq!(c.engine.tag, "b13806");
        assert!(c.models.len() >= 5);
        assert!(c.models.iter().any(|m| m.id == "qwen2.5-coder-0.5b-q8_0" && m.sha256 == "d0f8cd6c49bab52a0abdbe47948518b1f4d9b1a8a2a6825099cea31cea10ac56"));
    }

    #[test]
    fn rejects_floating_references() {
        let mut c: Catalog = serde_json::from_str(CATALOG_JSON).unwrap();
        c.engine.tag = "latest".into();
        assert!(validate(&c).iter().any(|e| e.contains("never latest")));
        let mut c: Catalog = serde_json::from_str(CATALOG_JSON).unwrap();
        c.models[0].revision = "main".into();
        c.models[0].url = c.models[0].url.replace(&c.models[0].url.split('/').nth(6).unwrap().to_string(), "main");
        assert!(validate(&c).iter().any(|e| e.contains("never main")));
    }

    #[test]
    fn rejects_bad_hash_unsafe_name_and_foreign_host() {
        let mut c: Catalog = serde_json::from_str(CATALOG_JSON).unwrap();
        c.models[1].sha256 = "abc".into();
        c.models[2].file = "../evil.gguf".into();
        c.engine.asset.url = "https://example.com/llama.zip".into();
        let errs = validate(&c).join("\n");
        assert!(errs.contains("sha256 must be 64 hex"));
        assert!(errs.contains("plain .gguf"));
        assert!(errs.contains("engine url must be exactly"));
    }

    #[test]
    fn disabled_entry_needs_a_reason() {
        let mut c: Catalog = serde_json::from_str(CATALOG_JSON).unwrap();
        c.models[0].enabled = false;
        assert!(validate(&c).iter().any(|e| e.contains("disabledReason")));
        c.models[0].disabled_reason = Some("not verified".into());
        assert!(validate(&c).iter().all(|e| !e.contains("disabledReason")));
    }

    #[test]
    fn file_name_rules() {
        assert!(is_safe_file_name("Qwen2.5-Coder-1.5B-Q4_K_M.gguf"));
        assert!(!is_safe_file_name("a/b.gguf"));
        assert!(!is_safe_file_name("a\\b.gguf"));
        assert!(!is_safe_file_name("C:evil.gguf"));
        assert!(!is_safe_file_name(".hidden"));
        assert!(!is_safe_file_name(""));
    }
}
