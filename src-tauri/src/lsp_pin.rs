//! Pinned language-server package (I-02): the Roslyn language server version Kekenik Code is tested
//! with, and the SHA-512 of its `.nupkg`. Free of Tauri types so it can be unit-tested on its own.
//!
//! The default install downloads exactly [`ROSLYN_PINNED_VERSION`] and refuses the file unless its
//! SHA-512 matches [`ROSLYN_PINNED_SHA512`]. Updating to a newer NuGet release is opt-in (`latest`);
//! a version without a pinned hash is only protected by HTTPS and is logged as unverified.
//!
//! To move the pin: download
//! `https://api.nuget.org/v3-flatcontainer/roslyn-language-server.win-x64/<v>/roslyn-language-server.win-x64.<v>.nupkg`,
//! run `sha512sum` on it (it must equal the `packageHash` that NuGet's registration API publishes, base64 -> hex),
//! test the editor against it, then change both constants below.

use std::fs::File;
use std::io::Read;
use std::path::Path;

use sha2::{Digest, Sha512};

/// The Roslyn language server release this build of Kekenik Code was tested with.
pub const ROSLYN_PINNED_VERSION: &str = "5.13.0-1.26514.10";
/// SHA-512 (lowercase hex) of `roslyn-language-server.win-x64.<ROSLYN_PINNED_VERSION>.nupkg`.
pub const ROSLYN_PINNED_SHA512: &str = "f9b13d802b6eb27951d1256515d7dcd2b7a6ba906f90d7fccb634a369ec2ac20c47db64c8027ee70433243f739e81c71995cbc9ca0f19d8a4be4a9f388b5a8d5";

/// Lowercase hex SHA-512 of a file, read in 64 KB chunks.
pub fn sha512_hex(path: &Path) -> std::io::Result<String> {
    let mut file = File::open(path)?;
    let mut hasher = Sha512::new();
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    let digest = hasher.finalize();
    Ok(digest.iter().map(|b| format!("{b:02x}")).collect())
}

/// `Ok` only if the file's SHA-512 equals `expected_hex` (case-insensitive).
pub fn verify_sha512(path: &Path, expected_hex: &str) -> Result<(), String> {
    let actual = sha512_hex(path).map_err(|e| format!("cannot read {} to verify it: {e}", path.display()))?;
    if actual.eq_ignore_ascii_case(expected_hex.trim()) {
        Ok(())
    } else {
        Err(format!("SHA-512 mismatch for {}: expected {}..., got {}...", path.display(), &expected_hex.trim()[..expected_hex.trim().len().min(16)], &actual[..16]))
    }
}

/// The SHA-512 we pin for `version`, if it is the pinned version.
pub fn expected_roslyn_sha512(version: &str) -> Option<&'static str> {
    version.eq_ignore_ascii_case(ROSLYN_PINNED_VERSION).then_some(ROSLYN_PINNED_SHA512)
}

/// Which Roslyn version to install: the pinned one unless the user asked for the newest release
/// (`latest`) and NuGet's index could be read.
pub fn choose_roslyn_version(latest_requested: bool, newest_on_nuget: Option<String>) -> String {
    match newest_on_nuget {
        Some(v) if latest_requested => v,
        _ => ROSLYN_PINNED_VERSION.to_string(),
    }
}

/// Checks a downloaded Roslyn package. A pinned version must match its SHA-512; any other (opt-in)
/// version has no pin and is accepted unverified. The caller must discard the file on `Err`.
pub fn verify_roslyn_download(path: &Path, version: &str) -> Result<(), String> {
    match expected_roslyn_sha512(version) {
        Some(expected) => verify_sha512(path, expected).map_err(|e| format!("the downloaded Roslyn language server package {version} failed the integrity check and was discarded ({e}); nothing was installed")),
        None => {
            log::warn!("Roslyn language server {version} is not the pinned version ({ROSLYN_PINNED_VERSION}); its download is not hash-verified");
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_file(name: &str, bytes: &[u8]) -> std::path::PathBuf {
        let p = std::env::temp_dir().join(format!("kk-lsp-pin-{}-{name}", std::process::id()));
        File::create(&p).unwrap().write_all(bytes).unwrap();
        p
    }

    const ABC_SHA512: &str = "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f";

    #[test]
    fn pin_is_a_well_formed_sha512() {
        assert_eq!(ROSLYN_PINNED_SHA512.len(), 128);
        assert!(ROSLYN_PINNED_SHA512.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
        assert!(!ROSLYN_PINNED_VERSION.is_empty() && ROSLYN_PINNED_VERSION.chars().next().unwrap().is_ascii_digit());
    }

    #[test]
    fn computes_the_known_sha512_of_abc() {
        let p = temp_file("abc", b"abc");
        assert_eq!(sha512_hex(&p).unwrap(), ABC_SHA512);
        assert!(verify_sha512(&p, ABC_SHA512).is_ok());
        assert!(verify_sha512(&p, &ABC_SHA512.to_ascii_uppercase()).is_ok());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn a_wrong_hash_is_rejected() {
        let p = temp_file("wrong", b"abc");
        let err = verify_sha512(&p, &"0".repeat(128)).unwrap_err();
        assert!(err.contains("SHA-512 mismatch"), "{err}");
        assert!(verify_sha512(&p, "").is_err());
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn a_tampered_package_with_the_pinned_version_is_refused() {
        let p = temp_file("tampered", b"PK\x03\x04 not the real Roslyn package");
        let err = verify_roslyn_download(&p, ROSLYN_PINNED_VERSION).unwrap_err();
        assert!(err.contains("integrity check") && err.contains("nothing was installed"), "{err}");
        let _ = std::fs::remove_file(p);
    }

    #[test]
    fn a_missing_file_is_refused_not_accepted() {
        assert!(verify_roslyn_download(Path::new("/definitely/not/here.nupkg"), ROSLYN_PINNED_VERSION).is_err());
    }

    #[test]
    fn only_the_pinned_version_has_a_pinned_hash() {
        assert_eq!(expected_roslyn_sha512(ROSLYN_PINNED_VERSION), Some(ROSLYN_PINNED_SHA512));
        assert_eq!(expected_roslyn_sha512(&ROSLYN_PINNED_VERSION.to_ascii_uppercase()), Some(ROSLYN_PINNED_SHA512));
        assert_eq!(expected_roslyn_sha512("99.0.0"), None);
    }

    #[test]
    fn the_default_install_is_the_pinned_version_even_when_nuget_has_a_newer_one() {
        assert_eq!(choose_roslyn_version(false, Some("99.0.0".into())), ROSLYN_PINNED_VERSION);
        assert_eq!(choose_roslyn_version(false, None), ROSLYN_PINNED_VERSION);
        assert_eq!(choose_roslyn_version(true, Some("99.0.0".into())), "99.0.0");
        assert_eq!(choose_roslyn_version(true, None), ROSLYN_PINNED_VERSION);
    }

    #[test]
    fn an_opt_in_newer_version_is_accepted_without_a_pin() {
        let p = temp_file("newer", b"whatever");
        assert!(verify_roslyn_download(&p, "99.0.0").is_ok());
        let _ = std::fs::remove_file(p);
    }
}
