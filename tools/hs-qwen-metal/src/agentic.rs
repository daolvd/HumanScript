//! General-Purpose & Agentic Layer for Qwen 3.5 on Apple Metal:
//! - Base-model sampling (`temperature`, `top_k`, `top_p`, `min_p`, `repetition_penalty`,
//!   `presence_penalty`, `frequency_penalty`, `seed`) over GPU Top-64 exact candidates.
//! - Official Qwen 3.5 multi-turn ChatML + `<tools>` / `<tool_call>` / `<tool_response>` template & parser.
//! - Zero-dependency OpenAI-compatible `/v1/chat/completions` HTTP/1.1 + SSE streaming server.
//! - Interactive multi-turn terminal chat REPL with instant LCP Turn-Tree checkpoint reuse.

use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const MAX_HTTP_BODY_BYTES: usize = 16 * 1024 * 1024;
const MAX_HTTP_HEADERS: usize = 128;
const MAX_HTTP_HEADER_BYTES: usize = 64 * 1024;
const HTTP_READ_TIMEOUT_SECS: u64 = 30;

#[derive(Clone, Copy, Debug, PartialEq, Eq, clap::ValueEnum, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VocabMode {
    /// Automatically uses fast active vocab (142.5K) for pure ASCII/Vietnamese prompts and
    /// upgrades seamlessly to full 248,320 base-model tied embeddings whenever any non-ASCII/VI
    /// token (CJK, Emoji, Math, Cyrillic, Arabic, etc.) appears.
    Auto,
    /// Always run the full 248,320-token tied LM head (`cpu_embed.embed_full` zero-copy UMA)
    /// for 100.0% base-model token parity across every language & symbol.
    Full,
    /// Always use the packed active vocabulary slice (`142.5K` or `48K`).
    Active,
}

#[derive(Clone, Copy, Debug)]
pub struct SamplingParams {
    pub temperature: f32,
    pub top_p: f32,
    pub top_k: usize,
    pub min_p: f32,
    pub repetition_penalty: f32,
    pub presence_penalty: f32,
    pub frequency_penalty: f32,
    pub seed: u64,
}

impl Default for SamplingParams {
    fn default() -> Self {
        Self {
            temperature: 0.0,
            top_p: 1.0,
            top_k: 0,
            min_p: 0.0,
            repetition_penalty: 1.0,
            presence_penalty: 0.0,
            frequency_penalty: 0.0,
            seed: 0x9e37_79b9_7f4a_7c15,
        }
    }
}

impl SamplingParams {
    #[inline]
    pub fn is_greedy(&self) -> bool {
        self.temperature <= 1e-5 || self.top_k == 1
    }

    #[inline]
    pub fn has_penalties(&self) -> bool {
        (self.repetition_penalty - 1.0).abs() > 1e-5
            || self.presence_penalty.abs() > 1e-5
            || self.frequency_penalty.abs() > 1e-5
    }
}

/// Compact SplitMix64 / Xorshift64* PRNG (zero external crate bloat, deterministic with `seed`).
#[derive(Clone, Debug)]
pub struct FastRng {
    state: u64,
}

impl FastRng {
    pub fn new(seed: u64) -> Self {
        let s = if seed == 0 {
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos() as u64)
                .unwrap_or(0x853c_49e6_748f_ea9b)
                ^ 0x9e37_79b9_7f4a_7c15
        } else {
            seed
        };
        Self { state: s }
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        let mut x = self.state;
        x = x.wrapping_add(0x9e37_79b9_7f4a_7c15);
        self.state = x;
        let mut z = x;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        z ^ (z >> 31)
    }

    #[inline]
    pub fn next_f32(&mut self) -> f32 {
        ((self.next_u64() >> 40) as f32) * (1.0 / ((1u32 << 24) as f32))
    }
}

/// Samples 1 token from GPU-sorted descending Top-K `(logit, token_id)` pairs (`K <= 64`).
pub fn sample_from_sorted_topk(
    vals: &[f32],
    toks: &[u32],
    params: &SamplingParams,
    rng: &mut FastRng,
) -> u32 {
    let n = vals.len().min(toks.len());
    if n == 0 {
        return 0;
    }
    if params.is_greedy() {
        return toks[0];
    }

    let k_cap = if params.top_k > 0 {
        params.top_k.min(n)
    } else {
        n
    };
    let inv_temp = 1.0 / params.temperature.max(1e-4);
    let max_logit = vals[0];

    let mut probs = [0.0f32; 64];
    let mut sum = 0.0f32;
    for i in 0..k_cap {
        if vals[i] <= -1e20 {
            break;
        }
        let p = ((vals[i] - max_logit) * inv_temp).exp();
        probs[i] = p;
        sum += p;
    }
    if sum <= 0.0 {
        return toks[0];
    }

    // Normalize & apply `min_p` + `top_p` (nucleus) filtering
    let max_prob = probs[0] / sum;
    let min_p_thresh = if params.min_p > 0.0 {
        params.min_p * max_prob
    } else {
        0.0
    };
    let top_p_lim = if params.top_p > 0.0 && params.top_p < 1.0 {
        params.top_p
    } else {
        1.0
    };

    let mut kept = 0usize;
    let mut cum_norm = 0.0f32;
    let mut kept_sum = 0.0f32;
    for &p in probs.iter().take(k_cap) {
        if p <= 0.0 {
            break;
        }
        let p_norm = p / sum;
        if kept > 0 && p_norm < min_p_thresh {
            break;
        }
        kept_sum += p;
        kept += 1;
        cum_norm += p_norm;
        if cum_norm >= top_p_lim {
            break;
        }
    }
    let eff = kept.max(1);
    let r = rng.next_f32() * kept_sum;
    let mut acc = 0.0f32;
    for i in 0..eff {
        acc += probs[i];
        if r <= acc {
            return toks[i];
        }
    }
    toks[eff - 1]
}

// ============================================================================
// Official Qwen 3.5 Multi-Turn ChatML & Tool-Calling Data Structures
// ============================================================================

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ToolFunctionCall {
    pub name: String,
    /// OpenAI uses a JSON string for `arguments`, while some clients pass a JSON object; support both!
    pub arguments: Value,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ToolCallItem {
    #[serde(default)]
    pub id: String,
    #[serde(default = "default_tool_type")]
    #[serde(rename = "type")]
    pub kind: String,
    pub function: ToolFunctionCall,
}

fn default_tool_type() -> String {
    "function".to_string()
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    #[serde(default)]
    pub content: Option<Value>,
    #[serde(default)]
    pub reasoning_content: Option<String>,
    #[serde(default)]
    pub tool_calls: Option<Vec<ToolCallItem>>,
    #[serde(default)]
    pub tool_call_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

impl ChatMessage {
    pub fn content_text(&self) -> String {
        match &self.content {
            None | Some(Value::Null) => String::new(),
            Some(Value::String(s)) => s.clone(),
            Some(Value::Array(arr)) => {
                let mut out = String::new();
                for part in arr {
                    if let Some(t) = part.get("text").and_then(Value::as_str) {
                        out.push_str(t);
                    } else if let Some(s) = part.as_str() {
                        out.push_str(s);
                    }
                }
                out
            }
            Some(other) => other.to_string(),
        }
    }
}

/// Renders multi-turn `messages` + optional `tools` into Qwen 3.5's exact ChatML prompt string.
pub fn format_qwen35_chatml(
    messages: &[ChatMessage],
    tools: Option<&[Value]>,
    enable_thinking: bool,
    assistant_prefix: &str,
) -> String {
    let mut out = String::with_capacity(1024);
    let has_tools = tools.map(|t| !t.is_empty()).unwrap_or(false);

    // 1. System block (+ official Qwen 3.5 `<tools>` injection if tools are provided)
    let first_is_system = messages
        .first()
        .map(|m| m.role == "system" || m.role == "developer")
        .unwrap_or(false);

    if first_is_system || has_tools {
        out.push_str("<|im_start|>system\n");
        if first_is_system {
            out.push_str(&messages[0].content_text());
        }
        if has_tools {
            if first_is_system && !out.ends_with('\n') {
                out.push_str("\n\n");
            }
            out.push_str("# Tools\n\nYou may call one or more functions to assist with the user query.\n\nYou are provided with function signatures within <tools></tools> XML tags:\n<tools>");
            for tool in tools.unwrap_or(&[]) {
                out.push('\n');
                out.push_str(&serde_json::to_string(tool).unwrap_or_default());
            }
            out.push_str("\n</tools>\n\nFor each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:\n<tool_call>\n{\"name\": <function-name>, \"arguments\": <args-json-object>}\n</tool_call>");
        }
        out.push_str("<|im_end|>\n");
    }

    // Find last user query index so historical `<think>` blocks prior to the last user turn are stripped
    // exactly as in Qwen 3.5's official Jinja template (saving context tokens while keeping active turn thoughts!).
    let start_idx = usize::from(first_is_system);
    let mut last_query_idx = start_idx;
    for (idx, m) in messages.iter().enumerate().skip(start_idx) {
        if m.role == "user" {
            last_query_idx = idx;
        }
    }

    let mut i = start_idx;
    while i < messages.len() {
        let m = &messages[i];
        match m.role.as_str() {
            "system" | "developer" => {
                out.push_str("<|im_start|>system\n");
                out.push_str(&m.content_text());
                out.push_str("<|im_end|>\n");
                i += 1;
            }
            "user" => {
                out.push_str("<|im_start|>user\n");
                out.push_str(&m.content_text());
                out.push_str("<|im_end|>\n");
                i += 1;
            }
            "assistant" => {
                out.push_str("<|im_start|>assistant\n");
                let raw_content = m.content_text();
                let (inline_think, clean_body) = split_think_block(&raw_content);
                let reasoning = m
                    .reasoning_content
                    .as_deref()
                    .filter(|s| !s.is_empty())
                    .or(inline_think);

                if i > last_query_idx {
                    if let Some(r) = reasoning {
                        out.push_str("<think>\n");
                        out.push_str(r.trim());
                        out.push_str("\n</think>\n\n");
                    }
                }
                out.push_str(clean_body);

                if let Some(tcs) = &m.tool_calls {
                    for (tc_idx, tc) in tcs.iter().enumerate() {
                        if (!clean_body.is_empty() || tc_idx > 0) && !out.ends_with('\n') {
                            out.push('\n');
                        }
                        let args_val: Value = match &tc.function.arguments {
                            Value::String(s) => {
                                serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.clone()))
                            }
                            other => other.clone(),
                        };
                        let payload = json!({
                            "name": tc.function.name,
                            "arguments": args_val,
                        });
                        out.push_str("<tool_call>\n");
                        out.push_str(&serde_json::to_string(&payload).unwrap_or_default());
                        out.push_str("\n</tool_call>");
                    }
                }
                out.push_str("<|im_end|>\n");
                i += 1;
            }
            "tool" => {
                // Group consecutive tool responses into a single `<|im_start|>user` block per Qwen 3.5 template
                out.push_str("<|im_start|>user");
                while i < messages.len() && messages[i].role == "tool" {
                    out.push_str("\n<tool_response>\n");
                    out.push_str(&messages[i].content_text());
                    out.push_str("\n</tool_response>");
                    i += 1;
                }
                out.push_str("<|im_end|>\n");
            }
            other => {
                out.push_str("<|im_start|>");
                out.push_str(other);
                out.push('\n');
                out.push_str(&m.content_text());
                out.push_str("<|im_end|>\n");
                i += 1;
            }
        }
    }

    out.push_str("<|im_start|>assistant\n");
    if enable_thinking {
        out.push_str("<think>\n");
    } else {
        out.push_str("<think>\n\n</think>\n\n");
    }
    out.push_str(assistant_prefix);
    out
}

fn split_think_block(s: &str) -> (Option<&str>, &str) {
    if let Some(rest) = s.strip_prefix("<think>") {
        if let Some(end) = rest.find("</think>") {
            let thought = rest[..end].trim();
            let after = rest[end + "</think>".len()..].trim_start_matches(['\r', '\n']);
            return (Some(thought), after);
        }
    }
    (None, s)
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ParsedAssistantOutput {
    pub reasoning_content: Option<String>,
    pub content: Option<String>,
    pub tool_calls: Vec<ToolCallItem>,
}

/// Parses raw generated assistant text (given `enable_thinking`) into structured
/// `reasoning_content`, visible `content`, and OpenAI-formatted `tool_calls`.
pub fn parse_qwen35_assistant_output(raw: &str, enable_thinking: bool) -> ParsedAssistantOutput {
    let (reasoning_content, remainder) = if enable_thinking {
        if let Some(close_idx) = raw.find("</think>") {
            let thought = raw[..close_idx]
                .strip_prefix("<think>")
                .unwrap_or(&raw[..close_idx])
                .trim()
                .to_string();
            let after = &raw[close_idx + "</think>".len()..];
            (
                if thought.is_empty() {
                    None
                } else {
                    Some(thought)
                },
                after,
            )
        } else {
            // Unclosed `<think>` (hit max_tokens inside thought)
            let thought = raw.strip_prefix("<think>").unwrap_or(raw).trim().to_string();
            return ParsedAssistantOutput {
                reasoning_content: if thought.is_empty() {
                    None
                } else {
                    Some(thought)
                },
                content: None,
                tool_calls: Vec::new(),
            };
        }
    } else if let (Some(th), after) = split_think_block(raw) {
        (
            if th.is_empty() {
                None
            } else {
                Some(th.to_string())
            },
            after,
        )
    } else {
        (None, raw)
    };

    let mut visible = String::new();
    let mut tool_calls = Vec::new();
    let mut cur = remainder;

    while let Some(open_pos) = cur.find("<tool_call>") {
        visible.push_str(&cur[..open_pos]);
        let after_open = &cur[open_pos + "<tool_call>".len()..];
        if let Some(close_pos) = after_open.find("</tool_call>") {
            let body = after_open[..close_pos].trim();
            if let Some(tc) = parse_single_tool_call_json(body, tool_calls.len()) {
                tool_calls.push(tc);
            }
            cur = &after_open[close_pos + "</tool_call>".len()..];
        } else {
            // Unclosed tool_call tail
            let body = after_open.trim();
            if let Some(tc) = parse_single_tool_call_json(body, tool_calls.len()) {
                tool_calls.push(tc);
            }
            cur = "";
            break;
        }
    }
    visible.push_str(cur);
    let trimmed = visible.trim().to_string();

    ParsedAssistantOutput {
        reasoning_content,
        content: if trimmed.is_empty() && !tool_calls.is_empty() {
            None
        } else {
            Some(trimmed)
        },
        tool_calls,
    }
}

fn parse_single_tool_call_json(body: &str, idx: usize) -> Option<ToolCallItem> {
    let val: Value = serde_json::from_str(body).ok()?;
    let name = val.get("name")?.as_str()?.to_string();
    let args = val.get("arguments").cloned().unwrap_or_else(|| json!({}));
    let args_str = match args {
        Value::String(s) => s,
        other => serde_json::to_string(&other).unwrap_or_else(|_| "{}".to_string()),
    };
    Some(ToolCallItem {
        id: format!("call_qwen35_{idx}"),
        kind: "function".to_string(),
        function: ToolFunctionCall {
            name,
            arguments: Value::String(args_str),
        },
    })
}

// ============================================================================
// OpenAI-Compatible `/v1/chat/completions` HTTP/1.1 + SSE Server
// ============================================================================

#[derive(Deserialize)]
pub struct ChatTemplateKwargs {
    pub enable_thinking: Option<bool>,
}

#[derive(Deserialize)]
pub struct OpenAiChatRequest {
    #[serde(default)]
    pub model: Option<String>,
    pub messages: Vec<ChatMessage>,
    #[serde(default)]
    pub tools: Option<Vec<Value>>,
    #[serde(default)]
    pub temperature: Option<f32>,
    #[serde(default)]
    pub top_p: Option<f32>,
    #[serde(default)]
    pub top_k: Option<usize>,
    #[serde(default)]
    pub min_p: Option<f32>,
    #[serde(default)]
    pub repetition_penalty: Option<f32>,
    #[serde(default)]
    pub presence_penalty: Option<f32>,
    #[serde(default)]
    pub frequency_penalty: Option<f32>,
    #[serde(default)]
    pub max_tokens: Option<usize>,
    #[serde(default)]
    pub max_completion_tokens: Option<usize>,
    #[serde(default)]
    pub stop: Option<Value>,
    #[serde(default)]
    pub seed: Option<u64>,
    #[serde(default)]
    pub stream: Option<bool>,
    #[serde(default)]
    pub enable_thinking: Option<bool>,
    #[serde(default)]
    pub chat_template_kwargs: Option<ChatTemplateKwargs>,
    #[serde(default)]
    pub assistant_prefix: Option<String>,
    #[serde(default)]
    pub vocab_mode: Option<VocabMode>,
    #[serde(default)]
    pub context_cache_path: Option<PathBuf>,
}

impl OpenAiChatRequest {
    pub fn sampling_params(&self, default_temp: f32) -> SamplingParams {
        let temp = self.temperature.unwrap_or(default_temp);
        SamplingParams {
            temperature: temp,
            top_p: self.top_p.unwrap_or(if temp > 1e-5 { 0.95 } else { 1.0 }),
            top_k: self.top_k.unwrap_or(if temp > 1e-5 { 20 } else { 0 }),
            min_p: self.min_p.unwrap_or(0.0),
            repetition_penalty: self.repetition_penalty.unwrap_or(1.0),
            presence_penalty: self.presence_penalty.unwrap_or(0.0),
            frequency_penalty: self.frequency_penalty.unwrap_or(0.0),
            seed: self.seed.unwrap_or(0),
        }
    }

    pub fn thinking_enabled(&self, default_think: bool) -> bool {
        self.enable_thinking
            .or_else(|| {
                self.chat_template_kwargs
                    .as_ref()
                    .and_then(|k| k.enable_thinking)
            })
            .unwrap_or(default_think)
    }

    pub fn stop_list(&self) -> Vec<String> {
        match &self.stop {
            None | Some(Value::Null) => Vec::new(),
            Some(Value::String(s)) => vec![s.clone()],
            Some(Value::Array(arr)) => arr
                .iter()
                .filter_map(Value::as_str)
                .map(String::from)
                .collect(),
            _ => Vec::new(),
        }
    }
}

pub struct RawHttpRequest {
    pub method: String,
    pub path: String,
    pub body: Vec<u8>,
}

#[derive(Debug)]
pub enum HttpReadError {
    PayloadTooLarge(usize),
    BadRequest(String),
    Io(std::io::Error),
}

impl std::fmt::Display for HttpReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::PayloadTooLarge(n) => write!(
                f,
                "request body size {n} bytes exceeds limit ({MAX_HTTP_BODY_BYTES} bytes)"
            ),
            Self::BadRequest(msg) => write!(f, "{msg}"),
            Self::Io(e) => write!(f, "{e}"),
        }
    }
}

impl From<std::io::Error> for HttpReadError {
    fn from(e: std::io::Error) -> Self {
        Self::Io(e)
    }
}

pub fn read_http_request(stream: &mut TcpStream) -> std::result::Result<Option<RawHttpRequest>, HttpReadError> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(HTTP_READ_TIMEOUT_SECS)));
    let mut reader = BufReader::new(stream);
    let mut req_line = String::new();
    let n = reader.read_line(&mut req_line)?;
    if n == 0 || req_line.trim().is_empty() {
        return Ok(None);
    }
    if req_line.len() > 8192 {
        return Err(HttpReadError::BadRequest("HTTP request line too long".into()));
    }
    let parts: Vec<&str> = req_line.split_whitespace().collect();
    if parts.len() < 2 {
        return Err(HttpReadError::BadRequest(format!(
            "malformed HTTP request line: {}",
            req_line.trim()
        )));
    }
    let method = parts[0].to_uppercase();
    let path = parts[1].to_string();

    let mut content_len: Option<usize> = None;
    let mut chunked = false;
    let mut header_count = 0usize;
    let mut header_bytes = 0usize;
    loop {
        let mut hdr = String::new();
        let read = reader.read_line(&mut hdr)?;
        if read == 0 || hdr == "\r\n" || hdr == "\n" {
            break;
        }
        header_count += 1;
        header_bytes += read;
        if header_count > MAX_HTTP_HEADERS || header_bytes > MAX_HTTP_HEADER_BYTES {
            return Err(HttpReadError::BadRequest("HTTP headers too large".into()));
        }
        if let Some((k, v)) = hdr.split_once(':') {
            let key = k.trim();
            let val = v.trim();
            if key.eq_ignore_ascii_case("content-length") {
                let parsed = val.parse::<usize>().map_err(|_| {
                    HttpReadError::BadRequest(format!("invalid Content-Length header: {val}"))
                })?;
                if parsed > MAX_HTTP_BODY_BYTES {
                    return Err(HttpReadError::PayloadTooLarge(parsed));
                }
                content_len = Some(parsed);
            } else if key.eq_ignore_ascii_case("transfer-encoding")
                && val.to_ascii_lowercase().contains("chunked")
            {
                chunked = true;
            }
        }
    }

    let body = if chunked {
        let mut out = Vec::new();
        loop {
            let mut size_line = String::new();
            let read = reader.read_line(&mut size_line)?;
            if read == 0 {
                return Err(HttpReadError::BadRequest("truncated chunked body".into()));
            }
            let size_hex = size_line.split(';').next().unwrap_or("").trim();
            let chunk_size = usize::from_str_radix(size_hex, 16).map_err(|_| {
                HttpReadError::BadRequest(format!("invalid chunk size: {size_hex}"))
            })?;
            if chunk_size == 0 {
                let mut trailer = String::new();
                let _ = reader.read_line(&mut trailer);
                break;
            }
            let new_len = out.len().saturating_add(chunk_size);
            if new_len > MAX_HTTP_BODY_BYTES {
                return Err(HttpReadError::PayloadTooLarge(new_len));
            }
            let start = out.len();
            out.resize(new_len, 0);
            reader.read_exact(&mut out[start..])?;
            let mut crlf = [0u8; 2];
            reader.read_exact(&mut crlf)?;
        }
        out
    } else if let Some(len) = content_len {
        let mut buf = vec![0u8; len];
        if len > 0 {
            reader.read_exact(&mut buf)?;
        }
        buf
    } else {
        Vec::new()
    };

    Ok(Some(RawHttpRequest { method, path, body }))
}

fn format_cors_headers(cors_origin: Option<&str>) -> String {
    match cors_origin.filter(|s| !s.is_empty()) {
        Some(origin) => format!(
            "Access-Control-Allow-Origin: {origin}\r\nAccess-Control-Allow-Headers: Content-Type, Authorization\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
        ),
        None => String::new(),
    }
}

pub fn write_http_json(
    stream: &mut TcpStream,
    status: &str,
    payload: &Value,
    cors_origin: Option<&str>,
) -> Result<()> {
    let body = serde_json::to_vec(payload)?;
    let cors = format_cors_headers(cors_origin);
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\n{cors}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    )?;
    stream.write_all(&body)?;
    stream.flush()?;
    Ok(())
}

pub fn write_sse_headers(stream: &mut TcpStream, cors_origin: Option<&str>) -> Result<()> {
    let cors = format_cors_headers(cors_origin);
    write!(
        stream,
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n{cors}Connection: close\r\n\r\n"
    )?;
    stream.flush()?;
    Ok(())
}

pub fn write_sse_event(stream: &mut TcpStream, payload: &Value) -> Result<()> {
    let s = serde_json::to_string(payload)?;
    write!(stream, "data: {s}\n\n")?;
    stream.flush()?;
    Ok(())
}

/// Validates an HTTP client's requested `context_cache_path` against an explicit server-configured
/// `allowed_root` directory to prevent arbitrary filesystem reads/writes via path traversal.
pub fn resolve_safe_cache_path(raw: &Path, allowed_root: Option<&Path>) -> Result<PathBuf> {
    let Some(root) = allowed_root else {
        bail!("context_cache_path is disabled on HTTP server (start server with --allow-cache-dir <dir>)");
    };
    if raw.components().any(|c| matches!(c, Component::ParentDir)) {
        bail!("context_cache_path must not contain '..' path traversal components");
    }
    let file_name = raw
        .file_name()
        .ok_or_else(|| anyhow::anyhow!("context_cache_path must specify a file name"))?;

    let canonical_root = std::fs::canonicalize(root)?;
    let candidate = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        canonical_root.join(raw)
    };
    let parent = candidate
        .parent()
        .ok_or_else(|| anyhow::anyhow!("context_cache_path has no parent directory"))?;
    let canonical_parent = std::fs::canonicalize(parent).map_err(|_| {
        anyhow::anyhow!("context_cache_path parent directory does not exist inside allowed cache dir")
    })?;
    if !canonical_parent.starts_with(&canonical_root) {
        bail!("context_cache_path escapes allowed cache directory");
    }
    let resolved = canonical_parent.join(file_name);
    if resolved.exists() {
        let meta = std::fs::symlink_metadata(&resolved)?;
        if meta.file_type().is_symlink() {
            bail!("context_cache_path must not target a symbolic link");
        }
        let canonical_file = std::fs::canonicalize(&resolved)?;
        if !canonical_file.starts_with(&canonical_root) {
            bail!("context_cache_path escapes allowed cache directory");
        }
    }
    Ok(resolved)
}

pub fn bind_server(host: &str, port: u16) -> Result<TcpListener> {
    let addr = format!("{host}:{port}");
    Ok(TcpListener::bind(&addr)?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_safe_cache_path_enforces_sandbox() {
        let root = std::env::temp_dir().join(format!("hs-qwen-sandbox-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();

        // Disabled when allowed_root is None
        assert!(resolve_safe_cache_path(Path::new("ctx.hskv"), None).is_err());
        // Traversal rejected
        assert!(resolve_safe_cache_path(Path::new("../escape.hskv"), Some(&root)).is_err());
        // External absolute path rejected
        assert!(resolve_safe_cache_path(Path::new("/etc/passwd"), Some(&root)).is_err());
        // Valid relative & in-root absolute paths accepted
        let ok_rel = resolve_safe_cache_path(Path::new("ctx.hskv"), Some(&root)).unwrap();
        assert!(ok_rel.starts_with(std::fs::canonicalize(&root).unwrap()));
        let ok_abs = resolve_safe_cache_path(&root.join("ctx2.hskv"), Some(&root)).unwrap();
        assert!(ok_abs.starts_with(std::fs::canonicalize(&root).unwrap()));

        let _ = std::fs::remove_dir_all(&root);
    }
}
