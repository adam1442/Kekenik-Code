//! Engine and model provisioning (pattern: `lsp_install.rs`): `.part` files with resume, size + SHA-256
//! verification, GGUF header check, atomic rename, disk-space check, cancellation at every step.
//!
//! A download is "valid" only when the final file exists *and* (for models) a sidecar in `models/.verified/`
//! records the size and SHA-256 that were checked; for the engine, when `.kekenik-installed` exists and every
//! required file is present. Valid installs are never downloaded again.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::dirs::AiDirs;
use super::hash::{verify_sha256, CANCELLED};
use super::manifest::{Catalog, ModelEntry};
use super::net::{download, rename_retry};
use super::sys::check_disk_space;
use super::{gguf, zipsafe};

pub const MARKER: &str = ".kekenik-installed";

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// `engine`, `model:<id>` or `import`
    pub target: String,
    /// downloading | verifying | extracting | ready | failed | cancelled
    pub state: String,
    pub received_bytes: u64,
    pub total_bytes: u64,
    pub message: String,
    pub error: Option<String>,
}

impl Progress {
    pub fn new(target: &str, state: &str, message: &str) -> Self {
        Progress { target: target.into(), state: state.into(), received_bytes: 0, total_bytes: 0, message: message.into(), error: None }
    }
    pub fn with_bytes(mut self, received: u64, total: u64) -> Self {
        self.received_bytes = received;
        self.total_bytes = total;
        self
    }
}

// ------------------------------------------------------------------------------------------
// Engine
// ------------------------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct EngineStatus {
    pub installed: bool,
    pub tag: String,
    pub dir: Option<String>,
    pub missing: Vec<String>,
    pub size_bytes: u64,
    /// A `llama-server.exe` that the user placed directly in `data/tools/llama/` is used instead of the pinned engine.
    pub manual: bool,
}

/// A hand-placed engine: `data/tools/llama/llama-server.exe` (the pinned engine lives in a `<tag>/` sub-folder, so there is no clash).
pub fn manual_exe(d: &AiDirs, c: &Catalog) -> Option<PathBuf> {
    let p = d.engine_root.join(&c.engine.server_exe);
    p.is_file().then_some(p)
}

pub fn engine_dir(d: &AiDirs, tag: &str) -> PathBuf {
    d.engine_root.join(tag)
}

pub fn engine_missing_files(dir: &Path, c: &Catalog) -> Vec<String> {
    let mut missing: Vec<String> = c.engine.required_files.iter().filter(|f| !dir.join(f).is_file()).cloned().collect();
    if !dir.join(MARKER).is_file() {
        missing.push(MARKER.to_string());
    }
    missing
}

pub fn engine_status(d: &AiDirs, c: &Catalog) -> EngineStatus {
    if manual_exe(d, c).is_some() {
        return EngineStatus { installed: true, tag: "manual".into(), dir: Some(crate::paths::to_frontend(&d.engine_root)), missing: vec![], size_bytes: c.engine.asset.size, manual: true };
    }
    let dir = engine_dir(d, &c.engine.tag);
    let missing = if dir.is_dir() { engine_missing_files(&dir, c) } else { c.engine.required_files.clone() };
    EngineStatus {
        installed: missing.is_empty(),
        tag: c.engine.tag.clone(),
        dir: missing.is_empty().then(|| crate::paths::to_frontend(&dir)),
        missing,
        size_bytes: c.engine.asset.size,
        manual: false,
    }
}

pub fn engine_exe(d: &AiDirs, c: &Catalog) -> Result<PathBuf, String> {
    if let Some(p) = manual_exe(d, c) {
        return Ok(p);
    }
    let dir = engine_dir(d, &c.engine.tag);
    let missing = if dir.is_dir() { engine_missing_files(&dir, c) } else { vec!["(not installed)".into()] };
    if !missing.is_empty() {
        return Err(format!("The model engine is not installed (or incomplete: {}). Install it from Settings > Smart Completion.", missing.join(", ")));
    }
    Ok(dir.join(&c.engine.server_exe))
}

pub fn install_engine(d: &AiDirs, c: &Catalog, cancel: &AtomicBool, report: &mut dyn FnMut(Progress)) -> Result<(), String> {
    d.gate()?;
    let target = "engine";
    let dir = engine_dir(d, &c.engine.tag);
    if dir.is_dir() && engine_missing_files(&dir, c).is_empty() {
        report(Progress::new(target, "ready", "The model engine is already installed"));
        return Ok(());
    }
    d.ensure_dirs()?;
    let a = &c.engine.asset;
    let part = d.downloads.join(format!("{}.part", a.file));
    let have = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    // zip + unpacked copy (~2.7x the archive) + reserve
    check_disk_space(&d.engine_root, (a.size - have.min(a.size)) + a.size * 3)?;
    // Leftovers of an interrupted install.
    for e in fs::read_dir(&d.engine_root).into_iter().flatten().flatten() {
        if e.file_name().to_string_lossy().starts_with(".tmp-") {
            let _ = fs::remove_dir_all(e.path());
        }
    }
    report(Progress::new(target, "downloading", &format!("Downloading llama.cpp {}...", c.engine.tag)).with_bytes(have, a.size));
    download(&a.url, &part, a.size, cancel, &mut |r, t| report(Progress::new(target, "downloading", "Downloading the model engine...").with_bytes(r, t.max(a.size))))?;
    report(Progress::new(target, "verifying", "Verifying the download (SHA-256)...").with_bytes(a.size, a.size));
    if let Err(e) = verify_sha256(&part, &a.sha256, cancel, &mut |_, _| {}) {
        if e != CANCELLED {
            let _ = fs::remove_file(&part); // corrupt: never resume from a bad file
        }
        return Err(e);
    }
    report(Progress::new(target, "extracting", "Unpacking the engine..."));
    let tmp = d.engine_root.join(format!(".tmp-{}", c.engine.tag));
    let _ = fs::remove_dir_all(&tmp);
    fs::create_dir_all(&tmp).map_err(|e| format!("cannot create {}: {e}", tmp.display()))?;
    let result = (|| -> Result<(), String> {
        zipsafe::extract_zip(&part, &tmp, &zipsafe::Limits::default(), cancel, &mut |i, n| report(Progress::new(target, "extracting", "Unpacking the engine...").with_bytes(i as u64, n as u64)))?;
        let missing: Vec<String> = c.engine.required_files.iter().filter(|f| !tmp.join(f).is_file()).cloned().collect();
        if !missing.is_empty() {
            return Err(format!("The engine archive is missing required files: {}", missing.join(", ")));
        }
        fs::write(tmp.join(MARKER), format!("{{\"tag\":\"{}\",\"sha256\":\"{}\"}}", c.engine.tag, a.sha256)).map_err(|e| format!("cannot write the install marker: {e}"))?;
        if dir.exists() {
            fs::remove_dir_all(&dir).map_err(|e| format!("cannot replace the incomplete engine folder {}: {e}", dir.display()))?;
        }
        rename_retry(&tmp, &dir)
    })();
    if result.is_err() {
        let _ = fs::remove_dir_all(&tmp);
    }
    result?;
    let _ = fs::remove_file(&part);
    report(Progress::new(target, "ready", "The model engine is installed"));
    Ok(())
}

// ------------------------------------------------------------------------------------------
// Models
// ------------------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Sidecar {
    pub size: u64,
    pub sha256: String,
}

fn sidecar_path(d: &AiDirs, file: &str) -> PathBuf {
    d.verified().join(format!("{}.json", file.replace(['/', '\\'], "__")))
}

fn read_sidecar(d: &AiDirs, file: &str) -> Option<Sidecar> {
    serde_json::from_str(&fs::read_to_string(sidecar_path(d, file)).ok()?).ok()
}

fn write_sidecar(d: &AiDirs, file: &str, s: &Sidecar) -> Result<(), String> {
    fs::create_dir_all(d.verified()).map_err(|e| format!("cannot create {}: {e}", d.verified().display()))?;
    let path = sidecar_path(d, file);
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, serde_json::to_string(s).map_err(|e| e.to_string())?).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    rename_retry(&tmp, &path)
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ModelStatus {
    pub id: String,
    /// not-downloaded | partial | ready | unverified (file present, never checked against the catalog SHA)
    pub state: String,
    pub bytes: u64,
    pub path: Option<String>,
}

pub fn model_path(d: &AiDirs, e: &ModelEntry) -> PathBuf {
    d.models.join(&e.file)
}

pub fn model_status(d: &AiDirs, e: &ModelEntry) -> ModelStatus {
    let path = model_path(d, e);
    let mk = |state: &str, bytes: u64, with_path: bool| ModelStatus { id: e.id.clone(), state: state.into(), bytes, path: with_path.then(|| crate::paths::to_frontend(&path)) };
    if let Ok(m) = fs::metadata(&path) {
        if m.is_file() && m.len() == e.size {
            return match read_sidecar(d, &e.file) {
                Some(s) if s.size == e.size && s.sha256.eq_ignore_ascii_case(&e.sha256) => mk("ready", m.len(), true),
                _ => mk("unverified", m.len(), true),
            };
        }
    }
    let part = d.models.join(format!("{}.part", e.file));
    match fs::metadata(&part) {
        Ok(m) if m.len() > 0 => mk("partial", m.len(), false),
        _ => mk("not-downloaded", 0, false),
    }
}

pub fn download_model(d: &AiDirs, e: &ModelEntry, cancel: &AtomicBool, report: &mut dyn FnMut(Progress)) -> Result<PathBuf, String> {
    d.gate()?;
    let target = format!("model:{}", e.id);
    if !e.enabled {
        return Err(format!("This model is disabled: {}", e.disabled_reason.clone().unwrap_or_default()));
    }
    d.ensure_dirs()?;
    let final_path = model_path(d, e);
    if model_status(d, e).state == "ready" {
        report(Progress::new(&target, "ready", "The model is already downloaded").with_bytes(e.size, e.size));
        return Ok(final_path);
    }
    let part = d.models.join(format!("{}.part", e.file));
    let have = fs::metadata(&part).map(|m| m.len()).unwrap_or(0);
    check_disk_space(&d.models, e.size - have.min(e.size))?;
    report(Progress::new(&target, "downloading", &format!("Downloading {}...", e.label)).with_bytes(have, e.size));
    download(&e.url, &part, e.size, cancel, &mut |r, t| report(Progress::new(&target, "downloading", &format!("Downloading {}...", e.label)).with_bytes(r, t.max(e.size))))?;
    report(Progress::new(&target, "verifying", "Verifying the download (SHA-256)...").with_bytes(e.size, e.size));
    let mut last = Instant::now();
    let verified = verify_sha256(&part, &e.sha256, cancel, &mut |done, total| {
        if last.elapsed() >= Duration::from_millis(300) {
            last = Instant::now();
            report(Progress::new(&target, "verifying", "Verifying the download (SHA-256)...").with_bytes(done, total));
        }
    });
    if let Err(err) = verified {
        if err != CANCELLED {
            let _ = fs::remove_file(&part);
        }
        return Err(err);
    }
    if let Err(err) = gguf::check_header(&part) {
        let _ = fs::remove_file(&part);
        return Err(err);
    }
    rename_retry(&part, &final_path)?;
    write_sidecar(d, &e.file, &Sidecar { size: e.size, sha256: e.sha256.clone() })?;
    report(Progress::new(&target, "ready", "The model is ready").with_bytes(e.size, e.size));
    Ok(final_path)
}

/// Hashes a catalog-named file that the user copied into `data/models/` by hand and, when it matches, marks it verified.
/// A mismatch is reported but the file is never deleted (it is the user's).
pub fn verify_existing(d: &AiDirs, e: &ModelEntry, cancel: &AtomicBool, report: &mut dyn FnMut(Progress)) -> Result<(), String> {
    d.gate()?;
    let target = format!("verify:{}", e.id);
    let path = model_path(d, e);
    let meta = fs::metadata(&path).map_err(|_| format!("{} is not in the models folder", e.file))?;
    if meta.len() != e.size {
        return Err(format!("{} has {} bytes but the catalog expects {}: it is a different file.", e.file, meta.len(), e.size));
    }
    report(Progress::new(&target, "verifying", "Verifying (SHA-256)...").with_bytes(0, e.size));
    let mut last = Instant::now();
    verify_sha256(&path, &e.sha256, cancel, &mut |done, total| {
        if last.elapsed() >= Duration::from_millis(300) {
            last = Instant::now();
            report(Progress::new(&target, "verifying", "Verifying (SHA-256)...").with_bytes(done, total));
        }
    })?;
    gguf::check_header(&path)?;
    write_sidecar(d, &e.file, &Sidecar { size: e.size, sha256: e.sha256.clone() })?;
    report(Progress::new(&target, "ready", "Verified").with_bytes(e.size, e.size));
    Ok(())
}

/// Deletes a model file (and its `.part` / verification record). Only `*.gguf` inside `data/models/`.
pub fn delete_model(d: &AiDirs, file: &str) -> Result<(), String> {
    if !file.to_ascii_lowercase().ends_with(".gguf") {
        return Err(format!("{file:?} is not a .gguf file"));
    }
    let rel = super::zipsafe::safe_relative(file).map_err(|e| format!("invalid model reference: {e}"))?;
    let target = d.models.join(rel);
    let part = PathBuf::from(format!("{}.part", target.display()));
    let mut removed = false;
    for p in [&target, &part] {
        if p.is_file() {
            fs::remove_file(p).map_err(|e| format!("cannot delete {}: {e} (is the model still in use? Stop it first)", p.display()))?;
            removed = true;
        }
    }
    let _ = fs::remove_file(sidecar_path(d, file));
    if removed { Ok(()) } else { Err(format!("{file} is not in the models folder")) }
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LocalModel {
    /// Reference accepted by `ai_start` / `ai_infill`: `name.gguf` or `imported/name.gguf`.
    pub file: String,
    pub path: String,
    pub size: u64,
    pub catalog_id: Option<String>,
    pub verified: bool,
    pub imported: bool,
}

fn scan(dir: &Path, prefix: &str, imported: bool, d: &AiDirs, c: &Catalog, out: &mut Vec<LocalModel>) {
    for ent in fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = ent.file_name().to_string_lossy().into_owned();
        let Ok(meta) = ent.metadata() else { continue };
        if !meta.is_file() || !name.to_ascii_lowercase().ends_with(".gguf") {
            continue;
        }
        let file = format!("{prefix}{name}");
        let entry = (!imported).then(|| c.models.iter().find(|m| m.file == name && m.size == meta.len())).flatten();
        let side = read_sidecar(d, &file);
        let verified = match (&entry, &side) {
            (Some(e), Some(s)) => s.size == meta.len() && s.sha256.eq_ignore_ascii_case(&e.sha256),
            (None, Some(s)) => s.size == meta.len(),
            _ => false,
        };
        out.push(LocalModel { file, path: crate::paths::to_frontend(&ent.path()), size: meta.len(), catalog_id: entry.map(|e| e.id.clone()), verified, imported });
    }
}

pub fn list_local(d: &AiDirs, c: &Catalog) -> Vec<LocalModel> {
    let mut out = Vec::new();
    scan(&d.models, "", false, d, c, &mut out);
    scan(&d.imported(), "imported/", true, d, c, &mut out);
    out.sort_by(|a, b| a.file.to_ascii_lowercase().cmp(&b.file.to_ascii_lowercase()));
    out
}

pub fn sanitize_import_name(name: &str) -> String {
    let stem: String = name.chars().map(|ch| if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-' | '+') { ch } else { '_' }).collect();
    let mut s = stem.trim_start_matches('.').to_string();
    if s.len() > 100 {
        s.truncate(100);
    }
    if !s.to_ascii_lowercase().ends_with(".gguf") {
        s.push_str(".gguf");
    }
    if s.len() <= 5 {
        s = format!("model{s}");
    }
    // `con.gguf`, `nul.gguf` ... are Windows device names: creating them would open the device instead of a file, and `resolve_model` refuses them.
    if super::zipsafe::safe_relative(&s).is_err() {
        s = format!("model_{s}");
    }
    s
}

/// Copies a user-chosen GGUF into `models/imported/` (the program folder stays self-contained).
pub fn import_model(d: &AiDirs, src: &Path, cancel: &AtomicBool, report: &mut dyn FnMut(Progress)) -> Result<LocalModel, String> {
    d.gate()?;
    let target = "import";
    let meta = fs::metadata(src).map_err(|e| format!("cannot read {}: {e}", src.display()))?;
    if !meta.is_file() {
        return Err(format!("{} is not a file", src.display()));
    }
    if !src.extension().map(|x| x.to_string_lossy().eq_ignore_ascii_case("gguf")).unwrap_or(false) {
        return Err("Only .gguf model files can be imported".into());
    }
    gguf::check_header(src)?;
    d.ensure_dirs()?;
    let dir = d.imported();
    fs::create_dir_all(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let base = sanitize_import_name(&src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let mut name = base.clone();
    let mut n = 1;
    while dir.join(&name).exists() {
        let stem = base.trim_end_matches(".gguf").trim_end_matches(".GGUF");
        name = format!("{stem}-{n}.gguf");
        n += 1;
    }
    check_disk_space(&dir, meta.len())?;
    let dest = dir.join(&name);
    let part = dir.join(format!("{name}.part"));
    report(Progress::new(target, "downloading", &format!("Copying {name}...")).with_bytes(0, meta.len()));
    let copy = (|| -> Result<String, String> {
        let mut input = File::open(src).map_err(|e| format!("cannot open {}: {e}", src.display()))?;
        let mut output = File::create(&part).map_err(|e| format!("cannot create {}: {e}", part.display()))?;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; 1024 * 1024];
        let mut done = 0u64;
        let mut last = Instant::now();
        loop {
            if cancel.load(Ordering::Relaxed) {
                return Err(CANCELLED.into());
            }
            let k = input.read(&mut buf).map_err(|e| format!("cannot read {}: {e}", src.display()))?;
            if k == 0 {
                break;
            }
            hasher.update(&buf[..k]);
            output.write_all(&buf[..k]).map_err(|e| format!("cannot write {}: {e} (disk full?)", part.display()))?;
            done += k as u64;
            if last.elapsed() >= Duration::from_millis(250) {
                last = Instant::now();
                report(Progress::new(target, "downloading", &format!("Copying {name}...")).with_bytes(done, meta.len()));
            }
        }
        output.sync_all().map_err(|e| format!("cannot flush {}: {e}", part.display()))?;
        Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
    })();
    let sha = match copy {
        Ok(s) => s,
        Err(e) => {
            let _ = fs::remove_file(&part);
            return Err(e);
        }
    };
    rename_retry(&part, &dest)?;
    let file = format!("imported/{name}");
    write_sidecar(d, &file, &Sidecar { size: meta.len(), sha256: sha })?;
    report(Progress::new(target, "ready", "The model was imported").with_bytes(meta.len(), meta.len()));
    Ok(LocalModel { file, path: crate::paths::to_frontend(&dest), size: meta.len(), catalog_id: None, verified: true, imported: true })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::manifest;

    fn setup(name: &str) -> (AiDirs, PathBuf) {
        let root = std::env::temp_dir().join(format!("kk-ai-prov-{}-{name}", std::process::id()));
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

    fn fake_gguf(path: &Path, extra: usize) {
        let mut v = b"GGUF".to_vec();
        v.extend_from_slice(&3u32.to_le_bytes());
        v.extend_from_slice(&10u64.to_le_bytes());
        v.extend_from_slice(&5u64.to_le_bytes());
        v.resize(24 + extra, 7);
        fs::write(path, v).unwrap();
    }

    #[test]
    fn model_status_follows_the_files() {
        let (d, root) = setup("status");
        let c = manifest::catalog().unwrap();
        let e = c.models[0].clone();
        assert_eq!(model_status(&d, &e).state, "not-downloaded");
        fs::write(d.models.join(format!("{}.part", e.file)), vec![0u8; 1000]).unwrap();
        let s = model_status(&d, &e);
        assert_eq!((s.state.as_str(), s.bytes), ("partial", 1000));
        // a final file of the right size without a sidecar is only "unverified"
        let f = File::create(model_path(&d, &e)).unwrap();
        f.set_len(e.size).unwrap();
        assert_eq!(model_status(&d, &e).state, "unverified");
        write_sidecar(&d, &e.file, &Sidecar { size: e.size, sha256: e.sha256.clone() }).unwrap();
        assert_eq!(model_status(&d, &e).state, "ready");
        write_sidecar(&d, &e.file, &Sidecar { size: e.size, sha256: "0".repeat(64) }).unwrap();
        assert_eq!(model_status(&d, &e).state, "unverified");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn disabled_models_are_not_downloaded() {
        let (d, root) = setup("disabled");
        let mut e = manifest::catalog().unwrap().models[0].clone();
        e.enabled = false;
        e.disabled_reason = Some("not verified".into());
        let err = download_model(&d, &e, &AtomicBool::new(false), &mut |_| {}).unwrap_err();
        assert!(err.contains("not verified"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn downloads_are_blocked_when_not_portable() {
        let (mut d, root) = setup("gate");
        d.portable = false;
        let c = manifest::catalog().unwrap();
        assert!(install_engine(&d, c, &AtomicBool::new(false), &mut |_| {}).unwrap_err().contains("not writable"));
        assert!(download_model(&d, &c.models[0], &AtomicBool::new(false), &mut |_| {}).unwrap_err().contains("not writable"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn engine_status_needs_marker_and_every_required_file() {
        let (d, root) = setup("engine");
        let c = manifest::catalog().unwrap();
        assert!(!engine_status(&d, c).installed);
        let dir = engine_dir(&d, &c.engine.tag);
        fs::create_dir_all(&dir).unwrap();
        for f in &c.engine.required_files {
            fs::write(dir.join(f), b"x").unwrap();
        }
        let st = engine_status(&d, c);
        assert!(!st.installed);
        assert_eq!(st.missing, vec![MARKER.to_string()]);
        fs::write(dir.join(MARKER), b"{}").unwrap();
        assert!(engine_status(&d, c).installed);
        assert!(engine_exe(&d, c).unwrap().ends_with("llama-server.exe"));
        fs::remove_file(dir.join("llama.dll")).unwrap();
        assert!(engine_exe(&d, c).unwrap_err().contains("llama.dll"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn import_copies_verifies_and_lists() {
        let (d, root) = setup("import");
        let c = manifest::catalog().unwrap();
        let src = root.join("My Model (v2).gguf");
        fake_gguf(&src, 2 * 1024 * 1024);
        let m = import_model(&d, &src, &AtomicBool::new(false), &mut |_| {}).unwrap();
        assert_eq!(m.file, "imported/My_Model__v2_.gguf");
        assert!(m.imported && m.verified);
        let again = import_model(&d, &src, &AtomicBool::new(false), &mut |_| {}).unwrap();
        assert_eq!(again.file, "imported/My_Model__v2_-1.gguf");
        let list = list_local(&d, c);
        assert_eq!(list.len(), 2);
        assert!(list.iter().all(|x| x.catalog_id.is_none() && x.verified));
        assert!(d.resolve_model(&m.file).is_ok());
        // not a GGUF / wrong extension
        let bad = root.join("bad.gguf");
        fs::write(&bad, vec![1u8; 2 * 1024 * 1024]).unwrap();
        assert!(import_model(&d, &bad, &AtomicBool::new(false), &mut |_| {}).unwrap_err().contains("not a GGUF"));
        let txt = root.join("a.txt");
        fs::write(&txt, b"x").unwrap();
        assert!(import_model(&d, &txt, &AtomicBool::new(false), &mut |_| {}).unwrap_err().contains(".gguf"));
        // cancellation leaves no partial file behind
        let before = fs::read_dir(d.imported()).unwrap().count();
        assert_eq!(import_model(&d, &src, &AtomicBool::new(true), &mut |_| {}).unwrap_err(), CANCELLED);
        assert_eq!(fs::read_dir(d.imported()).unwrap().count(), before);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_removes_file_part_and_record_and_refuses_other_names() {
        let (d, root) = setup("delete");
        fs::create_dir_all(&d.models).unwrap();
        fake_gguf(&d.models.join("a.gguf"), 1024);
        fs::write(d.models.join("a.gguf.part"), b"x").unwrap();
        write_sidecar(&d, "a.gguf", &Sidecar { size: 1, sha256: "00".into() }).unwrap();
        delete_model(&d, "a.gguf").unwrap();
        assert!(!d.models.join("a.gguf").exists() && !d.models.join("a.gguf.part").exists() && read_sidecar(&d, "a.gguf").is_none());
        assert!(delete_model(&d, "a.gguf").is_err());
        assert!(delete_model(&d, "../secret.gguf").is_err());
        assert!(delete_model(&d, "notes.txt").is_err());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn a_hand_placed_server_is_preferred_over_the_pinned_engine() {
        let (d, root) = setup("manual");
        let c = manifest::catalog().unwrap();
        assert!(!engine_status(&d, c).manual);
        fs::create_dir_all(&d.engine_root).unwrap();
        fs::write(d.engine_root.join(&c.engine.server_exe), b"x").unwrap();
        let st = engine_status(&d, c);
        assert!(st.installed && st.manual);
        assert_eq!(engine_exe(&d, c).unwrap(), d.engine_root.join(&c.engine.server_exe));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn import_name_sanitizing() {
        assert_eq!(sanitize_import_name("a b.gguf"), "a_b.gguf");
        assert_eq!(sanitize_import_name("..\\evil"), "_evil.gguf");
        assert_eq!(sanitize_import_name(".gguf"), "gguf.gguf");
        assert!(sanitize_import_name(&"x".repeat(300)).len() <= 105);
        assert_eq!(sanitize_import_name("CON.gguf"), "model_CON.gguf");
        assert_eq!(sanitize_import_name("nul"), "model_nul.gguf");
        assert!(super::super::zipsafe::safe_relative(&sanitize_import_name("\u{645}\u{62f}\u{644} \u{641}\u{627}\u{631}\u{633}\u{6cc}.gguf")).is_ok());
    }

    /// Real network: resumable download from GitHub (HTTP Range), SHA-256, extraction, marker. Runs only with `KK_AI_LIVE_NET=1` (CI).
    #[test]
    fn live_engine_install_and_resume() {
        if std::env::var("KK_AI_LIVE_NET").ok().as_deref() != Some("1") {
            return;
        }
        let (d, root) = setup("live-net");
        let c = manifest::catalog().unwrap();
        let a = &c.engine.asset;
        let no = AtomicBool::new(false);
        let part = d.downloads.join(format!("{}.part", a.file));
        download(&a.url, &part, a.size, &no, &mut |_, _| {}).unwrap();
        // cut the file and download again: the second call must resume with a Range request
        let f = fs::OpenOptions::new().write(true).open(&part).unwrap();
        f.set_len(10 * 1024 * 1024).unwrap();
        drop(f);
        let mut first_report = None;
        download(&a.url, &part, a.size, &no, &mut |r, _| {
            first_report.get_or_insert(r);
        })
        .unwrap();
        assert_eq!(first_report, Some(10 * 1024 * 1024), "the download did not resume from the partial file");
        assert_eq!(fs::metadata(&part).unwrap().len(), a.size);
        // install from the complete .part: SHA-256, unpack, required files, marker, atomic rename
        install_engine(&d, c, &no, &mut |_| {}).unwrap();
        assert!(engine_status(&d, c).installed, "{:?}", engine_status(&d, c));
        assert!(!part.exists());
        assert!(!fs::read_dir(&d.engine_root).unwrap().flatten().any(|e| e.file_name().to_string_lossy().starts_with(".tmp-")));
        let mut states = Vec::new();
        install_engine(&d, c, &no, &mut |p| states.push(p.state)).unwrap();
        assert_eq!(states, vec!["ready".to_string()]);
        let _ = fs::remove_dir_all(&root);
    }
}
