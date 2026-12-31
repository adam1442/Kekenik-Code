//! "Delete all AI data": chats, usage, provider and network settings, and every encrypted secret.
//! Downloaded engines, models and the Xray binary are not personal data and stay.

use std::path::Path;
use std::sync::Arc;

use tauri::State;

use super::commands::AiState;
use crate::util::blocking;

/// Paths below `data/`. `secrets` holds only AI keys and proxy servers.
static DIRS: [&[&str]; 3] = [&["ai", "chats"], &["ai", "usage"], &["secrets"]];
static FILES: [&[&str]; 4] = [&["ai", "providers.json"], &["ai", "providers.tmp"], &["ai", "network.json"], &["ai", "network.tmp"]];

/// Everything is attempted; the first failure is reported.
pub fn delete_all(data: &Path) -> Result<(), String> {
    let mut failed: Option<String> = None;
    let targets = DIRS.iter().map(|p| (p, true)).chain(FILES.iter().map(|p| (p, false)));
    for (parts, is_dir) in targets {
        let path = parts.iter().fold(data.to_path_buf(), |d, part| d.join(part));
        let done = if is_dir { std::fs::remove_dir_all(&path) } else { std::fs::remove_file(&path) };
        if let Err(e) = done {
            if e.kind() != std::io::ErrorKind::NotFound && failed.is_none() {
                failed = Some(format!("cannot delete {}: {e}", path.display()));
            }
        }
    }
    failed.map_or(Ok(()), Err)
}

#[tauri::command]
pub async fn ai_data_delete(state: State<'_, Arc<AiState>>) -> Result<(), String> {
    let st = state.inner().clone();
    blocking(move || {
        st.dirs().gate()?;
        // No request may go on with a key that is being deleted, and the proxy holds a server from the deleted list.
        st.cancel_jobs("http:");
        st.net.xray.stop();
        delete_all(&st.dirs().data)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn personal_data_goes_and_models_stay() {
        let d = std::env::temp_dir().join(format!("kk-ai-userdata-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        for dir in ["ai/chats/w", "ai/usage", "secrets", "models"] {
            std::fs::create_dir_all(d.join(dir)).unwrap();
        }
        for file in ["ai/chats/w/c.json", "ai/usage/state.json", "secrets/groq.key", "secrets/xray.bin", "ai/providers.json", "models/m.gguf"] {
            std::fs::write(d.join(file), b"x").unwrap();
        }
        delete_all(&d).unwrap();
        for gone in ["ai/chats", "ai/usage", "secrets", "ai/providers.json"] {
            assert!(!d.join(gone).exists(), "{gone}");
        }
        assert!(d.join("models/m.gguf").is_file());
        delete_all(&d).unwrap(); // nothing left is not an error
        let _ = std::fs::remove_dir_all(&d);
    }
}
