//! Pinned `XTLS/Xray-core` release manifest (`xray-catalog.json`).
//! Data, not code: fixed tag (never `latest`), exact byte size, and SHA-256 verified against the official GitHub release.

use std::sync::OnceLock;

use serde::{Deserialize, Serialize};

use super::super::manifest::{is_hex, is_safe_file_name};

pub const XRAY_CATALOG_JSON: &str = include_str!("xray-catalog.json");
const XRAY_URL_PREFIX: &str = "https://github.com/XTLS/Xray-core/releases/download/";

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct XrayAsset {
    pub file: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct XrayManifest {
    pub schema: u32,
    pub name: String,
    pub tag: String,
    pub license: String,
    pub license_url: String,
    pub platform: String,
    pub asset: XrayAsset,
    pub exe: String,
    pub required_files: Vec<String>,
}

fn is_valid_xray_tag(tag: &str) -> bool {
    tag.len() >= 2
        && tag.starts_with('v')
        && tag[1..].bytes().all(|b| b.is_ascii_digit() || b == b'.')
        && tag[1..].bytes().any(|b| b.is_ascii_digit())
}

pub fn validate(m: &XrayManifest) -> Vec<String> {
    let mut errs = Vec::new();
    if m.schema != 1 {
        errs.push(format!("unsupported xray catalog schema {}", m.schema));
    }
    if !is_valid_xray_tag(&m.tag) {
        errs.push(format!("xray tag {:?} must be a fixed release tag like v26.12.31 (never latest)", m.tag));
    }
    if !is_safe_file_name(&m.asset.file) || !m.asset.file.ends_with(".zip") {
        errs.push(format!("xray asset file {:?} must be a safe .zip filename", m.asset.file));
    }
    let expected_url = format!("{XRAY_URL_PREFIX}{}/{}", m.tag, m.asset.file);
    if m.asset.url != expected_url {
        errs.push(format!("xray asset url must be exactly {expected_url}"));
    }
    if !is_hex(&m.asset.sha256, 64) {
        errs.push("xray asset sha256 must be 64 hex characters".into());
    }
    if m.asset.size == 0 {
        errs.push("xray asset size must be positive".into());
    }
    if !m.required_files.iter().any(|f| f == &m.exe) {
        errs.push("requiredFiles must include exe".into());
    }
    for f in &m.required_files {
        if !is_safe_file_name(f) {
            errs.push(format!("unsafe required file name {f:?}"));
        }
    }
    if !m.license_url.starts_with("https://") {
        errs.push("licenseUrl must start with https://".into());
    }
    errs
}

pub fn parse(json: &str) -> Result<XrayManifest, String> {
    let m: XrayManifest = serde_json::from_str(json).map_err(|e| format!("xray-catalog.json is invalid: {e}"))?;
    let errs = validate(&m);
    if errs.is_empty() {
        Ok(m)
    } else {
        Err(format!("xray-catalog.json is invalid: {}", errs.join("; ")))
    }
}

pub fn manifest() -> Result<&'static XrayManifest, String> {
    static M: OnceLock<Result<XrayManifest, String>> = OnceLock::new();
    M.get_or_init(|| parse(XRAY_CATALOG_JSON)).as_ref().map_err(|e| e.clone())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_xray_manifest_is_valid_and_pinned() {
        let m = manifest().expect("xray manifest");
        assert!(m.tag.starts_with('v'));
        assert_ne!(m.tag, "latest");
        assert_eq!(m.asset.file, "Xray-windows-64.zip");
        assert_eq!(m.asset.sha256.len(), 64);
        assert!(m.asset.url.starts_with(XRAY_URL_PREFIX));
    }

    #[test]
    fn rejects_latest_tag_and_bad_hash() {
        let mut m: XrayManifest = serde_json::from_str(XRAY_CATALOG_JSON).unwrap();
        m.tag = "latest".into();
        m.asset.sha256 = "nothex".into();
        let errs = validate(&m).join("\n");
        assert!(errs.contains("never latest"));
        assert!(errs.contains("64 hex"));
    }
}
