//! Built-in Xray binary provisioning (`data/tools/xray/`, reusing `ai::net`, `ai::hash`, `ai::zipsafe`, `ai::provision`)
//! and DPAPI-encrypted profile storage (`data/secrets/xray-<id>.bin` + non-secret `data/ai/xray-profiles.json`).

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use super::super::dirs::AiDirs;
use super::super::hash::{verify_sha256, CANCELLED};
use super::super::net::{download, rename_retry};
use super::super::provision::{Progress, MARKER};
use super::super::remote::http::ureq_proxy_from_endpoint;
use super::super::remote::secrets::dpapi;
use super::super::{sys, zipsafe};
use super::xray_manifest::{self, XrayManifest};
use super::xray_parse::{XrayProfile, XrayProfileSummary};

const MAX_ZIP_IMPORT_BYTES: u64 = 120 * 1024 * 1024;
const MAX_PROFILES: usize = 200;

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct XrayBinaryStatus {
    pub installed: bool,
    pub tag: String,
    pub dir: Option<String>,
    pub missing: Vec<String>,
    pub size_bytes: u64,
    pub manual: bool,
}

fn manual_dir(d: &AiDirs) -> PathBuf {
    d.xray_root().join("manual")
}

fn pinned_dir(d: &AiDirs, tag: &str) -> PathBuf {
    d.xray_root().join(tag)
}

fn exe_name_for_os(m: &XrayManifest) -> &'static str {
    if cfg!(windows) {
        &m.exe
    } else if m.exe.ends_with(".exe") {
        "xray"
    } else {
        &m.exe
    }
}

fn find_exe_in_dir(dir: &Path, preferred: &str) -> Option<PathBuf> {
    let direct = dir.join(preferred);
    if direct.is_file() {
        return Some(direct);
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for ent in entries.flatten() {
            let p = ent.path();
            if p.is_dir() {
                let candidate = p.join(preferred);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

pub fn xray_binary_status(d: &AiDirs) -> Result<XrayBinaryStatus, String> {
    let m = xray_manifest::manifest()?;
    let root = d.xray_root();
    // 1. Hand-placed `data/tools/xray/xray.exe`
    let hand = root.join(&m.exe);
    if hand.is_file() {
        return Ok(XrayBinaryStatus {
            installed: true,
            tag: "manual".into(),
            dir: Some(crate::paths::to_frontend(&root)),
            missing: vec![],
            size_bytes: m.asset.size,
            manual: true,
        });
    }
    // 2. Manually imported ZIP `data/tools/xray/manual/xray.exe`
    let mdir = manual_dir(d);
    if let Some(exe) = find_exe_in_dir(&mdir, exe_name_for_os(m)) {
        if mdir.join(MARKER).is_file() {
            let dir = exe.parent().unwrap_or(&mdir).to_path_buf();
            return Ok(XrayBinaryStatus {
                installed: true,
                tag: "manual-zip".into(),
                dir: Some(crate::paths::to_frontend(&dir)),
                missing: vec![],
                size_bytes: m.asset.size,
                manual: true,
            });
        }
    }
    // 3. Pinned GitHub download `data/tools/xray/<tag>/xray.exe`
    let pdir = pinned_dir(d, &m.tag);
    let missing: Vec<String> = if pdir.is_dir() {
        let mut list: Vec<String> = m.required_files.iter().filter(|f| !pdir.join(f).is_file()).cloned().collect();
        if !pdir.join(MARKER).is_file() {
            list.push(MARKER.to_string());
        }
        list
    } else {
        m.required_files.clone()
    };
    Ok(XrayBinaryStatus {
        installed: missing.is_empty(),
        tag: m.tag.clone(),
        dir: missing.is_empty().then(|| crate::paths::to_frontend(&pdir)),
        missing,
        size_bytes: m.asset.size,
        manual: false,
    })
}

pub fn xray_exe(d: &AiDirs) -> Result<PathBuf, String> {
    let m = xray_manifest::manifest()?;
    let root = d.xray_root();
    let hand = root.join(&m.exe);
    if hand.is_file() {
        return Ok(hand);
    }
    let mdir = manual_dir(d);
    if mdir.join(MARKER).is_file() {
        if let Some(exe) = find_exe_in_dir(&mdir, exe_name_for_os(m)) {
            return Ok(exe);
        }
    }
    let pdir = pinned_dir(d, &m.tag);
    if pdir.join(MARKER).is_file() {
        let missing: Vec<String> = m.required_files.iter().filter(|f| !pdir.join(f).is_file()).cloned().collect();
        if missing.is_empty() {
            return Ok(pdir.join(&m.exe));
        }
        return Err(format!("Built-in Xray install is incomplete (missing {}). Reinstall or import a ZIP in Settings > AI > Network.", missing.join(", ")));
    }
    Err("Built-in Xray is not installed yet. Click Install Xray or Import ZIP in Settings > AI > Network.".into())
}

/// Downloads and installs the pinned official `XTLS/Xray-core` Windows x64 release into `data/tools/xray/<tag>/`.
pub fn install_xray(d: &AiDirs, cancel: &AtomicBool, report: &mut dyn FnMut(Progress)) -> Result<(), String> {
    d.gate()?;
    let m = xray_manifest::manifest()?;
    let target = "xray";
    let root = d.xray_root();
    let dir = pinned_dir(d, &m.tag);
    if dir.is_dir() && m.required_files.iter().all(|f| dir.join(f).is_file()) && dir.join(MARKER).is_file() {
        report(Progress::new(target, "ready", "Built-in Xray is already installed"));
        return Ok(());
    }
    fs::create_dir_all(&root).map_err(|e| format!("cannot create {}: {e}", root.display()))?;
    fs::create_dir_all(&d.downloads).map_err(|e| format!("cannot create {}: {e}", d.downloads.display()))?;

    let a = &m.asset;
    let part = d.downloads.join(format!("{}.part", a.file));
    let have = fs::metadata(&part).map(|mt| mt.len()).unwrap_or(0);
    sys::check_disk_space(&root, (a.size.saturating_sub(have.min(a.size))) + a.size * 3)?;

    for ent in fs::read_dir(&root).into_iter().flatten().flatten() {
        if ent.file_name().to_string_lossy().starts_with(".tmp-") {
            let _ = fs::remove_dir_all(ent.path());
        }
    }

    report(Progress::new(target, "downloading", &format!("Downloading XTLS/Xray-core {}...", m.tag)).with_bytes(have, a.size));
    download(&a.url, &part, a.size, cancel, &mut |r, t| {
        report(Progress::new(target, "downloading", "Downloading Xray-core...").with_bytes(r, t.max(a.size)));
    })?;

    report(Progress::new(target, "verifying", "Verifying Xray archive (SHA-256)...").with_bytes(a.size, a.size));
    if let Err(e) = verify_sha256(&part, &a.sha256, cancel, &mut |_, _| {}) {
        if e != CANCELLED {
            let _ = fs::remove_file(&part);
        }
        return Err(e);
    }

    report(Progress::new(target, "extracting", "Unpacking Xray-core..."));
    let tmp = root.join(format!(".tmp-{}", m.tag));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
    let res = (|| -> Result<(), String> {
        let limits = zipsafe::Limits { max_entries: 200, max_total_bytes: 200 * 1024 * 1024 };
        zipsafe::extract_zip(&part, &tmp, &limits, cancel, &mut |i, n| {
            report(Progress::new(target, "extracting", "Unpacking Xray-core...").with_bytes(i as u64, n as u64));
        })?;
        let missing: Vec<String> = m.required_files.iter().filter(|f| !tmp.join(f).is_file()).cloned().collect();
        if !missing.is_empty() {
            return Err(format!("The Xray archive is missing required files: {}", missing.join(", ")));
        }
        fs::write(tmp.join(MARKER), format!("{{\"tag\":\"{}\",\"sha256\":\"{}\"}}", m.tag, a.sha256))
            .map_err(|e| format!("cannot write install marker: {e}"))?;
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("cannot replace {}: {e}", dir.display()))?;
        }
        rename_retry(&tmp, &dir)
    })();
    if res.is_err() {
        let _ = fs::remove_dir_all(&tmp);
    }
    res?;
    let _ = fs::remove_file(&part);
    report(Progress::new(target, "ready", "Built-in Xray is installed"));
    Ok(())
}

/// Imports a user-selected local `.zip` archive containing `xray.exe` into `data/tools/xray/manual/`.
/// Useful when GitHub is unreachable.
pub fn import_xray_zip(d: &AiDirs, src: &Path, cancel: &AtomicBool, report: &mut dyn FnMut(Progress)) -> Result<XrayBinaryStatus, String> {
    d.gate()?;
    let m = xray_manifest::manifest()?;
    let target = "xray";
    let meta = fs::metadata(src).map_err(|e| format!("cannot read {}: {e}", src.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", src.display()));
    }
    if !src.extension().map(|x| x.to_string_lossy().eq_ignore_ascii_case("zip")).unwrap_or(false) {
        return Err("Only .zip archives can be imported for Xray.".into());
    }
    if meta.len() > MAX_ZIP_IMPORT_BYTES {
        return Err("The ZIP archive is unexpectedly large (limit 120 MB).".into());
    }

    let root = d.xray_root();
    fs::create_dir_all(&root).map_err(|e| format!("cannot create {}: {e}", root.display()))?;
    sys::check_disk_space(&root, meta.len() * 4)?;

    let tmp = root.join(".tmp-manual-import");
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;

    report(Progress::new(target, "extracting", "Unpacking Xray ZIP...").with_bytes(0, meta.len()));
    let res = (|| -> Result<(), String> {
        let limits = zipsafe::Limits { max_entries: 200, max_total_bytes: 200 * 1024 * 1024 };
        zipsafe::extract_zip(src, &tmp, &limits, cancel, &mut |i, n| {
            report(Progress::new(target, "extracting", "Unpacking Xray ZIP...").with_bytes(i as u64, n as u64));
        })?;
        let wanted = exe_name_for_os(m);
        let exe_found = find_exe_in_dir(&tmp, wanted)
            .or_else(|| find_exe_in_dir(&tmp, &m.exe))
            .ok_or_else(|| format!("The ZIP archive does not contain {wanted} (or {}).", m.exe))?;
        // If `xray.exe` is inside a single nested subfolder (e.g. `Xray-windows-64/xray.exe`), flatten it to `tmp/`
        let exe_parent = exe_found.parent().unwrap_or(&tmp).to_path_buf();
        let dest_stage = root.join(".tmp-manual-flat");
        let _ = fs::remove_dir_all(&dest_stage);
        if exe_parent != tmp {
            copy_dir_recursive(&exe_parent, &dest_stage, cancel)?;
            let _ = fs::remove_dir_all(&tmp);
            fs::rename(&dest_stage, &tmp).map_err(|e| format!("cannot stage unpacked folder: {e}"))?;
        }
        fs::write(tmp.join(MARKER), "{\"source\":\"manual-zip\"}").map_err(|e| format!("cannot write install marker: {e}"))?;
        let dest = manual_dir(d);
        if dest.exists() {
            fs::remove_dir_all(&dest).map_err(|e| format!("cannot replace {}: {e}", dest.display()))?;
        }
        rename_retry(&tmp, &dest)
    })();
    if res.is_err() {
        let _ = fs::remove_dir_all(&tmp);
        let _ = fs::remove_dir_all(root.join(".tmp-manual-flat"));
    }
    res?;
    report(Progress::new(target, "ready", "Xray imported from ZIP").with_bytes(meta.len(), meta.len()));
    xray_binary_status(d)
}

fn copy_dir_recursive(src: &Path, dst: &Path, cancel: &AtomicBool) -> Result<(), String> {
    fs::create_dir_all(dst).map_err(|e| format!("cannot create {}: {e}", dst.display()))?;
    for ent in fs::read_dir(src).map_err(|e| format!("cannot read {}: {e}", src.display()))? {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let ent = ent.map_err(|e| e.to_string())?;
        let from = ent.path();
        let to = dst.join(ent.file_name());
        let ft = ent.file_type().map_err(|e| e.to_string())?;
        if ft.is_dir() {
            copy_dir_recursive(&from, &to, cancel)?;
        } else if ft.is_file() {
            let mut input = File::open(&from).map_err(|e| format!("cannot open {}: {e}", from.display()))?;
            let mut output = File::create(&to).map_err(|e| format!("cannot create {}: {e}", to.display()))?;
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Err(CANCELLED.into());
                }
                let n = input.read(&mut buf).map_err(|e| e.to_string())?;
                if n == 0 {
                    break;
                }
                output.write_all(&buf[..n]).map_err(|e| e.to_string())?;
            }
            output.sync_all().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

// ------------------------------------------------------------------------------------------ DPAPI profile store

static PROFILE_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn new_profile_id() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
    let seq = PROFILE_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("x-{:x}-{:x}", now & 0xffff_ffff, seq & 0xffff)
}

pub fn valid_profile_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 40 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn profiles_meta_path(d: &AiDirs) -> PathBuf {
    d.data.join("ai").join("xray-profiles.json")
}

fn profile_secret_path(d: &AiDirs, id: &str) -> Result<PathBuf, String> {
    if !valid_profile_id(id) {
        return Err(format!("invalid profile id {id:?}"));
    }
    Ok(d.secrets().join(format!("xray-{id}.bin")))
}

pub fn load_summaries(d: &AiDirs) -> Result<Vec<XrayProfileSummary>, String> {
    let path = profiles_meta_path(d);
    match fs::read_to_string(&path) {
        Ok(text) => serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|e| format!("xray-profiles.json is invalid: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

pub fn save_summaries(d: &AiDirs, list: &[XrayProfileSummary]) -> Result<(), String> {
    let path = profiles_meta_path(d);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
    }
    let tmp = path.with_extension("json.tmp");
    let json = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    fs::write(&tmp, json).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    rename_retry(&tmp, &path)
}

pub fn add_profiles(d: &AiDirs, items: &[(XrayProfile, &'static str)]) -> Result<Vec<XrayProfileSummary>, String> {
    d.gate()?;
    let mut list = load_summaries(d)?;
    let secrets_dir = d.secrets();
    fs::create_dir_all(&secrets_dir).map_err(|e| format!("cannot create {}: {e}", secrets_dir.display()))?;

    let mut added = Vec::new();
    for (profile, source) in items {
        if list.len() >= MAX_PROFILES {
            return Err(format!("Maximum number of Xray profiles ({MAX_PROFILES}) reached."));
        }
        let id = new_profile_id();
        let plain = serde_json::to_vec(profile).map_err(|e| e.to_string())?;
        let blob = dpapi::protect(&plain)?;
        let sec_path = profile_secret_path(d, &id)?;
        let tmp = sec_path.with_extension("tmp");
        fs::write(&tmp, blob).map_err(|e| format!("cannot write encrypted profile: {e}"))?;
        rename_retry(&tmp, &sec_path)?;
        let summary = profile.to_summary(id, source);
        list.push(summary.clone());
        added.push(summary);
    }
    save_summaries(d, &list)?;
    Ok(added)
}

pub fn load_profile_secret(d: &AiDirs, id: &str) -> Result<XrayProfile, String> {
    let path = profile_secret_path(d, id)?;
    let blob = fs::read(&path).map_err(|_| "The encrypted Xray profile is missing. Re-import the link or config.".to_string())?;
    let plain = dpapi::unprotect(&blob)
        .map_err(|_| "The encrypted Xray profile cannot be decrypted on this Windows account; re-import it.".to_string())?;
    serde_json::from_slice(&plain).map_err(|_| "The encrypted Xray profile data is damaged; re-import it.".to_string())
}

pub fn update_summary_latency(d: &AiDirs, id: &str, latency_ms: Option<u64>, error: Option<String>) -> Result<Vec<XrayProfileSummary>, String> {
    let mut list = load_summaries(d)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|t| t.as_millis() as u64).unwrap_or(0);
    if let Some(item) = list.iter_mut().find(|p| p.id == id) {
        item.latency_ms = latency_ms;
        item.last_tested_at = Some(now);
        item.last_error = error;
    }
    save_summaries(d, &list)?;
    Ok(list)
}

pub fn rename_profile(d: &AiDirs, id: &str, name: &str) -> Result<Vec<XrayProfileSummary>, String> {
    let clean = name.trim();
    if clean.is_empty() || clean.len() > 80 || clean.chars().any(char::is_control) {
        return Err("Profile name must be 1 to 80 printable characters.".into());
    }
    let mut list = load_summaries(d)?;
    let item = list.iter_mut().find(|p| p.id == id).ok_or_else(|| format!("unknown Xray profile {id:?}"))?;
    item.name = clean.to_string();
    save_summaries(d, &list)?;
    // Also update encrypted copy's display name when possible (best effort)
    if let Ok(mut secret) = load_profile_secret(d, id) {
        secret.name = clean.to_string();
        if let Ok(plain) = serde_json::to_vec(&secret) {
            if let Ok(blob) = dpapi::protect(&plain) {
                if let Ok(p) = profile_secret_path(d, id) {
                    let tmp = p.with_extension("tmp");
                    if fs::write(&tmp, blob).is_ok() {
                        let _ = rename_retry(&tmp, &p);
                    }
                }
            }
        }
    }
    Ok(list)
}

pub fn delete_profile(d: &AiDirs, id: &str) -> Result<Vec<XrayProfileSummary>, String> {
    let sec_path = profile_secret_path(d, id)?;
    match fs::remove_file(&sec_path) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("cannot delete encrypted profile: {e}")),
    }
    let mut list = load_summaries(d)?;
    list.retain(|p| p.id != id);
    save_summaries(d, &list)?;
    Ok(list)
}

/// Saves the optional subscription URL encrypted with DPAPI (never written to plain config or logs).
pub fn save_subscription_url(d: &AiDirs, url: &str) -> Result<(), String> {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return Ok(());
    }
    d.gate()?;
    let secrets_dir = d.secrets();
    fs::create_dir_all(&secrets_dir).map_err(|e| format!("cannot create {}: {e}", secrets_dir.display()))?;
    let blob = dpapi::protect(trimmed.as_bytes())?;
    let path = secrets_dir.join("xray-sub-url.bin");
    let tmp = path.with_extension("tmp");
    fs::write(&tmp, blob).map_err(|e| format!("cannot write encrypted subscription URL: {e}"))?;
    rename_retry(&tmp, &path)
}

/// Fetches a subscription URL over HTTP(S) from Rust (respecting optional proxy; capped at 2 MB; never logged).
pub fn fetch_subscription(url: &str, proxy: Option<&super::config::ProxyEndpoint>, cancel: &AtomicBool) -> Result<String, String> {
    let u = url.trim();
    if !u.starts_with("https://") && !u.starts_with("http://") {
        return Err("Subscription URL must start with https:// or http://.".into());
    }
    if u.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("Subscription URL contains invalid whitespace or control characters.".into());
    }
    if cancel.load(Ordering::Relaxed) {
        return Err(CANCELLED.into());
    }
    let mut b = ureq::AgentBuilder::new()
        .redirects(3)
        .timeout_connect(Duration::from_secs(15))
        .timeout_read(Duration::from_secs(25))
        .user_agent(concat!("KekenikCode/", env!("CARGO_PKG_VERSION")));
    if let Some(ep) = proxy {
        b = b.proxy(ureq_proxy_from_endpoint(ep)?);
    }
    let agent = b.build();
    let res = agent.get(u).set("Accept", "text/plain, */*").call();
    match res {
        Ok(resp) => {
            let mut buf = Vec::new();
            resp.into_reader()
                .take(2 * 1024 * 1024)
                .read_to_end(&mut buf)
                .map_err(|e| format!("failed reading subscription body: {}", e.kind()))?;
            Ok(String::from_utf8_lossy(&buf).into_owned())
        }
        Err(ureq::Error::Status(code, _)) => Err(format!("Subscription server returned HTTP {code}.")),
        Err(ureq::Error::Transport(t)) => Err(format!("Subscription fetch failed: {}", t.kind())),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    fn tmp_dirs(name: &str) -> (AiDirs, PathBuf) {
        let root = std::env::temp_dir().join(format!("kk-ai-xray-store-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let d = AiDirs {
            data: root.clone(),
            portable: true,
            engine_root: root.join("tools").join("llama"),
            models: root.join("models"),
            downloads: root.join("cache").join("downloads"),
            llama_cache: root.join("cache").join("llama"),
            logs: root.join("logs"),
        };
        d.ensure_dirs().unwrap();
        (d, root)
    }

    #[test]
    fn manual_zip_import_extracts_nested_xray_exe_and_gates_portable() {
        let (d, root) = tmp_dirs("zip");
        let zpath = root.join("xray.zip");
        let f = File::create(&zpath).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let opts = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        let bin_name = if cfg!(windows) { "Xray-windows-64/xray.exe" } else { "Xray-windows-64/xray" };
        w.start_file(bin_name, opts).unwrap();
        w.write_all(b"fake-xray-binary").unwrap();
        w.finish().unwrap();

        let mut d_ro = d.clone();
        d_ro.portable = false;
        assert!(import_xray_zip(&d_ro, &zpath, &AtomicBool::new(false), &mut |_| {}).unwrap_err().contains("not writable"));

        let st = import_xray_zip(&d, &zpath, &AtomicBool::new(false), &mut |_| {}).unwrap();
        assert!(st.installed && st.manual);
        assert!(xray_exe(&d).unwrap().is_file());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn profile_ids_reject_traversal() {
        assert!(valid_profile_id("x-1234-abcd"));
        assert!(!valid_profile_id("../evil"));
        assert!(!valid_profile_id(""));
        assert!(!valid_profile_id("a/b"));
    }
}
