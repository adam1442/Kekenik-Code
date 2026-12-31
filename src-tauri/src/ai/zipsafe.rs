//! Safe ZIP extraction (zip slip, absolute paths, drive letters / NTFS streams, symlinks, zip bombs).
//!
//! The existing Roslyn extractor silently skips unsafe entries (`enclosed_name`). For the engine archive an
//! unsafe entry means the archive is not what we pinned, so it is rejected as a whole.

use std::fs::{self, File};
use std::io::{BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use super::hash::CANCELLED;

pub struct Limits {
    pub max_entries: usize,
    pub max_total_bytes: u64,
}

impl Default for Limits {
    fn default() -> Self {
        // The pinned engine archive is 52 files / ~73 MB unpacked.
        Limits { max_entries: 400, max_total_bytes: 600 * 1024 * 1024 }
    }
}

const RESERVED: [&str; 22] = [
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8",
    "lpt9",
];

/// Entry name -> relative path that cannot leave the destination directory on any OS.
pub fn safe_relative(name: &str) -> Result<PathBuf, String> {
    let bad = |why: &str| Err(format!("unsafe path in archive ({why}): {name:?}"));
    if name.is_empty() || name.contains('\0') {
        return bad("empty or NUL");
    }
    let norm = name.replace('\\', "/");
    if norm.starts_with('/') {
        return bad("absolute path");
    }
    if norm.contains(':') {
        return bad("drive letter or stream");
    }
    let mut out = PathBuf::new();
    for comp in norm.split('/') {
        match comp {
            "" | "." => continue,
            ".." => return bad("parent directory"),
            c => {
                if c.ends_with('.') || c.ends_with(' ') {
                    return bad("trailing dot or space");
                }
                let stem = c.split('.').next().unwrap_or("").to_ascii_lowercase();
                if RESERVED.contains(&stem.as_str()) {
                    return bad("reserved device name");
                }
                out.push(c);
            }
        }
    }
    if out.as_os_str().is_empty() {
        return bad("no file name");
    }
    Ok(out)
}

/// Extracts every entry into `dest` (which must exist and should be an empty temporary directory).
/// Returns the relative names of the extracted files.
pub fn extract_zip(zip_path: &Path, dest: &Path, limits: &Limits, cancel: &AtomicBool, report: &mut dyn FnMut(usize, usize)) -> Result<Vec<String>, String> {
    let file = File::open(zip_path).map_err(|e| format!("cannot open the downloaded archive: {e}"))?;
    let mut zip = zip::ZipArchive::new(BufReader::new(file)).map_err(|e| format!("the archive is corrupt (not a valid ZIP): {e}"))?;
    let total = zip.len();
    if total > limits.max_entries {
        return Err(format!("the archive has {total} entries (limit {}); refusing to unpack it", limits.max_entries));
    }
    // Declared sizes first: a bomb is refused before anything is written.
    let mut declared = 0u64;
    for i in 0..total {
        let e = zip.by_index_raw(i).map_err(|e| format!("the archive is corrupt (entry {i}): {e}"))?;
        declared = declared.saturating_add(e.size());
    }
    if declared > limits.max_total_bytes {
        return Err(format!("the archive would unpack to {} MB (limit {} MB); refusing", declared / 1_048_576, limits.max_total_bytes / 1_048_576));
    }
    let dest_canon = dest.canonicalize().map_err(|e| format!("cannot resolve {}: {e}", dest.display()))?;
    let mut written_total = 0u64;
    let mut names = Vec::new();
    for i in 0..total {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let mut entry = zip.by_index(i).map_err(|e| format!("the archive is corrupt (entry {i}): {e}"))?;
        let raw_name = entry.name().to_string();
        let rel = safe_relative(&raw_name)?;
        if let Some(mode) = entry.unix_mode() {
            if mode & 0o170000 == 0o120000 {
                return Err(format!("unsafe entry in archive (symbolic link): {raw_name:?}"));
            }
        }
        let out = dest_canon.join(&rel);
        if !out.starts_with(&dest_canon) {
            return Err(format!("unsafe path in archive (escapes the target): {raw_name:?}"));
        }
        if entry.is_dir() {
            fs::create_dir_all(&out).map_err(|e| format!("cannot create {}: {e}", out.display()))?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("cannot create {}: {e}", parent.display()))?;
        }
        let mut f = File::create(&out).map_err(|e| format!("cannot create {}: {e}", out.display()))?;
        let remaining = limits.max_total_bytes - written_total;
        // The zip reader verifies the CRC-32 at EOF: corruption surfaces as a read error here.
        let n = copy_limited(&mut entry, &mut f, remaining).map_err(|e| format!("the archive is corrupt ({raw_name}): {e}"))?;
        written_total += n;
        names.push(rel.to_string_lossy().replace('\\', "/"));
        report(i + 1, total);
    }
    Ok(names)
}

fn copy_limited(r: &mut dyn Read, w: &mut dyn Write, limit: u64) -> std::io::Result<u64> {
    let mut buf = vec![0u8; 64 * 1024];
    let mut done = 0u64;
    loop {
        let n = r.read(&mut buf)?;
        if n == 0 {
            return Ok(done);
        }
        done += n as u64;
        if done > limit {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "unpacked data exceeds the size limit"));
        }
        w.write_all(&buf[..n])?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    fn tmp_dir(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("kk-ai-zip-{}-{name}", std::process::id()));
        let _ = fs::remove_dir_all(&p);
        fs::create_dir_all(&p).unwrap();
        p
    }

    fn make_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let f = File::create(path).unwrap();
        let mut w = zip::ZipWriter::new(f);
        let o = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        for (n, d) in entries {
            w.start_file(*n, o).unwrap();
            w.write_all(d).unwrap();
        }
        w.finish().unwrap();
    }

    #[test]
    fn safe_names_pass_and_slip_names_fail() {
        assert_eq!(safe_relative("llama-server.exe").unwrap(), PathBuf::from("llama-server.exe"));
        assert_eq!(safe_relative("bin\\x\\a.dll").unwrap(), PathBuf::from("bin").join("x").join("a.dll"));
        for bad in ["../evil.txt", "a/../../evil", "..\\evil", "/etc/passwd", "\\\\server\\share\\x", "C:\\Windows\\x.dll", "C:evil", "a/b:stream", "nul.txt", "dir/aux", "a/b./c", "", "a\0b"] {
            assert!(safe_relative(bad).is_err(), "{bad:?} must be rejected");
        }
    }

    #[test]
    fn extracts_a_normal_archive() {
        let d = tmp_dir("ok");
        let z = d.join("a.zip");
        make_zip(&z, &[("llama-server.exe", b"MZ"), ("sub/ggml.dll", b"dll")]);
        let out = d.join("out");
        fs::create_dir_all(&out).unwrap();
        let names = extract_zip(&z, &out, &Limits::default(), &AtomicBool::new(false), &mut |_, _| {}).unwrap();
        assert_eq!(names.len(), 2);
        assert_eq!(fs::read(out.join("sub").join("ggml.dll")).unwrap(), b"dll");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn zip_slip_is_rejected_and_nothing_escapes() {
        let d = tmp_dir("slip");
        let z = d.join("evil.zip");
        make_zip(&z, &[("ok.txt", b"1"), ("../escaped.txt", b"x")]);
        let out = d.join("out");
        fs::create_dir_all(&out).unwrap();
        let err = extract_zip(&z, &out, &Limits::default(), &AtomicBool::new(false), &mut |_, _| {}).unwrap_err();
        assert!(err.contains("unsafe path"), "{err}");
        assert!(!d.join("escaped.txt").exists());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn size_and_entry_limits_are_enforced() {
        let d = tmp_dir("bomb");
        let z = d.join("big.zip");
        make_zip(&z, &[("a.bin", &vec![0u8; 4096]), ("b.bin", &vec![0u8; 4096])]);
        let out = d.join("out");
        fs::create_dir_all(&out).unwrap();
        let tight = Limits { max_entries: 10, max_total_bytes: 5000 };
        assert!(extract_zip(&z, &out, &tight, &AtomicBool::new(false), &mut |_, _| {}).unwrap_err().contains("refusing"));
        let few = Limits { max_entries: 1, max_total_bytes: 1 << 20 };
        assert!(extract_zip(&z, &out, &few, &AtomicBool::new(false), &mut |_, _| {}).unwrap_err().contains("entries"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn cancel_and_corrupt_archives_are_reported() {
        let d = tmp_dir("cancel");
        let z = d.join("a.zip");
        make_zip(&z, &[("a.txt", b"1")]);
        let out = d.join("out");
        fs::create_dir_all(&out).unwrap();
        assert_eq!(extract_zip(&z, &out, &Limits::default(), &AtomicBool::new(true), &mut |_, _| {}).unwrap_err(), CANCELLED);
        let junk = d.join("junk.zip");
        fs::write(&junk, b"this is not a zip file").unwrap();
        assert!(extract_zip(&junk, &out, &Limits::default(), &AtomicBool::new(false), &mut |_, _| {}).unwrap_err().contains("corrupt"));
        let _ = fs::remove_dir_all(&d);
    }
}
