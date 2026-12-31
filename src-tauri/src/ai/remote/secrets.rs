//! API keys: encrypted with Windows DPAPI (current user) in `data/secrets/<provider>.key`, bound to the server address they were
//! entered for. There is no command that returns a key to the webview. A portable folder copied to another PC or Windows account
//! cannot decrypt them: the key has to be entered again.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize)]
struct Stored {
    origin: String,
    key: String,
}

fn file(dir: &Path, id: &str) -> Result<PathBuf, String> {
    if !super::config::valid_provider_id(id) {
        return Err(format!("invalid provider id {id:?}"));
    }
    Ok(dir.join(format!("{id}.key")))
}

#[cfg(windows)]
mod dpapi {
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB};

    fn run(input: &[u8], protect: bool) -> Result<Vec<u8>, String> {
        let len = u32::try_from(input.len()).map_err(|_| "secret too large".to_string())?;
        let data = CRYPT_INTEGER_BLOB { cbData: len, pbData: input.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        // SAFETY: `data` points at `input` for the duration of the call (the API does not write to it); `out` is allocated by the
        // API with LocalAlloc, copied and freed below. All other pointer arguments are optional and null.
        unsafe {
            let ok = if protect {
                CryptProtectData(&data, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            } else {
                CryptUnprotectData(&data, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), CRYPTPROTECT_UI_FORBIDDEN, &mut out)
            };
            if ok == 0 || out.pbData.is_null() {
                return Err(format!("Windows data protection failed: {}", std::io::Error::last_os_error()));
            }
            let result = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
            LocalFree(out.pbData.cast());
            Ok(result)
        }
    }
    pub fn protect(d: &[u8]) -> Result<Vec<u8>, String> {
        run(d, true)
    }
    pub fn unprotect(d: &[u8]) -> Result<Vec<u8>, String> {
        run(d, false)
    }
}

/// No plain-text fallback: where DPAPI does not exist, keys cannot be saved.
#[cfg(not(windows))]
mod dpapi {
    pub fn protect(_: &[u8]) -> Result<Vec<u8>, String> {
        Err("saving API keys needs Windows data protection".into())
    }
    pub fn unprotect(_: &[u8]) -> Result<Vec<u8>, String> {
        Err("reading API keys needs Windows data protection".into())
    }
}

/// DPAPI (current user) for other files under `data/secrets/`.
pub(crate) fn protect(data: &[u8]) -> Result<Vec<u8>, String> {
    dpapi::protect(data)
}

pub(crate) fn unprotect(data: &[u8]) -> Result<Vec<u8>, String> {
    dpapi::unprotect(data)
}

pub fn set(dir: &Path, id: &str, origin: &str, key: &str) -> Result<(), String> {
    let key = key.trim();
    if key.is_empty() || key.len() > 4096 || !key.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err("this does not look like an API key (empty, too long, or contains spaces or non-ASCII characters)".into());
    }
    let path = file(dir, id)?;
    let plain = serde_json::to_vec(&Stored { origin: origin.to_string(), key: key.to_string() }).map_err(|e| e.to_string())?;
    let blob = dpapi::protect(&plain)?;
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, blob).map_err(|e| format!("cannot write the key file: {e}"))?;
    super::super::net::rename_retry(&tmp, &path)
}

pub fn delete(dir: &Path, id: &str) -> Result<(), String> {
    match std::fs::remove_file(file(dir, id)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("cannot delete the key file: {e}")),
    }
}

fn load(dir: &Path, id: &str) -> Result<Option<Stored>, String> {
    let blob = match std::fs::read(file(dir, id)?) {
        Ok(b) => b,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("cannot read the key file: {e}")),
    };
    let plain = dpapi::unprotect(&blob).map_err(|_| "the saved API key cannot be decrypted on this computer / account; enter it again".to_string())?;
    serde_json::from_slice(&plain).map(Some).map_err(|_| "the saved API key file is damaged; enter the key again".to_string())
}

/// The key for a request to `origin`. `Ok(None)` = no key saved.
pub fn key_for(dir: &Path, id: &str, origin: &str) -> Result<Option<String>, String> {
    match load(dir, id)? {
        None => Ok(None),
        Some(s) if s.origin == origin => Ok(Some(s.key)),
        Some(_) => Err("the saved API key was entered for a different server address; enter it again".into()),
    }
}

/// `none` | `set` | `otherAddress` | `unreadable` (never the key).
pub fn state(dir: &Path, id: &str, origin: &str) -> &'static str {
    match load(dir, id) {
        Ok(None) => "none",
        Ok(Some(s)) if s.origin == origin => "set",
        Ok(Some(_)) => "otherAddress",
        Err(_) => "unreadable",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bad_keys_and_ids_are_refused() {
        let d = std::env::temp_dir().join(format!("kk-ai-secrets-{}", std::process::id()));
        assert!(set(&d, "groq", "https://a", "has space").is_err());
        assert!(set(&d, "../x", "https://a", "abc").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn a_key_round_trips_only_for_its_address_and_is_not_stored_plain() {
        let d = std::env::temp_dir().join(format!("kk-ai-secrets-rt-{}", std::process::id()));
        set(&d, "groq", "https://a", "sk-test-123456").unwrap();
        let raw = std::fs::read(d.join("groq.key")).unwrap();
        assert!(!raw.windows(14).any(|w| w == b"sk-test-123456"));
        assert_eq!(key_for(&d, "groq", "https://a").unwrap().as_deref(), Some("sk-test-123456"));
        assert!(key_for(&d, "groq", "https://evil").is_err());
        assert_eq!(state(&d, "groq", "https://evil"), "otherAddress");
        delete(&d, "groq").unwrap();
        assert_eq!(state(&d, "groq", "https://a"), "none");
        let _ = std::fs::remove_dir_all(&d);
    }
}
