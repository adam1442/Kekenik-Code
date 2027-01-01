//! Request bodies and answer parsing for llama-server's `/infill` and `/completion` endpoints.
//! Pure functions (no I/O) so they are unit-tested; `server.rs`/`commands.rs` do the transport.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::manifest::FimTemplate;

#[derive(Deserialize, Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ExtraChunk {
    pub filename: String,
    pub text: String,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct InfillParams {
    pub prefix: String,
    pub suffix: String,
    #[serde(default = "default_max_tokens")]
    pub max_tokens: u32,
    #[serde(default)]
    pub temperature: f32,
    #[serde(default)]
    pub stop: Vec<String>,
    /// Related code from other files (llama.cpp `input_extra`).
    #[serde(default)]
    pub extra: Vec<ExtraChunk>,
}

fn default_max_tokens() -> u32 {
    64
}

const MAX_TOKENS_CAP: u32 = 512;

fn clamp_tokens(n: u32) -> u32 {
    n.clamp(1, MAX_TOKENS_CAP)
}

pub fn build_infill_body(p: &InfillParams, template_stop: &[String]) -> Value {
    let mut stop: Vec<String> = template_stop.to_vec();
    stop.extend(p.stop.iter().cloned());
    stop.truncate(16);
    let mut v = json!({
        "input_prefix": p.prefix,
        "input_suffix": p.suffix,
        "n_predict": clamp_tokens(p.max_tokens),
        "temperature": p.temperature.clamp(0.0, 1.5),
        "top_k": 40,
        "top_p": 0.95,
        "stream": true,
        "cache_prompt": true,
        "timings_per_token": true,
        "stop": stop,
    });
    if !p.extra.is_empty() {
        let extra: Vec<Value> = p.extra.iter().take(8).map(|c| json!({ "filename": c.filename, "text": c.text })).collect();
        v["input_extra"] = Value::Array(extra);
    }
    v
}

pub fn build_fim_prompt(t: &FimTemplate, prefix: &str, suffix: &str) -> String {
    format!("{}{}{}{}{}", t.prefix, prefix, t.suffix, suffix, t.middle)
}

/// Repository header and related code in front of the FIM prompt, in the same layout as llama.cpp's `format_prompt_infill` (b13806).
pub fn build_extra_prompt(t: &FimTemplate, extra: &[ExtraChunk]) -> String {
    let mut out = String::new();
    if let Some(repo) = &t.repo {
        out.push_str(repo);
        out.push_str("myproject\n");
    }
    for c in extra.iter().take(8) {
        match &t.file {
            Some(sep) => {
                out.push_str(sep);
                out.push_str(&c.filename);
                out.push('\n');
            }
            None => out.push_str("\n\n--- snippet ---\n\n"),
        }
        out.push_str(&c.text);
    }
    if let Some(sep) = &t.file {
        out.push_str(sep);
        out.push_str("filename\n");
    }
    out
}

pub fn build_completion_body(p: &InfillParams, t: &FimTemplate) -> Value {
    let mut stop: Vec<String> = t.stop.clone();
    stop.extend(p.stop.iter().cloned());
    stop.truncate(16);
    json!({
        "prompt": build_extra_prompt(t, &p.extra) + &build_fim_prompt(t, &p.prefix, &p.suffix),
        "n_predict": clamp_tokens(p.max_tokens),
        "temperature": p.temperature.clamp(0.0, 1.5),
        "top_k": 40,
        "top_p": 0.95,
        "stream": true,
        "cache_prompt": true,
        "timings_per_token": true,
        "stop": stop,
    })
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Piece {
    pub content: String,
    pub stop: bool,
    pub tokens_predicted: Option<u64>,
    pub tokens_evaluated: Option<u64>,
    pub error: Option<String>,
    /// Uncached prompt tokens and the milliseconds spent reading them (`timings`).
    pub prompt_n: Option<u64>,
    pub prompt_ms: Option<u64>,
}

/// One SSE `data:` payload (or a whole non-streamed answer) -> `Piece`.
pub fn parse_piece(payload: &str) -> Option<Piece> {
    let v: Value = serde_json::from_str(payload).ok()?;
    if let Some(e) = v.get("error") {
        let msg = e.get("message").and_then(Value::as_str).or_else(|| e.as_str()).unwrap_or("the model server reported an error");
        return Some(Piece { error: Some(msg.to_string()), stop: true, ..Piece::default() });
    }
    Some(Piece {
        content: v.get("content").and_then(Value::as_str).unwrap_or("").to_string(),
        stop: v.get("stop").and_then(Value::as_bool).unwrap_or(false),
        tokens_predicted: v.get("tokens_predicted").and_then(Value::as_u64),
        tokens_evaluated: v.get("tokens_evaluated").and_then(Value::as_u64),
        error: None,
        prompt_n: v.pointer("/timings/prompt_n").and_then(Value::as_u64),
        prompt_ms: v.pointer("/timings/prompt_ms").and_then(Value::as_f64).map(|ms| ms.round() as u64),
    })
}

/// True when the server answered `/infill` with "this model cannot do FIM" (as opposed to a transient error),
/// so the caller should retry through `/completion` with the catalog template.
pub fn infill_unsupported(status: u16, body: &str) -> bool {
    if status == 404 || status == 501 {
        return true;
    }
    if status == 400 || status == 500 {
        let b = body.to_ascii_lowercase();
        return b.contains("infill") || b.contains("fim") || b.contains("not supported");
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params() -> InfillParams {
        InfillParams { prefix: "int a = ".into(), suffix: ";".into(), max_tokens: 5000, temperature: 9.0, stop: vec!["\n\n".into()], extra: vec![] }
    }

    fn qwen() -> FimTemplate {
        FimTemplate { prefix: "<|fim_prefix|>".into(), suffix: "<|fim_suffix|>".into(), middle: "<|fim_middle|>".into(), stop: vec!["<|endoftext|>".into()], repo: Some("<|repo_name|>".into()), file: Some("<|file_sep|>".into()) }
    }

    #[test]
    fn infill_body_is_clamped_and_streaming() {
        let b = build_infill_body(&params(), &["<|endoftext|>".to_string()]);
        assert_eq!(b["n_predict"], 512);
        assert!(b["temperature"].as_f64().unwrap() <= 1.5);
        assert_eq!(b["stream"], true);
        assert_eq!(b["input_prefix"], "int a = ");
        assert_eq!(b["stop"], json!(["<|endoftext|>", "\n\n"]));
        assert!(b.get("input_extra").is_none());
    }

    #[test]
    fn extra_context_is_capped() {
        let mut p = params();
        p.extra = (0..20).map(|i| ExtraChunk { filename: format!("f{i}.cs"), text: "x".into() }).collect();
        assert_eq!(build_infill_body(&p, &[])["input_extra"].as_array().unwrap().len(), 8);
    }

    #[test]
    fn completion_prompt_uses_the_template() {
        let b = build_completion_body(&params(), &qwen());
        assert_eq!(b["prompt"], "<|repo_name|>myproject\n<|file_sep|>filename\n<|fim_prefix|>int a = <|fim_suffix|>;<|fim_middle|>");
        assert_eq!(b["stop"], json!(["<|endoftext|>", "\n\n"]));
    }

    #[test]
    fn related_code_precedes_the_fim_prompt_like_infill_does() {
        let mut p = params();
        p.extra = vec![ExtraChunk { filename: "A.cs".into(), text: "class A;\n".into() }];
        let b = build_completion_body(&p, &qwen());
        assert_eq!(b["prompt"], "<|repo_name|>myproject\n<|file_sep|>A.cs\nclass A;\n<|file_sep|>filename\n<|fim_prefix|>int a = <|fim_suffix|>;<|fim_middle|>");
    }

    #[test]
    fn pieces_and_errors_parse() {
        let p = parse_piece(r#"{"index":0,"content":" +","stop":false,"tokens_predicted":2}"#).unwrap();
        assert_eq!((p.content.as_str(), p.stop, p.tokens_predicted), (" +", false, Some(2)));
        let e = parse_piece(r#"{"error":{"message":"Loading model","code":503}}"#).unwrap();
        assert_eq!(e.error.as_deref(), Some("Loading model"));
        assert!(parse_piece("[DONE]").is_none());
        let t = parse_piece(r#"{"content":"a","timings":{"prompt_n":738,"prompt_ms":8479.84}}"#).unwrap();
        assert_eq!((t.prompt_n, t.prompt_ms), (Some(738), Some(8480)));
    }

    #[test]
    fn fallback_decision() {
        assert!(infill_unsupported(501, ""));
        assert!(infill_unsupported(400, r#"{"error":{"message":"model does not support infill (FIM tokens missing)"}}"#));
        assert!(!infill_unsupported(503, "Loading model"));
        assert!(!infill_unsupported(200, ""));
    }
}
