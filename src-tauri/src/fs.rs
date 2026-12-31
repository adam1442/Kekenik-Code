//! Native filesystem service (contract: `FileSystemService` in src/platform/types.ts).
//!
//! Errors are strings of the form `CODE: operation path: os error`, where CODE is one of
//! ENOENT | EEXIST | ENOTDIR | EISDIR | ENOTEMPTY | EINVAL | EPERM. The TypeScript client turns
//! them into `FsError`.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{AppHandle, State};

use crate::events;
use crate::paths::{to_frontend, to_native};
use crate::util::{blocking, validate_id};

pub const CHANGES_EVENT: &str = "fs://changes";
/// Emitted when the OS dropped events (buffer overflow) or the watcher failed: the listener must rescan.
pub const OVERFLOW_EVENT: &str = "fs://overflow";
const QUIET_WINDOW: Duration = Duration::from_millis(120);
const MAX_WINDOW: Duration = Duration::from_millis(500);
const MAX_RAW_BATCH: usize = 20_000;
const MAX_EMIT_BATCH: usize = 2_000;
const MAX_WATCHERS: usize = 16;

// ------------------------------------------------------------------------------------------
// Errors
// ------------------------------------------------------------------------------------------

fn code_of(e: &io::Error) -> &'static str {
    use io::ErrorKind::*;
    match e.kind() {
        NotFound => "ENOENT",
        AlreadyExists => "EEXIST",
        PermissionDenied => "EPERM",
        NotADirectory => "ENOTDIR",
        IsADirectory => "EISDIR",
        DirectoryNotEmpty => "ENOTEMPTY",
        InvalidInput | InvalidData => "EINVAL",
        _ => match e.raw_os_error() {
            // Windows: ERROR_DIRECTORY, ERROR_DIR_NOT_EMPTY, ERROR_ACCESS_DENIED, ERROR_SHARING_VIOLATION
            Some(267) => "ENOTDIR",
            Some(145) => "ENOTEMPTY",
            Some(5) | Some(32) | Some(33) => "EPERM",
            _ => "EINVAL",
        },
    }
}

fn io_err(op: &str, path: &str, e: &io::Error) -> String {
    format!("{}: {op} {path}: {e}", code_of(e))
}

fn bad(code: &str, op: &str, path: &str, msg: &str) -> String {
    format!("{code}: {op} {path}: {msg}")
}

// ------------------------------------------------------------------------------------------
// Metadata
// ------------------------------------------------------------------------------------------

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    path: String,
    kind: &'static str,
    size: u64,
    mtime_ms: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    readonly: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirEntryInfo {
    name: String,
    path: String,
    kind: &'static str,
    size: u64,
    mtime_ms: f64,
}

fn mtime_ms(m: &fs::Metadata) -> f64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| (d.as_secs_f64() * 1000.0).floor())
        .unwrap_or(0.0)
}

/// Links are followed so junctions/symlinked folders behave like folders in the Explorer;
/// only dangling links are reported as `symlink`.
fn classify(native: &Path, link_meta: fs::Metadata) -> (&'static str, fs::Metadata) {
    if link_meta.file_type().is_symlink() {
        match fs::metadata(native) {
            Ok(m) => (if m.is_dir() { "dir" } else { "file" }, m),
            Err(_) => ("symlink", link_meta),
        }
    } else if link_meta.is_dir() {
        ("dir", link_meta)
    } else {
        ("file", link_meta)
    }
}

fn norm(path: &str) -> String {
    path.replace('\\', "/")
}

fn join_fe(parent: &str, name: &str) -> String {
    if parent.ends_with('/') {
        format!("{parent}{name}")
    } else {
        format!("{parent}/{name}")
    }
}

// ------------------------------------------------------------------------------------------
// Operations (blocking; wrapped by the async commands below)
// ------------------------------------------------------------------------------------------

fn stat_impl(path: &str) -> Result<Option<FileStat>, String> {
    let native = to_native(path)?;
    match fs::symlink_metadata(&native) {
        Ok(l) => {
            let (kind, m) = classify(&native, l);
            Ok(Some(FileStat {
                path: norm(path),
                kind,
                size: if kind == "dir" { 0 } else { m.len() },
                mtime_ms: mtime_ms(&m),
                readonly: Some(m.permissions().readonly()),
            }))
        }
        Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(io_err("fs_stat", path, &e)),
    }
}

fn read_dir_impl(path: &str) -> Result<Vec<DirEntryInfo>, String> {
    let native = to_native(path)?;
    let parent = norm(path);
    let rd = fs::read_dir(&native).map_err(|e| io_err("fs_read_dir", path, &e))?;
    let mut out = Vec::new();
    for entry in rd {
        let entry = match entry {
            Ok(e) => e,
            Err(e) => {
                log::debug!("fs_read_dir {path}: skipping entry: {e}");
                continue;
            }
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        let p = entry.path();
        let Ok(link_meta) = entry.metadata().or_else(|_| fs::symlink_metadata(&p)) else {
            continue; // vanished between listing and stat
        };
        let (kind, m) = classify(&p, link_meta);
        out.push(DirEntryInfo {
            path: join_fe(&parent, &name),
            name,
            kind,
            size: if kind == "dir" { 0 } else { m.len() },
            mtime_ms: mtime_ms(&m),
        });
    }
    Ok(out)
}

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// A plain `rename` over an existing file leaves the new file with the temp file's attributes and an ACL inherited
/// from the folder, so a hidden/system flag or an explicit ACL of the original would be lost (M-03). The temp file is
/// therefore created with the same hidden/system flags, and on Windows `ReplaceFileW` copies the ACL as well.
#[cfg(windows)]
fn keep_hidden_and_system(opts: &mut fs::OpenOptions, existing: Option<&fs::Metadata>) {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const FILE_ATTRIBUTE_HIDDEN: u32 = 0x2;
    const FILE_ATTRIBUTE_SYSTEM: u32 = 0x4;
    if let Some(m) = existing {
        opts.attributes(m.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM));
    }
}

#[cfg(not(windows))]
fn keep_hidden_and_system(_opts: &mut fs::OpenOptions, _existing: Option<&fs::Metadata>) {}

/// Puts the finished temp file in place of `target`.
#[cfg(windows)]
fn swap_in(tmp: &Path, target: &Path, target_exists: bool) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{ReplaceFileW, REPLACEFILE_IGNORE_MERGE_ERRORS};
    if target_exists {
        let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain(std::iter::once(0)).collect() };
        let (replaced, replacement) = (wide(target), wide(tmp));
        // SAFETY: both buffers are NUL-terminated and outlive the call; the optional arguments are null.
        let ok = unsafe {
            ReplaceFileW(replaced.as_ptr(), replacement.as_ptr(), std::ptr::null(), REPLACEFILE_IGNORE_MERGE_ERRORS, std::ptr::null(), std::ptr::null())
        };
        if ok != 0 {
            return Ok(());
        }
        // Not every volume / sharing mode supports it: fall back to the plain replace below.
    }
    fs::rename(tmp, target)
}

#[cfg(not(windows))]
fn swap_in(tmp: &Path, target: &Path, _target_exists: bool) -> io::Result<()> {
    fs::rename(tmp, target)
}

/// Temp file in the same directory + fsync + rename. Refuses read-only targets.
fn write_atomic(native: &Path, data: &[u8]) -> io::Result<()> {
    let target = match fs::symlink_metadata(native) {
        Ok(m) if m.file_type().is_symlink() => fs::canonicalize(native)?,
        _ => native.to_path_buf(),
    };
    let existing = fs::metadata(&target).ok();
    if let Some(m) = &existing {
        if m.is_dir() {
            return Err(io::Error::new(io::ErrorKind::IsADirectory, "the target is a directory"));
        }
        if m.permissions().readonly() {
            return Err(io::Error::new(io::ErrorKind::PermissionDenied, "the file is read-only"));
        }
    }
    let dir = target.parent().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "path has no parent directory"))?;
    let name = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let tmp = dir.join(format!(".{name}.kk{}-{}.tmp", std::process::id(), TMP_COUNTER.fetch_add(1, Ordering::Relaxed)));

    let result = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        keep_hidden_and_system(&mut opts, existing.as_ref());
        let mut f = opts.open(&tmp)?;
        f.write_all(data)?;
        f.sync_all()?;
        drop(f);
        if let Some(m) = &existing {
            let _ = fs::set_permissions(&tmp, m.permissions());
        }
        // Antivirus / indexers can hold the destination briefly on Windows: retry a few times.
        let mut last = None;
        for attempt in 0..4 {
            match swap_in(&tmp, &target, existing.is_some()) {
                Ok(()) => return Ok(()),
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied && attempt < 3 => {
                    last = Some(e);
                    std::thread::sleep(Duration::from_millis(40));
                }
                Err(e) => return Err(e),
            }
        }
        Err(last.unwrap_or_else(|| io::Error::other("rename failed")))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

fn remove_impl(path: &str, recursive: bool) -> Result<(), String> {
    let native = to_native(path)?;
    let op = "fs_remove";
    let meta = fs::symlink_metadata(&native).map_err(|e| io_err(op, path, &e))?;
    let res = if meta.file_type().is_symlink() {
        if fs::metadata(&native).map(|m| m.is_dir()).unwrap_or(false) {
            fs::remove_dir(&native)
        } else {
            fs::remove_file(&native)
        }
    } else if meta.is_dir() {
        if recursive {
            fs::remove_dir_all(&native)
        } else {
            fs::remove_dir(&native)
        }
    } else {
        match fs::remove_file(&native) {
            Err(e) if e.kind() == io::ErrorKind::PermissionDenied => {
                // Windows refuses to delete read-only files: clear the attribute and retry once.
                let mut perms = meta.permissions();
                #[allow(clippy::permissions_set_readonly_false)]
                perms.set_readonly(false);
                let _ = fs::set_permissions(&native, perms);
                fs::remove_file(&native)
            }
            other => other,
        }
    };
    res.map_err(|e| io_err(op, path, &e))
}

fn is_cross_device(e: &io::Error) -> bool {
    matches!(e.raw_os_error(), Some(17) if cfg!(windows)) || matches!(e.raw_os_error(), Some(18) if !cfg!(windows))
}

fn copy_dir(src: &Path, dst: &Path, depth: u32) -> io::Result<()> {
    if depth > 64 {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "directory nesting too deep (link cycle?)"));
    }
    fs::create_dir_all(dst)?;
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if fs::metadata(&from)?.is_dir() {
            copy_dir(&from, &to, depth + 1)?;
        } else {
            fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

fn rename_impl(from: &str, to: &str) -> Result<(), String> {
    let (f, t) = (to_native(from)?, to_native(to)?);
    match fs::rename(&f, &t) {
        Ok(()) => Ok(()),
        Err(e) if is_cross_device(&e) => {
            let meta = fs::metadata(&f).map_err(|e| io_err("fs_rename", from, &e))?;
            let r = if meta.is_dir() { copy_dir(&f, &t, 0).and_then(|_| fs::remove_dir_all(&f)) } else { fs::copy(&f, &t).map(|_| ()).and_then(|_| fs::remove_file(&f)) };
            r.map_err(|e| io_err("fs_rename", &format!("{from} -> {to}"), &e))
        }
        Err(e) => Err(io_err("fs_rename", &format!("{from} -> {to}"), &e)),
    }
}

fn copy_impl(from: &str, to: &str) -> Result<(), String> {
    let (f, t) = (to_native(from)?, to_native(to)?);
    let meta = fs::metadata(&f).map_err(|e| io_err("fs_copy", from, &e))?;
    let label = format!("{from} -> {to}");
    if meta.is_dir() {
        let a = norm(from).trim_end_matches('/').to_lowercase();
        let b = norm(to).trim_end_matches('/').to_lowercase();
        if b == a || b.starts_with(&format!("{a}/")) {
            return Err(bad("EINVAL", "fs_copy", &label, "cannot copy a folder into itself"));
        }
        copy_dir(&f, &t, 0).map_err(|e| io_err("fs_copy", &label, &e))
    } else {
        fs::copy(&f, &t).map(|_| ()).map_err(|e| io_err("fs_copy", &label, &e))
    }
}

// ------------------------------------------------------------------------------------------
// Commands
// ------------------------------------------------------------------------------------------

#[tauri::command]
pub async fn fs_read_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let data = blocking(move || {
        let native = to_native(&path)?;
        fs::read(&native).map_err(|e| io_err("fs_read_bytes", &path, &e))
    })
    .await?;
    Ok(tauri::ipc::Response::new(data))
}

fn header(req: &tauri::ipc::Request<'_>, name: &str) -> Option<String> {
    req.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_string)
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Raw-body command: JS sends the bytes as the request body and `path` (URI-encoded) / `atomic`
/// (`1`|`0`) as headers, so file contents never go through JSON/base64.
#[tauri::command]
pub async fn fs_write_bytes(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let path = header(&request, "path").map(|p| percent_decode(&p)).ok_or("EINVAL: fs_write_bytes: missing 'path' header")?;
    let atomic = header(&request, "atomic").map(|v| v == "1").unwrap_or(false);
    let tauri::ipc::InvokeBody::Raw(data) = request.body() else {
        return Err(bad("EINVAL", "fs_write_bytes", &path, "expected a binary request body"));
    };
    // The body is borrowed from the request, so write on this worker without an extra copy.
    tokio::task::block_in_place(|| {
        let native = to_native(&path)?;
        if atomic {
            write_atomic(&native, data)
        } else {
            fs::write(&native, data)
        }
        .map_err(|e| io_err("fs_write_bytes", &path, &e))
    })
}

#[tauri::command]
pub async fn fs_stat(path: String) -> Result<Option<FileStat>, String> {
    blocking(move || stat_impl(&path)).await
}

#[tauri::command]
pub async fn fs_read_dir(path: String) -> Result<Vec<DirEntryInfo>, String> {
    blocking(move || read_dir_impl(&path)).await
}

#[tauri::command]
pub async fn fs_mkdir(path: String, recursive: Option<bool>) -> Result<(), String> {
    blocking(move || {
        let native = to_native(&path)?;
        let r = if recursive.unwrap_or(false) { fs::create_dir_all(&native) } else { fs::create_dir(&native) };
        r.map_err(|e| io_err("fs_mkdir", &path, &e))
    })
    .await
}

/// Recycle Bin on Windows. Links are only unlinked (their target is not touched) and a non-recursive call still
/// refuses a non-empty folder, so both go through `remove_impl`.
#[cfg(windows)]
fn trash_impl(path: &str, recursive: bool) -> Result<(), String> {
    let native = to_native(path)?;
    let meta = fs::symlink_metadata(&native).map_err(|e| io_err("fs_remove", path, &e))?;
    if meta.file_type().is_symlink() || (meta.is_dir() && !recursive) {
        return remove_impl(path, recursive);
    }
    crate::trash::move_to_recycle_bin(&native)
}

/// Other systems have no Recycle Bin support here (docs/DECISIONS.md D-09A-6): deletion is permanent.
#[cfg(not(windows))]
fn trash_impl(path: &str, recursive: bool) -> Result<(), String> {
    remove_impl(path, recursive)
}

#[tauri::command]
pub async fn fs_remove(path: String, recursive: Option<bool>, to_trash: Option<bool>) -> Result<(), String> {
    let recursive = recursive.unwrap_or(false);
    let remove = if to_trash.unwrap_or(false) { trash_impl } else { remove_impl };
    blocking(move || remove(&path, recursive)).await
}

#[tauri::command]
pub async fn fs_rename(from: String, to: String) -> Result<(), String> {
    blocking(move || rename_impl(&from, &to)).await
}

#[tauri::command]
pub async fn fs_copy(from: String, to: String) -> Result<(), String> {
    blocking(move || copy_impl(&from, &to)).await
}

// ------------------------------------------------------------------------------------------
// Watching
// ------------------------------------------------------------------------------------------

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct FsChange {
    #[serde(rename = "type")]
    kind: &'static str,
    path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    old_path: Option<String>,
}

#[derive(Serialize, Clone)]
struct OverflowPayload {
    id: String,
}

#[derive(Serialize, Clone)]
struct ChangesPayload {
    id: String,
    changes: Vec<FsChange>,
}

enum Raw {
    Create(PathBuf),
    Modify(PathBuf),
    Remove(PathBuf),
    RenameFrom(PathBuf),
    RenameTo(PathBuf),
    RenameBoth(PathBuf, PathBuf),
}

fn classify_event(ev: notify::Event) -> Vec<Raw> {
    let mut paths = ev.paths;
    match ev.kind {
        EventKind::Create(_) => paths.into_iter().map(Raw::Create).collect(),
        EventKind::Remove(_) => paths.into_iter().map(Raw::Remove).collect(),
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => paths.into_iter().map(Raw::RenameFrom).collect(),
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => paths.into_iter().map(Raw::RenameTo).collect(),
        EventKind::Modify(ModifyKind::Name(RenameMode::Both)) if paths.len() == 2 => {
            let to = paths.pop().unwrap_or_default();
            let from = paths.pop().unwrap_or_default();
            vec![Raw::RenameBoth(from, to)]
        }
        EventKind::Modify(_) | EventKind::Any | EventKind::Other => paths.into_iter().map(Raw::Modify).collect(),
        EventKind::Access(_) => Vec::new(),
    }
}

/// Ignore rules. `rel` patterns are matched against segments relative to the watch root,
/// `abs` patterns against the whole path (so `.git/objects` is skipped wherever it is).
struct IgnoreSet {
    root: PathBuf,
    rel: Vec<Vec<String>>,
    abs: Vec<Vec<String>>,
}

fn segs(s: &str) -> Vec<String> {
    s.split(['/', '\\']).filter(|x| !x.is_empty() && *x != "." ).map(fold).collect()
}

fn fold(s: &str) -> String {
    if cfg!(windows) { s.to_lowercase() } else { s.to_string() }
}

fn contains_seq(hay: &[String], needle: &[String]) -> bool {
    !needle.is_empty() && hay.len() >= needle.len() && hay.windows(needle.len()).any(|w| w == needle)
}

impl IgnoreSet {
    fn new(root: &Path, user: &[String]) -> Self {
        // `.git` itself is not ignored here (its `objects`/`lfs` are, below): the app watches git state.
        let mut rel: Vec<Vec<String>> = crate::ignored_dirs::IGNORED_DIRS
            .iter()
            .filter(|n| !crate::ignored_dirs::VCS_DIRS.contains(*n))
            .map(|s| segs(s))
            .collect();
        let abs = vec![segs(".git/objects"), segs(".git/lfs")];
        if root.file_name().map(|n| n == ".git").unwrap_or(false) {
            rel.push(segs("objects"));
            rel.push(segs("lfs"));
        }
        for u in user {
            // `**/node_modules/**` -> node_modules, `.git/objects/` -> .git/objects
            let cleaned = u.replace('\\', "/");
            let cleaned = cleaned.trim_start_matches("**/").trim_end_matches("/**").trim_end_matches("/*").trim_matches('/');
            if cleaned.is_empty() || cleaned.contains('*') {
                continue;
            }
            rel.push(segs(cleaned));
        }
        IgnoreSet { root: root.to_path_buf(), rel, abs }
    }

    fn ignored(&self, path: &Path) -> bool {
        let full = segs(&path.to_string_lossy());
        if self.abs.iter().any(|p| contains_seq(&full, p)) {
            return true;
        }
        let rel = match path.strip_prefix(&self.root) {
            Ok(r) => segs(&r.to_string_lossy()),
            Err(_) => return false,
        };
        self.rel.iter().any(|p| contains_seq(&rel, p))
    }
}

enum ChangeState {
    Created,
    Modified,
    Deleted,
    Renamed(String),
}

type Order = Vec<Option<(String, ChangeState)>>;
type Transition<'a> = &'a dyn Fn(Option<&ChangeState>) -> Option<Option<ChangeState>>;

/// Applies `f` to the state recorded for `path` (`None` result = keep, `Some(None)` = forget, `Some(Some(s))` = replace).
fn set_state(order: &mut Order, index: &mut HashMap<String, usize>, path: String, f: Transition<'_>) {
    match index.get(&path).copied() {
        Some(i) => {
            let cur = order[i].as_ref().map(|(_, s)| s);
            if let Some(next) = f(cur) {
                order[i] = next.map(|s| (path.clone(), s));
            }
        }
        None => {
            if let Some(Some(s)) = f(None) {
                index.insert(path.clone(), order.len());
                order.push(Some((path, s)));
            }
        }
    }
}

/// Coalesces a raw batch into at most one change per path, preserving first-seen order.
fn coalesce(batch: Vec<Raw>) -> Vec<FsChange> {
    let mut order: Vec<Option<(String, ChangeState)>> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut pending_from: VecDeque<String> = VecDeque::new();

    for raw in batch {
        match raw {
            Raw::Create(p) => set_state(&mut order, &mut index, to_frontend(&p), &|cur| match cur {
                Some(ChangeState::Deleted) => Some(Some(ChangeState::Modified)), // replaced
                Some(_) => None,
                None => Some(Some(ChangeState::Created)),
            }),
            Raw::Modify(p) => {
                // Directory timestamp noise is not interesting to the Explorer.
                if fs::metadata(&p).map(|m| m.is_dir()).unwrap_or(false) {
                    continue;
                }
                set_state(&mut order, &mut index, to_frontend(&p), &|cur| match cur {
                    None => Some(Some(ChangeState::Modified)),
                    Some(ChangeState::Deleted) => Some(Some(ChangeState::Modified)), // written again after the delete: it exists
                    Some(_) => None,
                })
            }
            Raw::Remove(p) => {
                let path = to_frontend(&p);
                // `A -> B` followed by a delete of `B` in the same window: `A` is gone too and nobody else will say so (M-08).
                let renamed_from = match index.get(&path).and_then(|&i| order[i].as_ref()) {
                    Some((_, ChangeState::Renamed(old))) => Some(old.clone()),
                    _ => None,
                };
                set_state(&mut order, &mut index, path, &|cur| match cur {
                    Some(ChangeState::Created) => Some(None), // created and deleted within the window
                    _ => Some(Some(ChangeState::Deleted)),
                });
                if let Some(old) = renamed_from {
                    set_state(&mut order, &mut index, old, &|cur| match cur {
                        Some(ChangeState::Created) => Some(None), // `A` was itself created in this window: nothing to report
                        _ => Some(Some(ChangeState::Deleted)),
                    });
                }
            }
            Raw::RenameFrom(p) => pending_from.push_back(to_frontend(&p)),
            Raw::RenameTo(p) => {
                let new = to_frontend(&p);
                match pending_from.pop_front() {
                    Some(old) => set_state(&mut order, &mut index, new, &|_| Some(Some(ChangeState::Renamed(old.clone())))),
                    // `Deleted` then a rename onto the same name: the file was replaced (what ReplaceFileW / "save through a
                    // temporary file" produces), it is not gone.
                    None => set_state(&mut order, &mut index, new, &|cur| match cur {
                        None => Some(Some(ChangeState::Created)),
                        Some(ChangeState::Deleted) => Some(Some(ChangeState::Modified)),
                        Some(_) => None,
                    }),
                }
            }
            Raw::RenameBoth(a, b) => {
                let old = to_frontend(&a);
                set_state(&mut order, &mut index, to_frontend(&b), &|_| Some(Some(ChangeState::Renamed(old.clone()))));
            }
        }
    }
    for old in pending_from {
        // Moved out of the watched tree (or the "to" half was lost): treat as deleted.
        set_state(&mut order, &mut index, old, &|_| Some(Some(ChangeState::Deleted)));
    }

    order
        .into_iter()
        .flatten()
        .map(|(path, st)| match st {
            ChangeState::Created => FsChange { kind: "created", path, old_path: None },
            ChangeState::Modified => FsChange { kind: "modified", path, old_path: None },
            ChangeState::Deleted => FsChange { kind: "deleted", path, old_path: None },
            ChangeState::Renamed(old) => FsChange { kind: "renamed", path, old_path: Some(old) },
        })
        .collect()
}

fn debounce_loop(app: AppHandle, id: String, rx: mpsc::Receiver<Raw>) {
    loop {
        let Ok(first) = rx.recv() else { return };
        let mut batch = vec![first];
        let started = Instant::now();
        let mut disconnected = false;
        while batch.len() < MAX_RAW_BATCH && started.elapsed() < MAX_WINDOW {
            match rx.recv_timeout(QUIET_WINDOW) {
                Ok(r) => batch.push(r),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => {
                    disconnected = true;
                    break;
                }
            }
        }
        let changes = coalesce(batch);
        for chunk in changes.chunks(MAX_EMIT_BATCH) {
            events::emit_json(&app, CHANGES_EVENT, &ChangesPayload { id: id.clone(), changes: chunk.to_vec() });
        }
        if disconnected {
            return;
        }
    }
}

struct WatchEntry {
    /// Dropping the watcher drops the notify callback (and its `Sender`), which ends the debounce thread.
    _watcher: RecommendedWatcher,
}

#[derive(Default)]
pub struct WatchRegistry {
    inner: Mutex<HashMap<String, WatchEntry>>,
}

impl WatchRegistry {
    pub fn clear(&self) {
        if let Ok(mut g) = self.inner.lock() {
            g.clear();
        }
    }
    pub fn len(&self) -> usize {
        self.inner.lock().map(|g| g.len()).unwrap_or(0)
    }
}

#[tauri::command]
pub async fn fs_watch(
    app: AppHandle,
    registry: State<'_, Arc<WatchRegistry>>,
    id: String,
    root: String,
    ignore: Option<Vec<String>>,
) -> Result<(), String> {
    validate_id("fs_watch", &id)?;
    let registry = registry.inner().clone();
    blocking(move || {
        let native = to_native(&root)?;
        let meta = fs::metadata(&native).map_err(|e| io_err("fs_watch", &root, &e))?;
        if !meta.is_dir() {
            return Err(bad("ENOTDIR", "fs_watch", &root, "not a directory"));
        }
        {
            let g = registry.inner.lock().map_err(|_| "fs_watch: registry poisoned".to_string())?;
            if g.contains_key(&id) {
                return Err(bad("EEXIST", "fs_watch", &id, "watch id already in use"));
            }
            if g.len() >= MAX_WATCHERS {
                return Err(bad("EINVAL", "fs_watch", &root, &format!("too many active watchers (max {MAX_WATCHERS})")));
            }
        }
        let ignores = IgnoreSet::new(&native, &ignore.unwrap_or_default());
        let (tx, rx) = mpsc::channel::<Raw>();
        let cb_app = app.clone();
        let cb_id = id.clone();
        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| match res {
                Ok(ev) => {
                    // ReadDirectoryChangesW buffer overflow (e.g. thousands of files deleted at once): the change list is
                    // incomplete, the frontend must rescan.
                    if ev.need_rescan() {
                        log::warn!("fs watcher overflow for {cb_id}: events were dropped");
                        events::emit_json(&cb_app, OVERFLOW_EVENT, &OverflowPayload { id: cb_id.clone() });
                    }
                    for raw in classify_event(ev) {
                        let keep = match &raw {
                            Raw::Create(p) | Raw::Modify(p) | Raw::Remove(p) | Raw::RenameFrom(p) | Raw::RenameTo(p) => !ignores.ignored(p),
                            Raw::RenameBoth(a, b) => !(ignores.ignored(a) && ignores.ignored(b)),
                        };
                        if keep {
                            let _ = tx.send(raw);
                        }
                    }
                }
                Err(e) => {
                    log::warn!("fs watcher error: {e}");
                    events::emit_json(&cb_app, OVERFLOW_EVENT, &OverflowPayload { id: cb_id.clone() });
                }
            },
            notify::Config::default(),
        )
        .map_err(|e| bad("EINVAL", "fs_watch", &root, &e.to_string()))?;
        watcher.watch(&native, RecursiveMode::Recursive).map_err(|e| bad("EINVAL", "fs_watch", &root, &e.to_string()))?;

        let thread_app = app.clone();
        let thread_id = id.clone();
        std::thread::Builder::new()
            .name(format!("fs-watch-{id}"))
            .spawn(move || debounce_loop(thread_app, thread_id, rx))
            .map_err(|e| bad("EINVAL", "fs_watch", &root, &format!("cannot start watcher thread: {e}")))?;

        registry.inner.lock().map_err(|_| "fs_watch: registry poisoned".to_string())?.insert(id, WatchEntry { _watcher: watcher });
        Ok(())
    })
    .await
}

#[tauri::command]
pub fn fs_unwatch(registry: State<'_, Arc<WatchRegistry>>, id: String) -> Result<(), String> {
    if let Ok(mut g) = registry.inner.lock() {
        g.remove(&id);
    }
    Ok(())
}

/// Drops every watcher (webview reload / shutdown).
#[tauri::command]
pub fn fs_dispose(registry: State<'_, Arc<WatchRegistry>>) -> Result<(), String> {
    registry.clear();
    Ok(())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    /// H-02: when Windows drops change details (the read buffer overflows), the watcher has to say so, or the
    /// frontend never checks its open files again (`OVERFLOW_EVENT`).
    #[test]
    fn buffer_overflow_is_reported_as_a_rescan() {
        let dir = std::env::temp_dir().join(format!("kk-watch-overflow-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (rescan_tx, rescan_rx) = mpsc::channel::<()>();
        let mut release = Some(release_rx);
        let mut watcher = RecommendedWatcher::new(
            move |res: notify::Result<notify::Event>| {
                // Stall the first delivery so that the OS buffer fills up behind it.
                if let Some(rx) = release.take() {
                    let _ = rx.recv_timeout(Duration::from_secs(60));
                }
                if matches!(&res, Ok(ev) if ev.need_rescan()) {
                    let _ = rescan_tx.send(());
                }
            },
            notify::Config::default(),
        )
        .unwrap();
        watcher.watch(&dir, RecursiveMode::Recursive).unwrap();

        for i in 0..5_000 {
            fs::write(dir.join(format!("changed-during-a-big-branch-switch-{i:05}.cs")), b"x").unwrap();
        }
        release_tx.send(()).unwrap();

        let rescan = rescan_rx.recv_timeout(Duration::from_secs(30));
        drop(watcher);
        let _ = fs::remove_dir_all(&dir);
        assert!(rescan.is_ok(), "events were dropped without a rescan notification");
    }

    fn pb(p: &str) -> PathBuf {
        PathBuf::from(p)
    }

    /// `(type, path, oldPath)` triples, in output order.
    fn summary(batch: Vec<Raw>) -> Vec<(String, String, Option<String>)> {
        coalesce(batch).into_iter().map(|c| (c.kind.to_string(), c.path, c.old_path)).collect()
    }

    fn row(kind: &str, p: &str, old: Option<&str>) -> (String, String, Option<String>) {
        (kind.to_string(), to_frontend(&pb(p)), old.map(|o| to_frontend(&pb(o))))
    }

    /// M-08: `A -> B` and then a delete of `B` inside one window must report both `B` and `A` as deleted.
    #[test]
    fn delete_after_rename_also_reports_the_old_path() {
        let got = summary(vec![Raw::RenameBoth(pb("/w/a.cs"), pb("/w/b.cs")), Raw::Remove(pb("/w/b.cs"))]);
        assert_eq!(got.len(), 2, "{got:?}");
        assert!(got.contains(&row("deleted", "/w/b.cs", None)), "{got:?}");
        assert!(got.contains(&row("deleted", "/w/a.cs", None)), "{got:?}");
    }

    #[test]
    fn delete_after_from_to_rename_halves_also_reports_the_old_path() {
        let got = summary(vec![Raw::RenameFrom(pb("/w/a.cs")), Raw::RenameTo(pb("/w/b.cs")), Raw::Remove(pb("/w/b.cs"))]);
        assert_eq!(got.len(), 2, "{got:?}");
        assert!(got.contains(&row("deleted", "/w/b.cs", None)), "{got:?}");
        assert!(got.contains(&row("deleted", "/w/a.cs", None)), "{got:?}");
    }

    /// The old path was itself created in the same window: it never existed as far as the frontend knows.
    #[test]
    fn delete_after_rename_of_a_new_file_reports_only_the_new_path() {
        let got = summary(vec![Raw::Create(pb("/w/a.cs")), Raw::RenameBoth(pb("/w/a.cs"), pb("/w/b.cs")), Raw::Remove(pb("/w/b.cs"))]);
        assert_eq!(got, vec![row("deleted", "/w/b.cs", None)]);
    }

    #[test]
    fn rename_without_delete_and_plain_delete_are_unchanged() {
        assert_eq!(summary(vec![Raw::RenameBoth(pb("/w/a.cs"), pb("/w/b.cs"))]), vec![row("renamed", "/w/b.cs", Some("/w/a.cs"))]);
        assert_eq!(summary(vec![Raw::Remove(pb("/w/a.cs"))]), vec![row("deleted", "/w/a.cs", None)]);
        assert!(summary(vec![Raw::Create(pb("/w/a.cs")), Raw::Remove(pb("/w/a.cs"))]).is_empty());
    }

    /// A save through a temporary file removes the target and renames the temporary over it: the file still exists.
    #[test]
    fn a_rename_over_a_removed_file_is_not_a_delete() {
        let got = summary(vec![Raw::Remove(pb("/w/a.cs")), Raw::RenameTo(pb("/w/a.cs"))]);
        assert_eq!(got, vec![row("modified", "/w/a.cs", None)]);
        let got = summary(vec![Raw::Remove(pb("/w/a.cs")), Raw::Modify(pb("/w/a.cs"))]);
        assert_eq!(got, vec![row("modified", "/w/a.cs", None)]);
        let got = summary(vec![Raw::Remove(pb("/w/a.cs")), Raw::Create(pb("/w/a.cs"))]);
        assert_eq!(got, vec![row("modified", "/w/a.cs", None)]);
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("kk-atomic-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect()
    }

    /// M-03: the target is replaced as a whole and no temp file is left behind.
    #[test]
    fn write_atomic_replaces_a_file_and_leaves_no_temp_file() {
        let dir = scratch_dir("replace");
        let target = dir.join("App.csproj");
        fs::write(&target, "<Project>old and much longer content</Project>").unwrap();
        write_atomic(&target, b"<Project/>").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"<Project/>");
        assert_eq!(leftovers(&dir), vec!["App.csproj".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_atomic_creates_a_missing_file_and_refuses_a_directory() {
        let dir = scratch_dir("create");
        let target = dir.join("New.cs");
        write_atomic(&target, "class Persian_سلام {}".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "class Persian_سلام {}");
        assert!(write_atomic(&dir, b"x").is_err());
        assert_eq!(leftovers(&dir), vec!["New.cs".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn write_atomic_refuses_a_read_only_file_and_keeps_it_intact() {
        let dir = scratch_dir("readonly");
        let target = dir.join("Locked.sln");
        fs::write(&target, "keep").unwrap();
        let mut perms = fs::metadata(&target).unwrap().permissions();
        perms.set_readonly(true);
        fs::set_permissions(&target, perms).unwrap();
        assert!(write_atomic(&target, b"lost").is_err());
        assert_eq!(fs::read(&target).unwrap(), b"keep");
        assert_eq!(leftovers(&dir), vec!["Locked.sln".to_string()]);
        let mut perms = fs::metadata(&target).unwrap().permissions();
        #[allow(clippy::permissions_set_readonly_false)]
        perms.set_readonly(false);
        fs::set_permissions(&target, perms).unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    /// M-03: replacing a file by rename must not drop its hidden flag.
    #[cfg(windows)]
    #[test]
    fn write_atomic_keeps_the_hidden_and_system_attributes() {
        use std::os::windows::fs::MetadataExt;
        let dir = scratch_dir("hidden");
        let target = dir.join("Hidden.csproj");
        fs::write(&target, "old").unwrap();
        let status = std::process::Command::new("attrib").arg("+h").arg("+s").arg(&target).status().unwrap();
        assert!(status.success());
        let before = fs::metadata(&target).unwrap().file_attributes();
        assert_eq!(before & 0x6, 0x6, "the test file should be hidden and system");

        write_atomic(&target, b"new").unwrap();

        assert_eq!(fs::read(&target).unwrap(), b"new");
        let after = fs::metadata(&target).unwrap().file_attributes();
        assert_eq!(after & 0x6, 0x6, "hidden/system attributes were lost: {after:#x}");
        let _ = std::process::Command::new("attrib").arg("-h").arg("-s").arg(&target).status();
        let _ = fs::remove_dir_all(&dir);
    }

    /// M-03: an explicit ACL entry on the original must survive (the temp file only has the inherited ACL).
    #[cfg(windows)]
    #[test]
    fn write_atomic_keeps_an_explicit_acl() {
        let dir = scratch_dir("acl");
        let target = dir.join("Acl.sln");
        fs::write(&target, "old").unwrap();
        let acl = |p: &Path| -> String {
            let out = std::process::Command::new("icacls").arg(p).output().unwrap();
            String::from_utf8_lossy(&out.stdout).replace(p.to_string_lossy().as_ref(), "<file>")
        };
        let baseline = acl(&target);
        // `*S-1-1-0` is "Everyone" in every language.
        let status = std::process::Command::new("icacls").arg(&target).arg("/grant").arg("*S-1-1-0:(R)").output().unwrap().status;
        assert!(status.success());
        let granted = acl(&target);
        assert_ne!(granted, baseline, "the explicit entry was not added");

        write_atomic(&target, b"new").unwrap();

        assert_eq!(fs::read(&target).unwrap(), b"new");
        assert_eq!(acl(&target), granted, "the ACL of the original file was not preserved");
        let _ = fs::remove_dir_all(&dir);
    }
}
