//! Chat transcripts of the AI panel: `data/ai/chats/<workspace key>/<chat id>.json`, written atomically.
//! The webview decides what a chat contains; this side only chooses the path (from validated ids) and does the I/O.
//! Contract: docs/ai-chat/HANDOFF.md.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use serde_json::{json, Value};
use tauri::State;

use super::commands::AiState;
use crate::util::{blocking, new_id};

const MAX_CHAT_BYTES: usize = 8 * 1024 * 1024;
/// Text of a chat handed to the webview for searching, in characters.
const MAX_SEARCH_CHARS: usize = 20_000;

type St<'a> = State<'a, Arc<AiState>>;

/// Stricter than `validate_id`: no dots, so `.` and `..` can never become a path component.
fn check(id: &str) -> Result<(), String> {
    let ok = !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_');
    if ok {
        Ok(())
    } else {
        Err(format!("EINVAL: ai_chat: invalid id {id:?}"))
    }
}

/// Everything is under `data/`; refused when `data/` is not inside the program folder.
fn folder(st: &AiState, workspace: &str) -> Result<PathBuf, String> {
    check(workspace)?;
    st.dirs().gate()?;
    Ok(st.dirs().data.join("ai").join("chats").join(workspace))
}

fn save(dir: &Path, id: &str, chat: &Value) -> Result<(), String> {
    check(id)?;
    if !chat.is_object() {
        return Err("EINVAL: ai_chat_save: the chat must be an object".to_string());
    }
    let bytes = serde_json::to_vec(chat).map_err(|e| format!("ai_chat_save: {e}"))?;
    if bytes.len() > MAX_CHAT_BYTES {
        return Err(format!("ai_chat_save: the chat is {} bytes, limit is {MAX_CHAT_BYTES}", bytes.len()));
    }
    fs::create_dir_all(dir).map_err(|e| format!("ai_chat_save: {e}"))?;
    let target = dir.join(format!("{id}.json"));
    let tmp = dir.join(format!("{id}.{}.tmp", new_id("w")));
    let written = (|| {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(&bytes)?;
        f.sync_all()?;
        drop(f);
        fs::rename(&tmp, &target)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written.map_err(|e| format!("ai_chat_save: cannot write {}: {e}", target.display()))
}

fn load(dir: &Path, id: &str) -> Result<Option<Value>, String> {
    check(id)?;
    let path = dir.join(format!("{id}.json"));
    match fs::metadata(&path) {
        Ok(m) if m.len() > MAX_CHAT_BYTES as u64 => return Err("ai_chat_load: the file is too large".to_string()),
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("ai_chat_load: {e}")),
    }
    let bytes = fs::read(&path).map_err(|e| format!("ai_chat_load: {e}"))?;
    serde_json::from_slice(&bytes).map(Some).map_err(|e| format!("ai_chat_load: {} is damaged: {e}", path.display()))
}

fn summary(id: &str, chat: &Value) -> Value {
    let mut text = String::new();
    let mut left = MAX_SEARCH_CHARS;
    for m in chat.get("messages").and_then(Value::as_array).into_iter().flatten() {
        if left == 0 {
            break;
        }
        for c in m.get("content").and_then(Value::as_str).unwrap_or("").chars().take(left) {
            text.push(c);
            left -= 1;
        }
        text.push('\n');
    }
    json!({
        "id": id,
        "title": chat.get("title").and_then(Value::as_str).unwrap_or(""),
        "updatedAt": chat.get("updatedAt").and_then(Value::as_u64).unwrap_or(0),
        "text": text,
    })
}

/// A damaged or foreign file is skipped (and left on disk), never fatal.
fn list(dir: &Path) -> Result<Vec<Value>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(e) => e,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(e) => return Err(format!("ai_chat_list: {e}")),
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().and_then(|n| n.strip_suffix(".json")) else { continue };
        if let Ok(Some(chat)) = load(dir, id) {
            out.push(summary(id, &chat));
        }
    }
    Ok(out)
}

fn delete(dir: &Path, id: &str) -> Result<(), String> {
    check(id)?;
    match fs::remove_file(dir.join(format!("{id}.json"))) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("ai_chat_delete: {e}")),
    }
}

#[tauri::command]
pub async fn ai_chat_list(state: St<'_>, workspace: String) -> Result<Vec<Value>, String> {
    let dir = folder(&state, &workspace)?;
    blocking(move || list(&dir)).await
}

#[tauri::command]
pub async fn ai_chat_load(state: St<'_>, workspace: String, id: String) -> Result<Option<Value>, String> {
    let dir = folder(&state, &workspace)?;
    blocking(move || load(&dir, &id)).await
}

#[tauri::command]
pub async fn ai_chat_save(state: St<'_>, workspace: String, id: String, chat: Value) -> Result<(), String> {
    let dir = folder(&state, &workspace)?;
    blocking(move || save(&dir, &id, &chat)).await
}

#[tauri::command]
pub async fn ai_chat_delete(state: St<'_>, workspace: String, id: String) -> Result<(), String> {
    let dir = folder(&state, &workspace)?;
    blocking(move || delete(&dir, &id)).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> PathBuf {
        std::env::temp_dir().join(format!("kk-chats-{}", new_id("t")))
    }

    #[test]
    fn saves_lists_loads_and_deletes() {
        let dir = temp();
        let chat = json!({ "title": "سلام", "updatedAt": 5, "messages": [{ "content": "متن فارسی" }] });
        save(&dir, "c1", &chat).unwrap();
        save(&dir, "c1", &chat).unwrap();
        assert_eq!(load(&dir, "c1").unwrap(), Some(chat));
        fs::write(dir.join("broken.json"), b"{").unwrap();
        let all = list(&dir).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[0]["text"], "متن فارسی\n");
        delete(&dir, "c1").unwrap();
        delete(&dir, "c1").unwrap();
        assert_eq!(load(&dir, "c1").unwrap(), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_ids_that_could_leave_the_folder() {
        for bad in ["", ".", "..", "a/b", "a\\b", "c:x", "a.json"] {
            assert!(check(bad).is_err(), "{bad}");
        }
    }
}
