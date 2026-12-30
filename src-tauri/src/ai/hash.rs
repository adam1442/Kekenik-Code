//! Streaming SHA-256 of large files (models are ~1 GB: never read them into memory).

use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

use sha2::{Digest, Sha256};

pub const CANCELLED: &str = "cancelled";

/// Lowercase hex SHA-256 of a file, read in 1 MB chunks. `progress(done, total)` is called per chunk; the
/// cancel flag is polled per chunk.
pub fn sha256_file(path: &Path, cancel: &AtomicBool, progress: &mut dyn FnMut(u64, u64)) -> Result<String, String> {
    let mut file = File::open(path).map_err(|e| format!("cannot open {} to verify it: {e}", path.display()))?;
    let total = file.metadata().map(|m| m.len()).unwrap_or(0);
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; 1024 * 1024];
    let mut done = 0u64;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        let n = file.read(&mut buf).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
        done += n as u64;
        progress(done, total);
    }
    Ok(hex(&hasher.finalize()))
}

pub fn sha256_bytes(data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(data);
    hex(&h.finalize())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// `Ok` only if the file hashes to `expected` (case-insensitive).
pub fn verify_sha256(path: &Path, expected: &str, cancel: &AtomicBool, progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    let actual = sha256_file(path, cancel, progress)?;
    if actual.eq_ignore_ascii_case(expected.trim()) {
        Ok(())
    } else {
        Err(format!(
            "SHA-256 mismatch: expected {}..., got {}.... The file is corrupt or was changed; it was discarded.",
            &expected.trim()[..expected.trim().len().min(12)],
            &actual[..12]
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("kk-ai-hash-{}-{name}", std::process::id()));
        let _ = std::fs::remove_file(&p);
        p
    }

    #[test]
    fn known_vector() {
        assert_eq!(sha256_bytes(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn file_hash_matches_and_mismatch_is_reported() {
        let p = tmp("a.bin");
        std::fs::write(&p, b"abc").unwrap();
        let no = AtomicBool::new(false);
        assert!(verify_sha256(&p, "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD", &no, &mut |_, _| {}).is_ok());
        let err = verify_sha256(&p, &"0".repeat(64), &no, &mut |_, _| {}).unwrap_err();
        assert!(err.contains("mismatch"));
        let _ = std::fs::remove_file(&p);
    }

    #[test]
    fn hashing_can_be_cancelled() {
        let p = tmp("b.bin");
        std::fs::write(&p, vec![1u8; 3 * 1024 * 1024]).unwrap();
        let yes = AtomicBool::new(true);
        assert_eq!(sha256_file(&p, &yes, &mut |_, _| {}).unwrap_err(), CANCELLED);
        let _ = std::fs::remove_file(&p);
    }
}
