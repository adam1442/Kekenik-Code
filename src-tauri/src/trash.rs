//! Recycle Bin deletion through the shell (`SHFileOperationW`): no extra crate, only a `windows-sys` feature.

use std::os::windows::ffi::OsStrExt;
use std::path::Path;

use windows_sys::Win32::UI::Shell::{
    SHFileOperationW, FOF_ALLOWUNDO, FOF_NOCONFIRMATION, FOF_NOERRORUI, FOF_SILENT, FOF_WANTNUKEWARNING, FO_DELETE,
    SHFILEOPSTRUCTW,
};

/// Moves a file or folder (absolute, native separators) to the Recycle Bin. Never deletes permanently on its own:
/// where the shell cannot recycle (some network and removable drives) it asks the user first.
pub fn move_to_recycle_bin(path: &Path) -> Result<(), String> {
    let shown = path.display();
    let failed = |why: String| format!("ETRASH: '{shown}' could not be moved to the Recycle Bin ({why})");
    let mut from: Vec<u16> = path.as_os_str().encode_wide().collect();
    // The shell expands wildcards and does not understand `\\?\` (long) paths; both contain '*' or '?'.
    if from.iter().any(|&c| c == u16::from(b'*') || c == u16::from(b'?')) {
        return Err(failed("path is too long for the shell".into()));
    }
    from.extend([0, 0]); // a list of paths: each NUL-terminated, then one more NUL
    let mut op = SHFILEOPSTRUCTW {
        wFunc: FO_DELETE,
        pFrom: from.as_ptr(),
        fFlags: (FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_NOERRORUI | FOF_SILENT | FOF_WANTNUKEWARNING) as u16,
        ..Default::default()
    };
    // SAFETY: `op` and the double-NUL-terminated `from` outlive the call.
    let code = unsafe { SHFileOperationW(&mut op) };
    if op.fAnyOperationsAborted != 0 {
        return Err(format!("ETRASH: cancelled, '{shown}' was not deleted"));
    }
    if code != 0 {
        return Err(failed(format!("shell error 0x{code:X}")));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    /// Every deleted item leaves a `$I…` record holding its original path in `<drive>\$Recycle.Bin\<SID>`.
    fn is_in_recycle_bin(original: &Path) -> bool {
        let root: PathBuf = original.components().take(2).collect();
        let name: Vec<u8> = original
            .file_name()
            .unwrap()
            .encode_wide()
            .flat_map(u16::to_le_bytes)
            .collect();
        let Ok(users) = fs::read_dir(root.join("$Recycle.Bin")) else {
            return false;
        };
        users
            .flatten()
            .filter_map(|u| fs::read_dir(u.path()).ok())
            .flat_map(|d| d.flatten())
            .any(|e| {
                e.file_name().to_string_lossy().starts_with("$I")
                    && fs::read(e.path()).is_ok_and(|b| b.windows(name.len()).any(|w| w == name))
            })
    }

    #[test]
    fn a_folder_with_persian_names_lands_in_the_recycle_bin() {
        let dir = std::env::temp_dir().join(format!("kk-trash-{}-پوشه", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("نمونه.cs"), b"x").unwrap();
        move_to_recycle_bin(&dir).unwrap();
        assert!(!dir.exists());
        assert!(is_in_recycle_bin(&dir), "no Recycle Bin record for {}", dir.display());
    }

    #[test]
    fn a_missing_path_is_an_error() {
        let missing = std::env::temp_dir().join(format!("kk-trash-{}-missing", std::process::id()));
        assert!(move_to_recycle_bin(&missing).is_err());
    }

    #[test]
    fn wildcards_and_long_path_prefixes_never_reach_the_shell() {
        for p in [r"C:\kk-none\*", r"\\?\C:\kk-none\a"] {
            assert!(move_to_recycle_bin(Path::new(p))
                .unwrap_err()
                .contains("could not be moved"));
        }
    }
}
