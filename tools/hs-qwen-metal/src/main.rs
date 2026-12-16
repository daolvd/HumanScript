mod agentic;
mod engine;
mod format;
mod gguf;
mod layer_ring;
mod lora;
mod memory;
mod metal;
mod neon_simd;
mod pack;
mod paged_kv;
mod speculative;
mod vision;
mod vocab;

use crate::agentic::{
    ChatMessage, HttpReadError, OpenAiChatRequest, SamplingParams, ToolCallItem, VocabMode,
    bind_server, parse_qwen35_assistant_output, read_http_request, resolve_safe_cache_path,
    write_http_json, write_sse_event, write_sse_headers,
};
use crate::engine::Qwen35MetalEngine;
use crate::layer_ring::LayerMode;
use crate::pack::{
    PackGgufOptions, PackOptions, UpdateMtpOptions, pack_gguf_to_hsw, pack_qwen35_to_hsw,
    update_hsw_mtp,
};
use crate::paged_kv::KvBudgetMode;
use crate::speculative::SpecMode;
use crate::vision::preprocess_image_file;
use crate::vocab::ActiveVocabFilter;
use anyhow::Result;
use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    io::{BufRead, Write},
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Parser)]
#[command(
    name = "hs-qwen-metal",
    about = "General-Purpose & Agentic Pure Rust + ARM64 NEON + Apple Metal 4.0 Runtime for Qwen 3.5 4B (Full 248K Vocab, 256K SSD-Paged KV, Native MTP+PLD, Tool Calling & OpenAI Server)"
)]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Pack a Qwen3.5-4B 4-bit safetensors directory (+ optional Native MTP + optional LoRA) into a 16KB page-aligned `.hsw` file.
    Pack {
        #[arg(long)]
        model_dir: PathBuf,
        #[arg(long)]
        mtp: Option<PathBuf>,
        #[arg(long)]
        lora: Option<PathBuf>,
        /// Optional explicit LoRA scale override (`lora_alpha / r`); auto-detected from `adapter_config.json` when omitted.
        #[arg(long)]
        lora_scale: Option<f32>,
        /// Legacy lossy Q4G64 offline fusion (default false: emits lossless 16KB page-aligned FP16 `<output>.hslora` sidecar).
        #[arg(long, default_value_t = false)]
        lora_fuse_q4: bool,
        /// Include sequential-streaming FP16 Vision Tower (`vision_tower` / `model.visual`) in `.hsw` for multimodal VLM / Dust 3D.
        #[arg(long, default_value_t = false)]
        include_vision: bool,
        #[arg(long)]
        output: PathBuf,
        /// Optional active vocab cap (e.g. 40960 or 65536). Omit for 100% lossless ASCII+Vietnamese active vocab (~142.5K). Pass 0 for full 248,320 vocab.
        #[arg(long)]
        active_vocab_limit: Option<usize>,
    },
    /// Convert a Qwen3.5 GGUF (+ optional mmproj GGUF) + HF config/tokenizer dir directly into a native 16KB page-aligned `.hsw` file.
    PackGguf {
        #[arg(long)]
        gguf: PathBuf,
        #[arg(long)]
        mmproj: Option<PathBuf>,
        /// Optional donor `.hsw` with Native MTP head (e.g. `qwen35-4b.hsw`) to transplant into the packed model.
        #[arg(long)]
        mtp: Option<PathBuf>,
        /// Directory containing HuggingFace `config.json` and `tokenizer.json`.
        #[arg(long)]
        config_dir: PathBuf,
        #[arg(long)]
        output: PathBuf,
        /// Optional active vocab cap. Omit for lossless ASCII+Vietnamese (~142.5K). Pass 0 for full 248,320 vocab.
        #[arg(long)]
        active_vocab_limit: Option<usize>,
    },
    /// Transplant a trained `mtp.safetensors` (and optional tightened `--active-vocab-limit`) into an existing `.hsw` without repacking weights.
    UpdateMtp {
        #[arg(long)]
        input: PathBuf,
        #[arg(long)]
        mtp: PathBuf,
        #[arg(long)]
        output: PathBuf,
        /// Optional new active vocab cap (e.g. 40960 for pure ASCII/code). Omit to keep existing active vocab.
        #[arg(long)]
        active_vocab_limit: Option<usize>,
    },
    /// Run a benchmark and print exact tok/s & Mach/Metal RAM footprint.
    Bench {
        #[arg(long)]
        hsw: PathBuf,
        #[arg(long)]
        tokenizer: Option<PathBuf>,
        /// Optional Runtime FP16 LoRA sidecar (`.hslora`, `.safetensors`, or adapter dir); auto-loads `<hsw>.hslora` if present.
        #[arg(long)]
        lora: Option<PathBuf>,
        #[arg(long)]
        lora_scale: Option<f32>,
        #[arg(long, value_enum, default_value_t = LayerMode::UmaRing)]
        layer_mode: LayerMode,
        #[arg(long, value_enum, default_value_t = SpecMode::MtpTree)]
        spec_mode: SpecMode,
        #[arg(long, default_value_t = 256)]
        max_tokens: usize,
        #[arg(long, default_value_t = 262144)]
        max_seq_len: usize,
        #[arg(long, value_enum, default_value_t = KvBudgetMode::Auto)]
        kv_budget: KvBudgetMode,
        #[arg(long, value_enum, default_value_t = VocabMode::Auto)]
        vocab_mode: VocabMode,
        #[arg(long)]
        system: Option<String>,
        #[arg(long)]
        prompt: Option<String>,
        #[arg(long)]
        assistant_prefix: Option<String>,
        #[arg(long, default_value_t = false)]
        think: bool,
    },
    /// Run token-ID parity output on a raw prompt string.
    RawPrompt {
        #[arg(long)]
        hsw: PathBuf,
        #[arg(long)]
        lora: Option<PathBuf>,
        #[arg(long)]
        lora_scale: Option<f32>,
        #[arg(long)]
        prompt: String,
        #[arg(long, default_value_t = 64)]
        max_tokens: usize,
        #[arg(long, default_value_t = 262144)]
        max_seq_len: usize,
        #[arg(long, value_enum, default_value_t = LayerMode::UmaRing)]
        layer_mode: LayerMode,
        #[arg(long, value_enum, default_value_t = SpecMode::None)]
        spec_mode: SpecMode,
        #[arg(long, value_enum, default_value_t = KvBudgetMode::Auto)]
        kv_budget: KvBudgetMode,
        #[arg(long, value_enum, default_value_t = VocabMode::Auto)]
        vocab_mode: VocabMode,
    },
    /// Run multimodal (Image + Text) inference using the sequential-streaming FP16 Vision Tower (0 MiB vision RAM during decode!).
    Vision {
        #[arg(long)]
        hsw: PathBuf,
        #[arg(long)]
        tokenizer: Option<PathBuf>,
        #[arg(long)]
        lora: Option<PathBuf>,
        #[arg(long)]
        lora_scale: Option<f32>,
        /// Input image path(s) (PNG/JPEG/WebP), repeatable for multi-view (e.g. 1..4 images for Sandflow Dust).
        #[arg(long = "image")]
        images: Vec<PathBuf>,
        #[arg(long)]
        system: Option<String>,
        #[arg(long)]
        prompt: Option<String>,
        /// Optional raw pre-formatted ChatML prompt (must include one `<|image_pad|>` per `--image`).
        #[arg(long)]
        raw_prompt: Option<String>,
        /// Maximum pixels per image (`w * h <= max_pixels`, sides rounded to multiples of 32; default 262144 = 512x512).
        #[arg(long, default_value_t = 262144)]
        max_pixels: usize,
        #[arg(long, default_value_t = 2048)]
        max_tokens: usize,
        #[arg(long, default_value_t = 32768)]
        max_seq_len: usize,
        #[arg(long, default_value_t = false)]
        think: bool,
        #[arg(long, value_enum, default_value_t = LayerMode::UmaRing)]
        layer_mode: LayerMode,
        #[arg(long, value_enum, default_value_t = SpecMode::MtpTree)]
        spec_mode: SpecMode,
        #[arg(long, value_enum, default_value_t = KvBudgetMode::Auto)]
        kv_budget: KvBudgetMode,
        #[arg(long, value_enum, default_value_t = VocabMode::Full)]
        vocab_mode: VocabMode,
        /// Optional file path to save the raw generated text (e.g. Sand3D `.py` script).
        #[arg(long)]
        output_file: Option<PathBuf>,
    },
    /// Micro-profile per-kernel GPU bandwidth (GB/s) and milliseconds across 1 sweep for M=1,8,64,512.
    Profile {
        #[arg(long)]
        hsw: PathBuf,
    },
    /// Persistent JSON-lines stdio daemon (supports both `hs-cli` AND multi-turn Agentic `messages` + `tools` + `sampling`).
    Daemon {
        #[arg(long)]
        hsw: PathBuf,
        #[arg(long)]
        tokenizer: Option<PathBuf>,
        #[arg(long)]
        lora: Option<PathBuf>,
        #[arg(long)]
        lora_scale: Option<f32>,
        #[arg(long, value_enum, default_value_t = LayerMode::UmaRing)]
        layer_mode: LayerMode,
        #[arg(long, value_enum, default_value_t = SpecMode::MtpTree)]
        spec_mode: SpecMode,
        #[arg(long, default_value_t = 262144)]
        max_seq_len: usize,
        #[arg(long, value_enum, default_value_t = KvBudgetMode::Auto)]
        kv_budget: KvBudgetMode,
        #[arg(long, value_enum, default_value_t = VocabMode::Auto)]
        vocab_mode: VocabMode,
    },
    /// General-purpose Interactive Multi-Turn Terminal Chat REPL (100% Full 248K Base-Model Vocab + `<0.35 ms` LCP Turn Checkpointing).
    Chat {
        #[arg(long)]
        hsw: PathBuf,
        #[arg(long)]
        tokenizer: Option<PathBuf>,
        #[arg(long)]
        lora: Option<PathBuf>,
        #[arg(long)]
        lora_scale: Option<f32>,
        #[arg(long, default_value = "You are a helpful, accurate AI assistant.")]
        system: String,
        #[arg(long, value_enum, default_value_t = LayerMode::UmaRing)]
        layer_mode: LayerMode,
        #[arg(long, value_enum, default_value_t = SpecMode::MtpTree)]
        spec_mode: SpecMode,
        #[arg(long, default_value_t = 262144)]
        max_seq_len: usize,
        #[arg(long, value_enum, default_value_t = KvBudgetMode::Auto)]
        kv_budget: KvBudgetMode,
        #[arg(long, value_enum, default_value_t = VocabMode::Full)]
        vocab_mode: VocabMode,
        #[arg(long, default_value_t = false)]
        think: bool,
        #[arg(long, default_value_t = 0.0)]
        temperature: f32,
        #[arg(long, default_value_t = 0.95)]
        top_p: f32,
        #[arg(long, default_value_t = 20)]
        top_k: usize,
        #[arg(long, default_value_t = 1.0)]
        repetition_penalty: f32,
        #[arg(long, default_value_t = 1024)]
        max_tokens: usize,
    },
    /// OpenAI-compatible `/v1/chat/completions` HTTP/1.1 + SSE Streaming Server with Native Qwen3.5 Tool Calling & Turn-Tree LCP Cache.
    Serve {
        #[arg(long)]
        hsw: PathBuf,
        #[arg(long)]
        tokenizer: Option<PathBuf>,
        #[arg(long)]
        lora: Option<PathBuf>,
        #[arg(long)]
        lora_scale: Option<f32>,
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 8080)]
        port: u16,
        #[arg(long, value_enum, default_value_t = LayerMode::UmaRing)]
        layer_mode: LayerMode,
        #[arg(long, value_enum, default_value_t = SpecMode::MtpTree)]
        spec_mode: SpecMode,
        #[arg(long, default_value_t = 262144)]
        max_seq_len: usize,
        #[arg(long, value_enum, default_value_t = KvBudgetMode::Auto)]
        kv_budget: KvBudgetMode,
        #[arg(long, value_enum, default_value_t = VocabMode::Full)]
        vocab_mode: VocabMode,
        #[arg(long, default_value_t = false)]
        default_think: bool,
        #[arg(long, default_value_t = 0.0)]
        default_temperature: f32,
        /// Optional model ID advertised by `/health` and `/v1/models` (defaults to `.hsw` filename stem).
        #[arg(long)]
        model_name: Option<String>,
        /// Optional directory whitelisting HTTP `context_cache_path` snapshots (disabled by default for security).
        #[arg(long)]
        allow_cache_dir: Option<PathBuf>,
        /// Optional CORS `Access-Control-Allow-Origin` header value (disabled by default; no wildcard `*`).
        #[arg(long)]
        cors_origin: Option<String>,
    },
}

#[derive(Deserialize)]
struct DaemonRequest {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    system: String,
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    messages: Option<Vec<ChatMessage>>,
    #[serde(default)]
    tools: Option<Vec<Value>>,
    #[serde(default)]
    assistant_prefix: String,
    #[serde(default)]
    enable_thinking: bool,
    #[serde(default = "default_daemon_max_tokens")]
    max_tokens: usize,
    #[serde(default)]
    stop: Vec<String>,
    #[serde(default)]
    workspace_context: Option<String>,
    #[serde(default)]
    context_cache_path: Option<PathBuf>,
    #[serde(default)]
    temperature: Option<f32>,
    #[serde(default)]
    top_p: Option<f32>,
    #[serde(default)]
    top_k: Option<usize>,
    #[serde(default)]
    min_p: Option<f32>,
    #[serde(default)]
    repetition_penalty: Option<f32>,
    #[serde(default)]
    presence_penalty: Option<f32>,
    #[serde(default)]
    frequency_penalty: Option<f32>,
    #[serde(default)]
    seed: Option<u64>,
    #[serde(default)]
    vocab_mode: Option<VocabMode>,
}

fn default_daemon_max_tokens() -> usize {
    768
}

impl DaemonRequest {
    fn has_agentic_fields(&self) -> bool {
        self.messages.is_some()
            || self.tools.is_some()
            || self.temperature.is_some()
            || self.repetition_penalty.is_some()
            || self.presence_penalty.is_some()
            || self.frequency_penalty.is_some()
            || self.vocab_mode.is_some()
    }

    fn sampling_params(&self) -> SamplingParams {
        let temp = self.temperature.unwrap_or(0.0);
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
}

#[derive(Serialize)]
struct DaemonResponse {
    id: Option<String>,
    ok: bool,
    text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_content: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tool_calls: Vec<ToolCallItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    prompt_tokens: usize,
    cached_prefix_tokens: usize,
    context_cache_hit: bool,
    generated_tokens: usize,
    decode_tok_per_s: f64,
    prefill_tok_per_s: f64,
    sweeps: usize,
    phys_footprint_mib: f64,
    metal_allocated_mib: f64,
}

impl DaemonResponse {
    fn err(id: Option<String>, msg: String) -> Self {
        Self {
            id,
            ok: false,
            text: String::new(),
            reasoning_content: None,
            tool_calls: Vec::new(),
            error: Some(msg),
            prompt_tokens: 0,
            cached_prefix_tokens: 0,
            context_cache_hit: false,
            generated_tokens: 0,
            decode_tok_per_s: 0.0,
            prefill_tok_per_s: 0.0,
            sweeps: 0,
            phys_footprint_mib: 0.0,
            metal_allocated_mib: 0.0,
        }
    }
}

const DEFAULT_BENCH_SYSTEM: &str = "You are a helpful, concise coding assistant.";

const DEFAULT_BENCH_USER: &str = "Write an idiomatic Rust function `merge_intervals(mut intervals: Vec<(i64, i64)>) -> Vec<(i64, i64)>` that merges overlapping inclusive intervals in O(n log n) time, followed by a two-sentence explanation.";

#[inline]
fn floor_char_boundary(s: &str, mut idx: usize) -> usize {
    idx = idx.min(s.len());
    while idx > 0 && !s.is_char_boundary(idx) {
        idx -= 1;
    }
    idx
}

fn unix_ts() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Pack {
            model_dir,
            mtp,
            lora,
            lora_scale,
            lora_fuse_q4,
            include_vision,
            output,
            active_vocab_limit,
        } => {
            let vocab_filter = match active_vocab_limit {
                None => ActiveVocabFilter::AsciiVi,
                Some(0) => ActiveVocabFilter::Full,
                Some(n) => ActiveVocabFilter::Capped(n),
            };
            pack_qwen35_to_hsw(&PackOptions {
                model_dir: &model_dir,
                mtp_safetensors: mtp.as_deref(),
                lora_safetensors: lora.as_deref(),
                lora_scale,
                lora_fuse_q4,
                include_vision,
                output_hsw: &output,
                vocab_filter,
            })?;
        }
        Commands::PackGguf {
            gguf,
            mmproj,
            mtp,
            config_dir,
            output,
            active_vocab_limit,
        } => {
            let vocab_filter = match active_vocab_limit {
                None => ActiveVocabFilter::AsciiVi,
                Some(0) => ActiveVocabFilter::Full,
                Some(n) => ActiveVocabFilter::Capped(n),
            };
            pack_gguf_to_hsw(&PackGgufOptions {
                gguf_path: &gguf,
                mmproj_path: mmproj.as_deref(),
                mtp_donor_hsw: mtp.as_deref(),
                config_dir: &config_dir,
                output_hsw: &output,
                vocab_filter,
            })?;
        }
        Commands::UpdateMtp {
            input,
            mtp,
            output,
            active_vocab_limit,
        } => {
            let vocab_filter = active_vocab_limit.map(|n| {
                if n == 0 {
                    ActiveVocabFilter::Full
                } else {
                    ActiveVocabFilter::Capped(n)
                }
            });
            update_hsw_mtp(&UpdateMtpOptions {
                input_hsw: &input,
                mtp_safetensors: &mtp,
                output_hsw: &output,
                vocab_filter,
            })?;
        }
        Commands::Vision {
            hsw,
            tokenizer,
            lora,
            lora_scale,
            images,
            system,
            prompt,
            raw_prompt,
            max_pixels,
            max_tokens,
            max_seq_len,
            think,
            layer_mode,
            spec_mode,
            kv_budget,
            vocab_mode,
            output_file,
        } => {
            let mut engine = Qwen35MetalEngine::load_with_options(
                &hsw,
                tokenizer.as_deref(),
                lora.as_deref(),
                lora_scale,
                max_seq_len,
                layer_mode,
                kv_budget,
            )?;
            engine.vocab_mode = vocab_mode;
            let preproc_imgs = if !images.is_empty() {
                let vcfg = &engine
                    .manifest
                    .vision
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("model {} has no vision_tower (re-pack with --include-vision)", hsw.display()))?
                    .config;
                let mut v = Vec::with_capacity(images.len());
                for p in &images {
                    v.push(preprocess_image_file(p, vcfg, max_pixels)?);
                }
                v
            } else {
                Vec::new()
            };

            let full_raw_prompt = if let Some(rp) = raw_prompt {
                rp
            } else {
                let sys = system.as_deref().unwrap_or("You are a helpful assistant.");
                let mut user_body = String::new();
                for _ in 0..preproc_imgs.len() {
                    user_body.push_str("<|vision_start|><|image_pad|><|vision_end|>\n");
                }
                if let Some(ref p) = prompt {
                    user_body.push_str(p);
                }
                let think_suffix = if think { "<think>\n" } else { "" };
                format!(
                    "<|im_start|>system\n{sys}<|im_end|>\n<|im_start|>user\n{user_body}<|im_end|>\n<|im_start|>assistant\n{think_suffix}"
                )
            };

            let (stats, vision_ms) = engine.generate_multimodal_raw(
                &full_raw_prompt,
                &preproc_imgs,
                max_tokens,
                spec_mode,
                &[],
                SamplingParams::default(),
                Some(vocab_mode),
                None,
            )?;
            if let Some(ref out_p) = output_file {
                if let Some(parent) = out_p.parent() {
                    if !parent.as_os_str().is_empty() {
                        std::fs::create_dir_all(parent)?;
                    }
                }
                std::fs::write(out_p, &stats.text)?;
            }
            let out_json = json!({
                "text": stats.text,
                "prompt_tokens": stats.prompt_tokens,
                "generated_tokens": stats.generated_tokens,
                "vision_ms": vision_ms,
                "prefill_ms": stats.prefill_ms,
                "prefill_tok_per_s": stats.prefill_tok_per_s,
                "decode_ms": stats.decode_ms,
                "decode_tok_per_s": stats.decode_tok_per_s,
                "mean_accepted_per_sweep": stats.mean_accepted_per_sweep,
                "phys_footprint_mib": (stats.memory.phys_footprint_bytes as f64) / (1024.0 * 1024.0),
                "peak_phys_footprint_mib": (stats.memory.peak_phys_footprint_bytes as f64) / (1024.0 * 1024.0),
                "resident_mib": (stats.memory.resident_bytes as f64) / (1024.0 * 1024.0),
            });
            println!("{}", serde_json::to_string_pretty(&out_json)?);
        }
        Commands::Bench {
            hsw,
            tokenizer,
            lora,
            lora_scale,
            layer_mode,
            spec_mode,
            max_tokens,
            max_seq_len,
            kv_budget,
            vocab_mode,
            system,
            prompt,
            assistant_prefix,
            think,
        } => {
            let mut engine = Qwen35MetalEngine::load_with_options(
                &hsw,
                tokenizer.as_deref(),
                lora.as_deref(),
                lora_scale,
                max_seq_len,
                layer_mode,
                kv_budget,
            )?;
            engine.vocab_mode = vocab_mode;
            eprintln!(
                "[INIT] Device: {} | LayerMode: {layer_mode:?} | SpecMode: {spec_mode:?} | KvBudget: {kv_budget:?} | VocabMode: {vocab_mode:?} | MaxSeq: {max_seq_len} | Vocab: {}/{}",
                engine.device.name(),
                engine.manifest.config.active_vocab_size,
                engine.manifest.config.vocab_size
            );

            let bench_system = system.as_deref().unwrap_or(DEFAULT_BENCH_SYSTEM);
            let bench_user = prompt.as_deref().unwrap_or(DEFAULT_BENCH_USER);
            let bench_prefix = assistant_prefix.as_deref().unwrap_or("");
            let _ = engine.generate_chat(
                bench_system,
                bench_user,
                bench_prefix,
                think,
                16,
                spec_mode,
                &[],
            )?;

            let stats = engine.generate_chat(
                bench_system,
                bench_user,
                bench_prefix,
                think,
                max_tokens,
                spec_mode,
                &[],
            )?;

            println!("{}", serde_json::to_string_pretty(&stats)?);
        }
        Commands::RawPrompt {
            hsw,
            lora,
            lora_scale,
            prompt,
            max_tokens,
            max_seq_len,
            layer_mode,
            spec_mode,
            kv_budget,
            vocab_mode,
        } => {
            let mut engine = Qwen35MetalEngine::load_with_options(
                &hsw,
                None,
                lora.as_deref(),
                lora_scale,
                max_seq_len,
                layer_mode,
                kv_budget,
            )?;
            engine.vocab_mode = vocab_mode;
            let enc = engine
                .tokenizer
                .encode(prompt.as_str(), false)
                .map_err(|e| anyhow::anyhow!("encode failed: {e}"))?;
            let stats = engine.generate_tokens(enc.get_ids(), max_tokens, spec_mode, &[])?;
            println!("{}", serde_json::to_string(&stats)?);
        }
        Commands::Profile { hsw } => {
            let mut engine = Qwen35MetalEngine::load(&hsw, None, 4096, LayerMode::UmaRing)?;
            for m in [1usize, 8, 64, 512] {
                engine.profile_sweep(m)?;
            }
        }
        Commands::Daemon {
            hsw,
            tokenizer,
            lora,
            lora_scale,
            layer_mode,
            spec_mode,
            max_seq_len,
            kv_budget,
            vocab_mode,
        } => {
            let mut engine = Qwen35MetalEngine::load_with_options(
                &hsw,
                tokenizer.as_deref(),
                lora.as_deref(),
                lora_scale,
                max_seq_len,
                layer_mode,
                kv_budget,
            )?;
            engine.vocab_mode = vocab_mode;
            let stdin = std::io::stdin();
            let mut stdout = std::io::stdout();
            for line in stdin.lock().lines() {
                let line = line?;
                if line.trim().is_empty() {
                    continue;
                }
                let req: DaemonRequest = match serde_json::from_str(&line) {
                    Ok(r) => r,
                    Err(e) => {
                        let resp = DaemonResponse::err(None, format!("invalid JSON request: {e}"));
                        writeln!(stdout, "{}", serde_json::to_string(&resp)?)?;
                        stdout.flush()?;
                        continue;
                    }
                };
                let stop_refs: Vec<&str> = req.stop.iter().map(String::as_str).collect();
                let use_agentic = req.has_agentic_fields();

                let res = if use_agentic {
                    let msgs = if let Some(m) = req.messages.clone() {
                        m
                    } else {
                        let mut v = Vec::with_capacity(2);
                        if !req.system.is_empty() {
                            v.push(ChatMessage {
                                role: "system".to_string(),
                                content: Some(Value::String(req.system.clone())),
                                ..Default::default()
                            });
                        }
                        v.push(ChatMessage {
                            role: "user".to_string(),
                            content: Some(Value::String(req.prompt.clone())),
                            ..Default::default()
                        });
                        v
                    };
                    let sampling = req.sampling_params();
                    engine.generate_messages_agentic(
                        &msgs,
                        req.tools.as_deref(),
                        &req.assistant_prefix,
                        req.enable_thinking,
                        req.max_tokens,
                        spec_mode,
                        sampling,
                        req.vocab_mode,
                        &stop_refs,
                        req.context_cache_path.as_deref(),
                        None,
                    )
                } else {
                    engine.generate_daemon_chat(
                        &req.system,
                        &req.prompt,
                        &req.assistant_prefix,
                        req.enable_thinking,
                        req.max_tokens,
                        spec_mode,
                        &stop_refs,
                        req.workspace_context.as_deref(),
                        req.context_cache_path.as_deref(),
                    )
                };

                match res {
                    Ok((st, cached_prefix_tokens, context_cache_hit)) => {
                        let parsed = if use_agentic {
                            parse_qwen35_assistant_output(&st.text, req.enable_thinking)
                        } else {
                            Default::default()
                        };
                        let resp = DaemonResponse {
                            id: req.id,
                            ok: true,
                            text: st.text,
                            reasoning_content: parsed.reasoning_content,
                            tool_calls: parsed.tool_calls,
                            error: None,
                            prompt_tokens: st.prompt_tokens,
                            cached_prefix_tokens,
                            context_cache_hit,
                            generated_tokens: st.generated_tokens,
                            decode_tok_per_s: st.decode_tok_per_s,
                            prefill_tok_per_s: st.prefill_tok_per_s,
                            sweeps: st.sweeps,
                            phys_footprint_mib: st.memory.footprint_mib(),
                            metal_allocated_mib: st.memory.metal_mib(),
                        };
                        writeln!(stdout, "{}", serde_json::to_string(&resp)?)?;
                    }
                    Err(e) => {
                        let resp = DaemonResponse::err(req.id, e.to_string());
                        writeln!(stdout, "{}", serde_json::to_string(&resp)?)?;
                    }
                }
                stdout.flush()?;
            }
        }
        Commands::Chat {
            hsw,
            tokenizer,
            lora,
            lora_scale,
            system,
            layer_mode,
            spec_mode,
            max_seq_len,
            kv_budget,
            vocab_mode,
            mut think,
            mut temperature,
            top_p,
            top_k,
            repetition_penalty,
            max_tokens,
        } => {
            let mut engine = Qwen35MetalEngine::load_with_options(
                &hsw,
                tokenizer.as_deref(),
                lora.as_deref(),
                lora_scale,
                max_seq_len,
                layer_mode,
                kv_budget,
            )?;
            engine.vocab_mode = vocab_mode;
            eprintln!(
                "[Qwen3.5-Metal Chat] Device: {} | Vocab: {vocab_mode:?} ({} base tokens) | MaxSeq: {max_seq_len} | Think: {think} | Temp: {temperature}",
                engine.device.name(),
                engine.manifest.config.vocab_size
            );
            eprintln!("Commands: /think on|off, /temp <f32>, /reset, /exit");

            let mut history: Vec<ChatMessage> = vec![ChatMessage {
                role: "system".to_string(),
                content: Some(Value::String(system.clone())),
                ..Default::default()
            }];

            let stdin = std::io::stdin();
            let mut stdout = std::io::stdout();
            loop {
                print!("\n> ");
                stdout.flush()?;
                let mut line = String::new();
                if stdin.read_line(&mut line)? == 0 {
                    break;
                }
                let input = line.trim();
                if input.is_empty() {
                    continue;
                }
                if input == "/exit" || input == "/quit" {
                    break;
                }
                if input == "/reset" {
                    engine.reset_state();
                    history.truncate(1);
                    eprintln!("[reset] Cleared multi-turn session & KV state.");
                    continue;
                }
                if let Some(arg) = input.strip_prefix("/think") {
                    think = match arg.trim() {
                        "on" | "1" | "true" => true,
                        "off" | "0" | "false" => false,
                        _ => !think,
                    };
                    eprintln!("[think] enable_thinking = {think}");
                    continue;
                }
                if let Some(arg) = input.strip_prefix("/temp") {
                    if let Ok(v) = arg.trim().parse::<f32>() {
                        temperature = v.max(0.0);
                        eprintln!("[temp] temperature = {temperature}");
                    }
                    continue;
                }

                history.push(ChatMessage {
                    role: "user".to_string(),
                    content: Some(Value::String(input.to_string())),
                    ..Default::default()
                });

                let sampling = SamplingParams {
                    temperature,
                    top_p,
                    top_k,
                    min_p: 0.0,
                    repetition_penalty,
                    presence_penalty: 0.0,
                    frequency_penalty: 0.0,
                    seed: 0,
                };
                if think {
                    print!("<think>\n");
                    stdout.flush()?;
                }
                let tok_ref = engine.tokenizer.clone();
                let mut stream_ids: Vec<u32> = Vec::new();
                let mut printed_bytes = 0usize;
                let mut stream_cb = |new_toks: &[u32]| {
                    stream_ids.extend_from_slice(new_toks);
                    if let Ok(decoded) = tok_ref.decode(&stream_ids, true) {
                        // Hold back trailing U+FFFD replacement char from incomplete multi-byte UTF-8 BPE byte tokens!
                        let safe_end = if decoded.ends_with('\u{FFFD}') {
                            decoded.len() - '\u{FFFD}'.len_utf8()
                        } else {
                            decoded.len()
                        };
                        let safe_start = floor_char_boundary(&decoded, printed_bytes);
                        if safe_end > safe_start {
                            print!("{}", &decoded[safe_start..safe_end]);
                            let _ = std::io::stdout().flush();
                            printed_bytes = safe_end;
                        }
                    }
                };

                let (st, cached_toks, _) = engine.generate_messages_agentic(
                    &history,
                    None,
                    "",
                    think,
                    max_tokens,
                    spec_mode,
                    sampling,
                    Some(vocab_mode),
                    &[],
                    None,
                    Some(&mut stream_cb),
                )?;
                let final_start = floor_char_boundary(&st.text, printed_bytes);
                if st.text.len() > final_start {
                    print!("{}", &st.text[final_start..]);
                }
                println!();
                eprintln!(
                    "  [{:.1} tok/s decode | {:.0} tok/s prefill ({}/{} cached) | {:.1} MiB RAM]",
                    st.decode_tok_per_s,
                    st.prefill_tok_per_s,
                    cached_toks,
                    st.prompt_tokens,
                    st.memory.footprint_mib()
                );

                let parsed = parse_qwen35_assistant_output(&st.text, think);
                history.push(ChatMessage {
                    role: "assistant".to_string(),
                    content: parsed.content.map(Value::String),
                    reasoning_content: parsed.reasoning_content,
                    tool_calls: if parsed.tool_calls.is_empty() {
                        None
                    } else {
                        Some(parsed.tool_calls)
                    },
                    ..Default::default()
                });
            }
        }
        Commands::Serve {
            hsw,
            tokenizer,
            lora,
            lora_scale,
            host,
            port,
            layer_mode,
            spec_mode,
            max_seq_len,
            kv_budget,
            vocab_mode,
            default_think,
            default_temperature,
            model_name,
            allow_cache_dir,
            cors_origin,
        } => {
            let mut engine = Qwen35MetalEngine::load_with_options(
                &hsw,
                tokenizer.as_deref(),
                lora.as_deref(),
                lora_scale,
                max_seq_len,
                layer_mode,
                kv_budget,
            )?;
            engine.vocab_mode = vocab_mode;
            let served_model_id = model_name.unwrap_or_else(|| {
                hsw.file_stem()
                    .and_then(|s| s.to_str())
                    .filter(|s| !s.is_empty())
                    .unwrap_or("local-metal")
                    .to_string()
            });
            let allowed_cache_root = match allow_cache_dir {
                Some(dir) => {
                    std::fs::create_dir_all(&dir)?;
                    Some(std::fs::canonicalize(&dir)?)
                }
                None => None,
            };
            let cors_opt = cors_origin.as_deref();
            let listener = bind_server(&host, port)?;
            eprintln!(
                "[Qwen3.5-Metal OpenAI Server] Listening on http://{host}:{port}/v1/chat/completions | Model: {served_model_id} | Device: {} | Vocab: {vocab_mode:?} ({}) | MaxSeq: {max_seq_len}",
                engine.device.name(),
                engine.manifest.config.vocab_size
            );

            for conn in listener.incoming() {
                let Ok(mut stream) = conn else { continue };
                let req = match read_http_request(&mut stream) {
                    Ok(Some(r)) => r,
                    Ok(None) => continue,
                    Err(HttpReadError::PayloadTooLarge(n)) => {
                        let _ = write_http_json(
                            &mut stream,
                            "413 Payload Too Large",
                            &json!({"error": {"message": format!("Request body ({n} bytes) exceeds maximum limit")}}),
                            cors_opt,
                        );
                        continue;
                    }
                    Err(HttpReadError::BadRequest(msg)) => {
                        let _ = write_http_json(
                            &mut stream,
                            "400 Bad Request",
                            &json!({"error": {"message": msg}}),
                            cors_opt,
                        );
                        continue;
                    }
                    Err(HttpReadError::Io(_)) => continue,
                };

                if req.method == "OPTIONS" {
                    let _ = write_http_json(&mut stream, "200 OK", &json!({"ok": true}), cors_opt);
                    continue;
                }
                if req.method == "GET" && req.path == "/health" {
                    let mem = engine.memory_snapshot().ok();
                    let _ = write_http_json(
                        &mut stream,
                        "200 OK",
                        &json!({
                            "status": "ok",
                            "model": served_model_id,
                            "vocab_size": engine.manifest.config.vocab_size,
                            "vocab_mode": engine.vocab_mode,
                            "max_seq_len": max_seq_len,
                            "phys_footprint_mib": mem.map(|m| m.footprint_mib()).unwrap_or(0.0),
                        }),
                        cors_opt,
                    );
                    continue;
                }
                if req.method == "GET" && req.path.starts_with("/v1/models") {
                    let _ = write_http_json(
                        &mut stream,
                        "200 OK",
                        &json!({
                            "object": "list",
                            "data": [{
                                "id": served_model_id,
                                "object": "model",
                                "created": unix_ts(),
                                "owned_by": "local-metal"
                            }]
                        }),
                        cors_opt,
                    );
                    continue;
                }
                if req.method == "POST" && req.path.starts_with("/v1/chat/completions") {
                    let chat_req: OpenAiChatRequest = match serde_json::from_slice(&req.body) {
                        Ok(r) => r,
                        Err(e) => {
                            let _ = write_http_json(
                                &mut stream,
                                "400 Bad Request",
                                &json!({"error": {"message": format!("Invalid JSON: {e}")}}),
                                cors_opt,
                            );
                            continue;
                        }
                    };
                    let safe_cache_path = match chat_req.context_cache_path.as_deref() {
                        Some(raw_p) => match resolve_safe_cache_path(raw_p, allowed_cache_root.as_deref()) {
                            Ok(resolved) => Some(resolved),
                            Err(e) => {
                                let _ = write_http_json(
                                    &mut stream,
                                    "403 Forbidden",
                                    &json!({"error": {"message": e.to_string()}}),
                                    cors_opt,
                                );
                                continue;
                            }
                        },
                        None => None,
                    };
                    let model_id = chat_req
                        .model
                        .clone()
                        .unwrap_or_else(|| served_model_id.clone());
                    let max_toks = chat_req
                        .max_completion_tokens
                        .or(chat_req.max_tokens)
                        .unwrap_or(1024);
                    let enable_think = chat_req.thinking_enabled(default_think);
                    let sampling = chat_req.sampling_params(default_temperature);
                    let stops = chat_req.stop_list();
                    let stop_refs: Vec<&str> = stops.iter().map(String::as_str).collect();
                    let prefix = chat_req.assistant_prefix.as_deref().unwrap_or("");
                    let is_stream = chat_req.stream.unwrap_or(false);
                    let resp_id = format!("chatcmpl-metal-{}", unix_ts());
                    let created = unix_ts();

                    if is_stream {
                        if write_sse_headers(&mut stream, cors_opt).is_err() {
                            continue;
                        }
                        let _ = write_sse_event(
                            &mut stream,
                            &json!({
                                "id": resp_id,
                                "object": "chat.completion.chunk",
                                "created": created,
                                "model": model_id,
                                "choices": [{
                                    "index": 0,
                                    "delta": {"role": "assistant"},
                                    "finish_reason": Value::Null
                                }]
                            }),
                        );

                        let tok_ref = engine.tokenizer.clone();
                        let mut stream_ids: Vec<u32> = Vec::new();
                        let mut emitted_bytes = 0usize;
                        let mut in_think = enable_think;
                        let mut suppress_tool_xml = false;

                        let mut sse_cb = |new_toks: &[u32]| {
                            stream_ids.extend_from_slice(new_toks);
                            if let Ok(decoded) = tok_ref.decode(&stream_ids, true) {
                                let safe_end = if decoded.ends_with('\u{FFFD}') {
                                    decoded.len() - '\u{FFFD}'.len_utf8()
                                } else {
                                    decoded.len()
                                };
                                emitted_bytes = floor_char_boundary(&decoded, emitted_bytes);
                                while emitted_bytes < safe_end {
                                    let slice = &decoded[emitted_bytes..safe_end];
                                    if in_think {
                                        if let Some(close_rel) = slice.find("</think>") {
                                            let thought_part = &slice[..close_rel];
                                            if !thought_part.is_empty() {
                                                let _ = write_sse_event(
                                                    &mut stream,
                                                    &json!({
                                                        "id": resp_id,
                                                        "object": "chat.completion.chunk",
                                                        "created": created,
                                                        "model": model_id,
                                                        "choices": [{"index": 0, "delta": {"reasoning_content": thought_part}, "finish_reason": Value::Null}]
                                                    }),
                                                );
                                            }
                                            emitted_bytes += close_rel + "</think>".len();
                                            // Skip immediate leading newlines after `</think>`
                                            while emitted_bytes < safe_end
                                                && matches!(
                                                    decoded.as_bytes()[emitted_bytes],
                                                    b'\n' | b'\r'
                                                )
                                            {
                                                emitted_bytes += 1;
                                            }
                                            in_think = false;
                                        } else {
                                            // Hold back up to 8 bytes if slice ends with `<` partial tag
                                            let hold = slice
                                                .rfind('<')
                                                .filter(|&p| slice.len() - p < "</think>".len())
                                                .unwrap_or(slice.len());
                                            if hold == 0 {
                                                break;
                                            }
                                            let chunk_str = &slice[..hold];
                                            let _ = write_sse_event(
                                                &mut stream,
                                                &json!({
                                                    "id": resp_id,
                                                    "object": "chat.completion.chunk",
                                                    "created": created,
                                                    "model": model_id,
                                                    "choices": [{"index": 0, "delta": {"reasoning_content": chunk_str}, "finish_reason": Value::Null}]
                                                }),
                                            );
                                            emitted_bytes += hold;
                                            break;
                                        }
                                    } else if suppress_tool_xml {
                                        emitted_bytes = safe_end;
                                        break;
                                    } else if let Some(tc_rel) = slice.find("<tool_call>") {
                                        let before = &slice[..tc_rel];
                                        if !before.trim().is_empty() {
                                            let _ = write_sse_event(
                                                &mut stream,
                                                &json!({
                                                    "id": resp_id,
                                                    "object": "chat.completion.chunk",
                                                    "created": created,
                                                    "model": model_id,
                                                    "choices": [{"index": 0, "delta": {"content": before}, "finish_reason": Value::Null}]
                                                }),
                                            );
                                        }
                                        suppress_tool_xml = true;
                                        emitted_bytes = safe_end;
                                        break;
                                    } else {
                                        let hold = slice
                                            .rfind('<')
                                            .filter(|&p| slice.len() - p < "<tool_call>".len())
                                            .unwrap_or(slice.len());
                                        if hold == 0 {
                                            break;
                                        }
                                        let chunk_str = &slice[..hold];
                                        let _ = write_sse_event(
                                            &mut stream,
                                            &json!({
                                                "id": resp_id,
                                                "object": "chat.completion.chunk",
                                                "created": created,
                                                "model": model_id,
                                                "choices": [{"index": 0, "delta": {"content": chunk_str}, "finish_reason": Value::Null}]
                                            }),
                                        );
                                        emitted_bytes += hold;
                                        break;
                                    }
                                }
                            }
                        };

                        match engine.generate_messages_agentic(
                            &chat_req.messages,
                            chat_req.tools.as_deref(),
                            prefix,
                            enable_think,
                            max_toks,
                            spec_mode,
                            sampling,
                            chat_req.vocab_mode,
                            &stop_refs,
                            safe_cache_path.as_deref(),
                            Some(&mut sse_cb),
                        ) {
                            Ok((st, cached_prefix_tokens, cache_hit)) => {
                                let parsed = parse_qwen35_assistant_output(&st.text, enable_think);
                                if !parsed.tool_calls.is_empty() {
                                    let tc_deltas: Vec<Value> = parsed
                                        .tool_calls
                                        .iter()
                                        .enumerate()
                                        .map(|(idx, tc)| {
                                            json!({
                                                "index": idx,
                                                "id": tc.id,
                                                "type": "function",
                                                "function": {
                                                    "name": tc.function.name,
                                                    "arguments": tc.function.arguments,
                                                }
                                            })
                                        })
                                        .collect();
                                    let _ = write_sse_event(
                                        &mut stream,
                                        &json!({
                                            "id": resp_id,
                                            "object": "chat.completion.chunk",
                                            "created": created,
                                            "model": model_id,
                                            "choices": [{"index": 0, "delta": {"tool_calls": tc_deltas}, "finish_reason": Value::Null}]
                                        }),
                                    );
                                }
                                let finish_reason = if !parsed.tool_calls.is_empty() {
                                    "tool_calls"
                                } else if st.generated_tokens >= max_toks {
                                    "length"
                                } else {
                                    "stop"
                                };
                                let _ = write_sse_event(
                                    &mut stream,
                                    &json!({
                                        "id": resp_id,
                                        "object": "chat.completion.chunk",
                                        "created": created,
                                        "model": model_id,
                                        "choices": [{"index": 0, "delta": {}, "finish_reason": finish_reason}],
                                        "usage": {
                                            "prompt_tokens": st.prompt_tokens,
                                            "completion_tokens": st.generated_tokens,
                                            "total_tokens": st.prompt_tokens + st.generated_tokens,
                                            "prompt_tokens_details": {"cached_tokens": cached_prefix_tokens}
                                        },
                                        "x_metal_metrics": {
                                            "decode_tok_per_s": st.decode_tok_per_s,
                                            "prefill_tok_per_s": st.prefill_tok_per_s,
                                            "cached_prefix_tokens": cached_prefix_tokens,
                                            "context_cache_hit": cache_hit,
                                            "phys_footprint_mib": st.memory.footprint_mib(),
                                        }
                                    }),
                                );
                                let _ = write!(stream, "data: [DONE]\n\n");
                                let _ = stream.flush();
                            }
                            Err(e) => {
                                let _ = write_sse_event(
                                    &mut stream,
                                    &json!({"error": {"message": e.to_string()}}),
                                );
                                let _ = write!(stream, "data: [DONE]\n\n");
                                let _ = stream.flush();
                            }
                        }
                    } else {
                        match engine.generate_messages_agentic(
                            &chat_req.messages,
                            chat_req.tools.as_deref(),
                            prefix,
                            enable_think,
                            max_toks,
                            spec_mode,
                            sampling,
                            chat_req.vocab_mode,
                            &stop_refs,
                            safe_cache_path.as_deref(),
                            None,
                        ) {
                            Ok((st, cached_prefix_tokens, cache_hit)) => {
                                let parsed = parse_qwen35_assistant_output(&st.text, enable_think);
                                let finish_reason = if !parsed.tool_calls.is_empty() {
                                    "tool_calls"
                                } else if st.generated_tokens >= max_toks {
                                    "length"
                                } else {
                                    "stop"
                                };
                                let mut msg_obj = json!({
                                    "role": "assistant",
                                    "content": parsed.content,
                                });
                                if let Some(rc) = parsed.reasoning_content {
                                    msg_obj["reasoning_content"] = Value::String(rc);
                                }
                                if !parsed.tool_calls.is_empty() {
                                    msg_obj["tool_calls"] = serde_json::to_value(&parsed.tool_calls)
                                        .unwrap_or(Value::Null);
                                }
                                let payload = json!({
                                    "id": resp_id,
                                    "object": "chat.completion",
                                    "created": created,
                                    "model": model_id,
                                    "choices": [{
                                        "index": 0,
                                        "message": msg_obj,
                                        "finish_reason": finish_reason,
                                    }],
                                    "usage": {
                                        "prompt_tokens": st.prompt_tokens,
                                        "completion_tokens": st.generated_tokens,
                                        "total_tokens": st.prompt_tokens + st.generated_tokens,
                                        "prompt_tokens_details": {"cached_tokens": cached_prefix_tokens}
                                    },
                                    "x_metal_metrics": {
                                        "decode_tok_per_s": st.decode_tok_per_s,
                                        "prefill_tok_per_s": st.prefill_tok_per_s,
                                        "cached_prefix_tokens": cached_prefix_tokens,
                                        "context_cache_hit": cache_hit,
                                        "sweeps": st.sweeps,
                                        "mean_accepted_per_sweep": st.mean_accepted_per_sweep,
                                        "phys_footprint_mib": st.memory.footprint_mib(),
                                        "metal_allocated_mib": st.memory.metal_mib(),
                                    }
                                });
                                let _ = write_http_json(&mut stream, "200 OK", &payload, cors_opt);
                            }
                            Err(e) => {
                                let _ = write_http_json(
                                    &mut stream,
                                    "500 Internal Server Error",
                                    &json!({"error": {"message": e.to_string()}}),
                                    cors_opt,
                                );
                            }
                        }
                    }
                    continue;
                }

                let _ = write_http_json(
                    &mut stream,
                    "404 Not Found",
                    &json!({"error": {"message": format!("Unknown route {} {}", req.method, req.path)}}),
                    cors_opt,
                );
            }
        }
    }
    Ok(())
}
