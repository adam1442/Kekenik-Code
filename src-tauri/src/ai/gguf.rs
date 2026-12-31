//! Cheap GGUF sanity check (header only). A full validation is the engine's job; this catches the usual
//! "downloaded an HTML error page / truncated file / renamed file" cases before a 60 s start-up fails.

use std::fs::File;
use std::io::Read;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GgufInfo {
    pub version: u32,
    pub tensors: u64,
    pub metadata_entries: u64,
}

pub fn check_header(path: &Path) -> Result<GgufInfo, String> {
    let mut f = File::open(path).map_err(|e| format!("cannot open {}: {e}", path.display()))?;
    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut h = [0u8; 24];
    let n = f.read(&mut h).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    if n < 24 || &h[0..4] != b"GGUF" {
        return Err("this is not a GGUF model file (wrong header: the file is corrupt, incomplete or a different format)".into());
    }
    let version = u32::from_le_bytes([h[4], h[5], h[6], h[7]]);
    if !(2..=3).contains(&version) {
        return Err(format!("unsupported GGUF version {version} (expected 2 or 3)"));
    }
    let tensors = u64::from_le_bytes([h[8], h[9], h[10], h[11], h[12], h[13], h[14], h[15]]);
    let metadata_entries = u64::from_le_bytes([h[16], h[17], h[18], h[19], h[20], h[21], h[22], h[23]]);
    if tensors == 0 || tensors > 200_000 || metadata_entries > 200_000 {
        return Err("the GGUF header is damaged (implausible tensor / metadata count)".into());
    }
    // A GGUF with weights is never this small; catches truncated files whose first bytes survived.
    if len < 1024 * 1024 {
        return Err(format!("the GGUF file is too small ({len} bytes) to contain a model"));
    }
    Ok(GgufInfo { version, tensors, metadata_entries })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("kk-ai-gguf-{}-{name}", std::process::id()))
    }

    fn header(magic: &[u8; 4], version: u32, tensors: u64, kv: u64, pad: usize) -> Vec<u8> {
        let mut v = magic.to_vec();
        v.extend_from_slice(&version.to_le_bytes());
        v.extend_from_slice(&tensors.to_le_bytes());
        v.extend_from_slice(&kv.to_le_bytes());
        v.resize(24 + pad, 0);
        v
    }

    #[test]
    fn accepts_a_valid_header_and_rejects_damage() {
        let p = tmp("a.gguf");
        std::fs::write(&p, header(b"GGUF", 3, 290, 26, 2 * 1024 * 1024)).unwrap();
        assert_eq!(check_header(&p).unwrap(), GgufInfo { version: 3, tensors: 290, metadata_entries: 26 });
        std::fs::write(&p, header(b"<!DO", 3, 290, 26, 2 * 1024 * 1024)).unwrap();
        assert!(check_header(&p).unwrap_err().contains("not a GGUF"));
        std::fs::write(&p, header(b"GGUF", 9, 290, 26, 2 * 1024 * 1024)).unwrap();
        assert!(check_header(&p).unwrap_err().contains("version"));
        std::fs::write(&p, header(b"GGUF", 3, 0, 26, 2 * 1024 * 1024)).unwrap();
        assert!(check_header(&p).unwrap_err().contains("damaged"));
        std::fs::write(&p, header(b"GGUF", 3, 290, 26, 100)).unwrap();
        assert!(check_header(&p).unwrap_err().contains("too small"));
        let _ = std::fs::remove_file(&p);
    }
}
