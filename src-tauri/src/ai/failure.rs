//! Turns "the server did not come up" into a message a person can act on.

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Failure {
    /// missing-dll | cpu-unsupported | out-of-memory | bad-model | port-in-use | crashed | unknown
    pub kind: &'static str,
    pub message: String,
    /// Retrying cannot help (the next attempt would fail the same way).
    pub permanent: bool,
}

const STATUS_DLL_NOT_FOUND: u32 = 0xC000_0135;
const STATUS_ENTRYPOINT_NOT_FOUND: u32 = 0xC000_0139;
const STATUS_ILLEGAL_INSTRUCTION: u32 = 0xC000_001D;
const STATUS_NO_MEMORY: u32 = 0xC000_0017;
const STATUS_HEAP_CORRUPTION: u32 = 0xC000_0374;
const STATUS_INVALID_IMAGE_FORMAT: u32 = 0xC000_007B;

/// `exit_code` as reported by the OS (Windows NTSTATUS values appear as negative `i32`), `log_tail` the last
/// part of the server's log.
pub fn classify(exit_code: Option<i32>, log_tail: &str) -> Failure {
    let code = exit_code.map(|c| c as u32);
    let log = log_tail.to_ascii_lowercase();
    let f = |kind, message: &str, permanent| Failure { kind, message: message.to_string(), permanent };
    match code {
        Some(STATUS_DLL_NOT_FOUND) | Some(STATUS_ENTRYPOINT_NOT_FOUND) => {
            return f(
                "missing-dll",
                "The model engine could not start because a required DLL is missing (for example the Microsoft Visual C++ runtime). Reinstall the engine; if it still fails install the \"Microsoft Visual C++ Redistributable 2015-2022 (x64)\".",
                true,
            )
        }
        Some(STATUS_INVALID_IMAGE_FORMAT) => {
            return f("missing-dll", "The model engine files do not match this system (bad image format). Reinstall the engine; it needs 64-bit Windows 10 or newer.", true)
        }
        Some(STATUS_ILLEGAL_INSTRUCTION) => {
            return f("cpu-unsupported", "This processor does not support the instructions the model engine needs (it requires at least SSE4.2). Local completion is not available on this PC.", true)
        }
        Some(STATUS_NO_MEMORY) | Some(STATUS_HEAP_CORRUPTION) => {
            return f("out-of-memory", "The model engine ran out of memory. Close other programs, choose a smaller model or lower the context size.", true)
        }
        _ => {}
    }
    if log.contains("failed to load model") || log.contains("invalid magic") || log.contains("not a gguf") || log.contains("gguf_init_from_file") || log.contains("error loading model") || log.contains("unsupported model") {
        if log.contains("out of memory") || log.contains("unable to allocate") || log.contains("failed to allocate") {
            return f("out-of-memory", "There is not enough free memory to load this model. Close other programs, choose a smaller model or lower the context size.", true);
        }
        return f("bad-model", "The model file could not be loaded: it is corrupt, incomplete or not a supported GGUF. Download it again or choose another model.", true);
    }
    if log.contains("bad_alloc") || log.contains("out of memory") || log.contains("unable to allocate") || log.contains("failed to allocate") || log.contains("ggml_aligned_malloc") {
        return f("out-of-memory", "There is not enough free memory to load this model. Close other programs, choose a smaller model or lower the context size.", true);
    }
    if log.contains("address already in use") || log.contains("couldn't bind") || log.contains("could not bind") || log.contains("failed to bind") {
        return f("port-in-use", "The local port chosen for the model server was taken by another program. Trying another one.", false);
    }
    match code {
        Some(c) => Failure { kind: "crashed", message: format!("The model engine stopped unexpectedly (exit code 0x{c:08X}). See data/logs/llama-server.log for details."), permanent: false },
        None => Failure { kind: "unknown", message: "The model engine stopped without a reason. See data/logs/llama-server.log for details.".into(), permanent: false },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_status_codes() {
        let f = classify(Some(0xC000_0135u32 as i32), "");
        assert_eq!(f.kind, "missing-dll");
        assert!(f.permanent);
        assert_eq!(classify(Some(0xC000_001Du32 as i32), "").kind, "cpu-unsupported");
        assert_eq!(classify(Some(0xC000_0017u32 as i32), "").kind, "out-of-memory");
        assert_eq!(classify(Some(0xC000_007Bu32 as i32), "").kind, "missing-dll");
    }

    #[test]
    fn log_patterns() {
        assert_eq!(classify(Some(1), "gguf_init_from_file: invalid magic characters 'xxxx'\nerror loading model").kind, "bad-model");
        assert_eq!(classify(Some(1), "llama_model_load: error loading model: unable to allocate CPU buffer").kind, "out-of-memory");
        assert_eq!(classify(Some(3), "terminate called after throwing an instance of 'std::bad_alloc'").kind, "out-of-memory");
        let p = classify(Some(1), "couldn't bind HTTP server socket, hostname: 127.0.0.1, port: 5");
        assert_eq!(p.kind, "port-in-use");
        assert!(!p.permanent);
    }

    #[test]
    fn unknown_failures_are_retriable_and_mention_the_log() {
        let f = classify(Some(2), "nothing useful");
        assert_eq!(f.kind, "crashed");
        assert!(!f.permanent);
        assert!(f.message.contains("llama-server.log"));
        assert_eq!(classify(None, "").kind, "unknown");
    }
}
