//! Where a path named by a model really is: symbolic links and junctions are followed, so the chat tools cannot be led
//! out of the open folder. The webview already has file access; this is the check behind the model's requests.

use std::fs;
use std::path::{Component, Path, PathBuf};

/// The location of `relative` under `root` after following links, as a `/` separated path relative to the real root.
/// `None` = it is (or may be) outside. Parts that do not exist yet are kept as written.
pub fn resolve(root: &Path, relative: &str) -> Option<String> {
    let root = fs::canonicalize(root).ok()?;
    let mut current = root.clone();
    let mut missing: Vec<PathBuf> = Vec::new();
    for part in Path::new(relative).components() {
        let name = match part {
            Component::Normal(n) => n,
            Component::CurDir => continue,
            _ => return None,
        };
        if !missing.is_empty() {
            missing.push(PathBuf::from(name));
            continue;
        }
        let next = current.join(name);
        match fs::symlink_metadata(&next) {
            // A dangling or unreadable link cannot be verified: refused by the `?`.
            Ok(_) => current = fs::canonicalize(&next).ok()?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => missing.push(PathBuf::from(name)),
            Err(_) => return None,
        }
        if !current.starts_with(&root) {
            return None;
        }
    }
    let mut full = current;
    for name in missing {
        full.push(name);
    }
    let rest = full.strip_prefix(&root).ok()?;
    let parts: Vec<String> = rest.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    Some(parts.join("/"))
}

#[tauri::command]
pub async fn ai_workspace_resolve(root: String, path: String) -> Result<Option<String>, String> {
    Ok(resolve(Path::new(&root), &path))
}

#[cfg(test)]
mod tests {
    use super::resolve;
    use std::fs;

    fn temp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("kk-ws-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("root/src")).unwrap();
        fs::create_dir_all(dir.join("outside")).unwrap();
        dir
    }

    #[test]
    fn stays_inside() {
        let dir = temp("inside");
        let root = dir.join("root");
        assert_eq!(resolve(&root, "src/New.cs").as_deref(), Some("src/New.cs"));
        assert_eq!(resolve(&root, "a/b/c.cs").as_deref(), Some("a/b/c.cs"));
        assert_eq!(resolve(&root, "../outside/x"), None);
        assert_eq!(resolve(&root, "src/../../outside/x"), None);
        let _ = fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn links_out_are_refused() {
        let dir = temp("links");
        let root = dir.join("root");
        std::os::unix::fs::symlink(dir.join("outside"), root.join("out")).unwrap();
        std::os::unix::fs::symlink(dir.join("nowhere"), root.join("dangling")).unwrap();
        std::os::unix::fs::symlink(root.join("src"), root.join("alias")).unwrap();
        assert_eq!(resolve(&root, "out/x.cs"), None);
        assert_eq!(resolve(&root, "dangling"), None);
        assert_eq!(resolve(&root, "alias/x.cs").as_deref(), Some("src/x.cs"));
        let _ = fs::remove_dir_all(dir);
    }
}
