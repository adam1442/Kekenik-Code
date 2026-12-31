//! Where the local AI layer keeps its files. Everything lives under the application's `data/` folder and every
//! path is derived from `AppPaths` (nothing is written to %APPDATA%, %TEMP% or the registry).
//!
//! ```text
//! data/tools/llama/<tag>/        pinned engine (llama-server.exe + DLLs)
//! data/models/                   downloaded GGUF files  (+ imported/, .verified/)
//! data/cache/downloads/          engine archive while downloading
//! data/cache/llama/              LLAMA_CACHE / TEMP of the server process
//! data/logs/llama-server.log     the server's output (overwritten at every start)
//! data/smartcomplete/            Layer 1 statistics (owned by the TypeScript side)
//! ```

use std::path::{Path, PathBuf};

use crate::paths::AppPaths;

#[derive(Debug, Clone)]
pub struct AiDirs {
    pub data: PathBuf,
    pub portable: bool,
    pub engine_root: PathBuf,
    pub models: PathBuf,
    pub downloads: PathBuf,
    pub llama_cache: PathBuf,
    pub logs: PathBuf,
}

impl AiDirs {
    pub fn from_paths(p: &AppPaths) -> Self {
        AiDirs {
            data: p.data_dir.clone(),
            portable: p.portable,
            engine_root: p.tools_dir.join("llama"),
            models: p.data_dir.join("models"),
            downloads: p.cache_dir.join("downloads"),
            llama_cache: p.cache_dir.join("llama"),
            logs: p.logs_dir.clone(),
        }
    }

    pub fn imported(&self) -> PathBuf {
        self.models.join("imported")
    }

    pub fn verified(&self) -> PathBuf {
        self.models.join(".verified")
    }

    pub fn server_log(&self) -> PathBuf {
        self.logs.join("llama-server.log")
    }

    pub fn xray_root(&self) -> PathBuf {
        self.data.join("tools").join("xray")
    }

    pub fn xray_cache(&self) -> PathBuf {
        self.data.join("cache").join("xray")
    }

    pub fn secrets(&self) -> PathBuf {
        self.data.join("secrets")
    }

    /// `Err` with the reason when downloading / running the engine is not allowed.
    pub fn gate(&self) -> Result<(), String> {
        if !self.portable {
            return Err("Local AI is disabled because the application folder is not writable, so data lives in the fallback folder (%APPDATA%). Move Kekenik Code to a folder you can write to (for example next to your projects) so that models stay inside the program folder.".into());
        }
        Ok(())
    }

    /// Resolves a model reference (`name.gguf` or `imported/name.gguf`) to a file inside `models/`, refusing
    /// anything that could point elsewhere.
    pub fn resolve_model(&self, rel: &str) -> Result<PathBuf, String> {
        let rel_path = super::zipsafe::safe_relative(rel).map_err(|e| format!("invalid model reference: {e}"))?;
        let p = self.models.join(&rel_path);
        let lower = rel.to_ascii_lowercase();
        if !lower.ends_with(".gguf") {
            return Err(format!("{rel:?} is not a .gguf file"));
        }
        if !p.is_file() {
            return Err(format!("The model file {rel:?} is not in the models folder. Download or import it first."));
        }
        Ok(p)
    }

    pub fn ensure_dirs(&self) -> Result<(), String> {
        for d in [&self.engine_root, &self.models, &self.downloads, &self.llama_cache, &self.logs] {
            std::fs::create_dir_all(d).map_err(|e| format!("cannot create {}: {e}", d.display()))?;
        }
        Ok(())
    }
}

/// True when `child` is inside `parent` (lexically; both must be absolute / canonical by the caller).
pub fn is_inside(child: &Path, parent: &Path) -> bool {
    child.starts_with(parent)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn dirs(portable: bool, tag: &str) -> (AiDirs, PathBuf) {
        let root = std::env::temp_dir().join(format!("kk-ai-dirs-{}-{tag}-{portable}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let d = AiDirs {
            data: root.clone(),
            portable,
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
    fn everything_stays_under_data() {
        let (d, root) = dirs(true, "under");
        for p in [&d.engine_root, &d.models, &d.downloads, &d.llama_cache, &d.logs, &d.imported(), &d.verified()] {
            assert!(is_inside(p, &root), "{p:?}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn not_portable_disables_the_engine_with_a_reason() {
        let (d, root) = dirs(false, "gate");
        assert!(d.gate().unwrap_err().contains("not writable"));
        let (ok, root2) = dirs(true, "gate");
        assert!(ok.gate().is_ok());
        let _ = std::fs::remove_dir_all(&root2);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn model_references_cannot_escape() {
        let (d, root) = dirs(true, "resolve");
        std::fs::write(d.models.join("a.gguf"), b"x").unwrap();
        assert!(d.resolve_model("a.gguf").is_ok());
        assert!(d.resolve_model("../a.gguf").is_err());
        assert!(d.resolve_model("C:\\x\\a.gguf").is_err());
        assert!(d.resolve_model("/etc/passwd.gguf").is_err());
        assert!(d.resolve_model("a.txt").is_err());
        assert!(d.resolve_model("missing.gguf").unwrap_err().contains("not in the models folder"));
        let _ = std::fs::remove_dir_all(&root);
    }
}
