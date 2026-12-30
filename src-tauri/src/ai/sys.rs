//! Small OS helpers: free disk space, free RAM, secure random bytes.

use std::path::Path;

pub const DISK_MARGIN: u64 = 256 * 1024 * 1024;

/// Free bytes available to the current user on the volume of `dir` (None when unknown).
#[cfg(windows)]
pub fn free_disk_bytes(dir: &Path) -> Option<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;
    let wide: Vec<u16> = dir.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut avail: u64 = 0;
    let mut total: u64 = 0;
    let mut free: u64 = 0;
    let ok = unsafe { GetDiskFreeSpaceExW(wide.as_ptr(), &mut avail, &mut total, &mut free) };
    (ok != 0).then_some(avail)
}

#[cfg(not(windows))]
pub fn free_disk_bytes(_dir: &Path) -> Option<u64> {
    None
}

/// `Err` with a readable message when the volume of `dir` cannot take `needed` more bytes (+ a safety margin).
pub fn check_disk_space(dir: &Path, needed: u64) -> Result<(), String> {
    check_space_value(free_disk_bytes(dir), needed)
}

pub fn check_space_value(free: Option<u64>, needed: u64) -> Result<(), String> {
    match free {
        Some(free) if free < needed.saturating_add(DISK_MARGIN) => Err(format!(
            "Not enough disk space: {} MB are needed (plus a {} MB reserve) but only {} MB are free. Free some space and try again.",
            needed / 1_048_576,
            DISK_MARGIN / 1_048_576,
            free / 1_048_576
        )),
        _ => Ok(()),
    }
}

/// Available physical memory (None when it cannot be read).
pub fn free_ram_bytes() -> Option<u64> {
    let mut sys = sysinfo::System::new().ok()?;
    sys.refresh_memory();
    Some(sys.available_memory())
}

/// Rough RAM need of a llama.cpp server: weights + KV cache + compute buffers. Deliberately simple.
pub fn estimate_ram_bytes(model_bytes: u64, context: u32) -> u64 {
    model_bytes + model_bytes / 8 + (context as u64) * 64 * 1024 + 200 * 1024 * 1024
}

pub fn check_ram(free: Option<u64>, model_bytes: u64, context: u32) -> Result<(), String> {
    let need = estimate_ram_bytes(model_bytes, context);
    match free {
        Some(free) if free < need => Err(format!(
            "Not enough free memory to load this model: about {} MB are needed but only {} MB are available. Close other programs, pick a smaller model or lower the context size.",
            need / 1_048_576,
            free / 1_048_576
        )),
        _ => Ok(()),
    }
}

#[cfg(windows)]
pub fn random_bytes(buf: &mut [u8]) -> Result<(), String> {
    #[link(name = "advapi32")]
    extern "system" {
        // RtlGenRandom
        fn SystemFunction036(buffer: *mut u8, length: u32) -> u8;
    }
    let ok = unsafe { SystemFunction036(buf.as_mut_ptr(), buf.len() as u32) };
    if ok == 0 {
        Err("the operating system random generator failed".into())
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
pub fn random_bytes(buf: &mut [u8]) -> Result<(), String> {
    use std::io::Read;
    std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(buf)).map_err(|e| format!("cannot read /dev/urandom: {e}"))
}

/// Working-set size (resident memory) of a process; `None` when it cannot be read.
#[cfg(windows)]
pub fn process_rss_bytes(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
    unsafe {
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            return None;
        }
        let mut c: PROCESS_MEMORY_COUNTERS = std::mem::zeroed();
        let cb = std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
        c.cb = cb;
        let ok = K32GetProcessMemoryInfo(h, &mut c, cb);
        CloseHandle(h);
        (ok != 0).then_some(c.WorkingSetSize as u64)
    }
}

#[cfg(not(windows))]
pub fn process_rss_bytes(pid: u32) -> Option<u64> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let kb: u64 = s.lines().find(|l| l.starts_with("VmRSS:"))?.split_whitespace().nth(1)?.parse().ok()?;
    Some(kb * 1024)
}

/// 128-bit random hex string (the per-run `--api-key`).
pub fn random_key() -> Result<String, String> {
    let mut b = [0u8; 16];
    random_bytes(&mut b)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn disk_space_rules() {
        assert!(check_space_value(None, u64::MAX / 2).is_ok()); // unknown -> do not block
        assert!(check_space_value(Some(2_000_000_000), 1_000_000_000).is_ok());
        let e = check_space_value(Some(1_100_000_000), 1_000_000_000).unwrap_err();
        assert!(e.contains("Not enough disk space"));
    }

    #[test]
    fn ram_rules() {
        assert!(check_ram(None, 1 << 30, 4096).is_ok());
        assert!(check_ram(Some(8 << 30), 1 << 30, 4096).is_ok());
        assert!(check_ram(Some(600 << 20), 1 << 30, 4096).unwrap_err().contains("Not enough free memory"));
        assert!(estimate_ram_bytes(1 << 30, 8192) > estimate_ram_bytes(1 << 30, 2048));
    }

    /// The numbers the panel shows (`src/features/ai/providers/local/modelInfo.ts`, `requiredFreeRamBytes`) come from the same table:
    /// `ram_contract.json` is checked by a TypeScript test against the TS formula and here against `estimate_ram_bytes`.
    /// (Written without a Rust toolchain in the review environment - run `cargo test ai::sys` on the build machine.)
    #[test]
    fn ram_gate_matches_the_shared_contract_table() {
        let rows: Vec<serde_json::Value> = serde_json::from_str(include_str!("ram_contract.json")).unwrap();
        assert!(!rows.is_empty());
        for r in rows {
            let model = r["modelBytes"].as_u64().unwrap();
            let ctx = r["context"].as_u64().unwrap() as u32;
            let want = r["requiredFreeBytes"].as_u64().unwrap();
            assert_eq!(estimate_ram_bytes(model, ctx), want, "model {model} context {ctx}");
        }
    }

    #[test]
    fn keys_are_random_hex() {
        let a = random_key().unwrap();
        let b = random_key().unwrap();
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn free_ram_is_readable_or_none() {
        if let Some(v) = free_ram_bytes() {
            assert!(v > 0);
        }
    }
}
