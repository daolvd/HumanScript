//! High-Throughput Qwen 3.5 4B Apple Metal 4.0 + ARM64 NEON Layer-Streaming Engine.
//!
//! Architecture:
//! - CPU `mmap` Zero-GPU-RAM Input Embedding Gather via ARM64 NEON (`dequant_q4g64_row_to_f16_neon` / FP32).
//! - 8 x 4-layer Page-Aligned Super-Blocks (`LayerMode::UmaRing` or `LayerMode::Strict2Slot`).
//! - Single-CommandBuffer Full-Model Multi-Token Sweep (`UmaRing` encodes all 32 layers + `lm_head`
//!   in ONE `MTLCommandBuffer` with buffer memory barriers -> zero CPU/GPU dispatch bubble!).
//! - FlashAttention-4 (`Q8_0` KV cache, FMA `exp2`, lazy online softmax, Split-KV FlashDecoding).
//! - Flash-GatedDeltaNet (register-resident state + 1.18 MB Rank-1 Delta-Log zero-copy rollback).
//! - Native Qwen3.5 MTP Head + CPU Prompt-Lookup Speculative Decoding (`M = 4` verify per sweep).

use crate::agentic::{
    ChatMessage, FastRng, SamplingParams, VocabMode, format_qwen35_chatml, sample_from_sorted_topk,
};
use crate::format::*;
use crate::layer_ring::{LayerMode, LayerRing, madvise_range};
use crate::lora::{LayerLoraDesc, LoraPairDesc, RuntimeLora};
use crate::memory::{MemorySnapshot, query_memory};
use crate::metal::*;
use crate::neon_simd::dequant_q4g64_row_to_f32_neon;
use crate::pack::load_hsw_mmap;
use crate::paged_kv::{
    HOT_WINDOW_PAGES, KV_PAGE_TOKENS, KvBudgetMode, SINK_PAGES, SPARSE_COLD_TOPK, SsdPagedKvPool,
};
use crate::speculative::{PromptLookupDrafter, SpecMode, is_eos_token, verify_tree_drafts};
use crate::vision::{EncodedImage, PreprocessedImage, VisionPipelines};
use anyhow::{Result, ensure};
use memmap2::Mmap;
use serde::Serialize;
use std::{path::Path, sync::Arc, time::Instant};
use tokenizers::Tokenizer;

const MAX_BATCH_M: usize = 512;  // Single-sweep tensor-core prefill up to 512 prompt tokens!
const MAX_SPLITS: usize = 16;    // Max Split-KV partitions for FA4 FlashDecoding (M <= 16)
const MTP_FAST_VOCAB: usize = 16_384; // Top-16K priority-ordered BPE slice of active_lm_head (covers special + code/3D seeds + top ASCII, 2.5x faster MTP!)

#[repr(C)]
#[derive(Clone, Copy)]
struct RmsNormParams {
    dim: u32,
    num_tokens: u32,
    eps: f32,
    add_residual: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct MtpConcatParams {
    dim: u32,
    num_tokens: u32,
    eps: f32,
    pad0: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Q4GemmParams {
    rows: u32,
    cols: u32,
    num_tokens: u32,
    add_to_out: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct LmHeadParams {
    active_vocab_size: u32,
    cols: u32,
    num_tokens: u32,
    num_tgs: u32,
    identity_vocab: u32,
    has_penalties: u32,
    rep_penalty: f32,
    presence_penalty: f32,
    freq_penalty: f32,
    extract_topk64: u32,
    pad0: u32,
    pad1: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct PagedQkvgPrepParams {
    num_tokens: u32,
    start_pos: u32,
    eps: f32,
    branch_split: u32,
    branch_parent: u32,
    base_frozen_pages: u32,
    layer_slot: u32,
    num_slots: u32,
    num_q_heads: u32,
    num_kv_heads: u32,
    head_dim: u32,
    rotary_half: u32,
    qkvg_stride: u32,
    kv_page_bytes: u32,
    kv_vq_off: u32,
    kv_ks_off: u32,
    kv_vs_off: u32,
    use_mrope_3d: u32,
    rope_pos_delta: i32,
    mrope_h_limit: u32,
    mrope_w_limit: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct PagedBranchKvCopyParams {
    dst_start_pos: u32,
    count: u32,
    base_frozen_pages: u32,
    num_slots: u32,
    num_gqa_layers: u32,
    num_kv_heads: u32,
    head_dim: u32,
    kv_page_bytes: u32,
    kv_vq_off: u32,
    kv_ks_off: u32,
    kv_vs_off: u32,
    pad0: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KvBoundBuildParams {
    first_page: u32,
    num_pages_touched: u32,
    valid_tokens_end: u32,
    base_frozen_pages: u32,
    layer_slot: u32,
    num_slots: u32,
    num_kv_heads: u32,
    head_dim: u32,
    kv_page_bytes: u32,
    kv_ks_off: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct KvPageScoreParams {
    num_tokens: u32,
    branch_split: u32,
    cold_start_page: u32,
    hot_start_page: u32,
    total_pages: u32,
    top_k: u32,
    layer_slot: u32,
    num_slots: u32,
    num_q_heads: u32,
    num_kv_heads: u32,
    head_dim: u32,
    rotary_lanes: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct Fa4PagedParams {
    num_tokens: u32,
    start_pos: u32,
    num_active_pages: u32,
    num_splits: u32,
    scale_log2: f32,
    branch_split: u32,
    branch_parent: u32,
    base_frozen_pages: u32,
    layer_slot: u32,
    num_slots: u32,
    num_q_heads: u32,
    num_kv_heads: u32,
    head_dim: u32,
    kv_page_bytes: u32,
    kv_vq_off: u32,
    kv_ks_off: u32,
    kv_vs_off: u32,
    pad0: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct DeltaPrepParams {
    num_tokens: u32,
    prev_accepted_mask: u32,
    commit_direct: u32,
    rms_eps: f32,
    branch_split: u32,
    branch_parent: u32,
    hk: u32,
    hv: u32,
    dk: u32,
    dv: u32,
    conv_dim: u32,
    delta_in_stride: u32,
    q_scale: f32,
    k_scale: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct DeltaStepParams {
    num_tokens: u32,
    prev_accepted_mask: u32,
    commit_direct: u32,
    norm_eps: f32,
    branch_split: u32,
    branch_parent: u32,
    hk: u32,
    hv: u32,
    dk: u32,
    dv: u32,
    conv_dim: u32,
    delta_in_stride: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct LoraParams {
    rows: u32,
    cols: u32,
    rank: u32,
    num_tokens: u32,
    out_stride: u32,
    row_offset: u32,
    row_step: u32,
    scale: f32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct SwiGluInterleavedParams {
    out_dim: u32,
    num_tokens: u32,
    pad0: u32,
    pad1: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct LoraGateUpSwiGluParams {
    out_dim: u32,
    num_tokens: u32,
    gate_rank: u32,
    up_rank: u32,
    gate_scale: f32,
    up_scale: f32,
    pad0: u32,
    pad1: u32,
}

const LORA_MID_SLOT_BYTES: usize = MAX_BATCH_M * 256 * 4;

#[derive(Clone, Copy, Debug)]
struct MtpDraft {
    top1: u32,
    logit1: f32,
    top2: u32,
    logit2: f32,
}

struct Pipelines {
    rmsnorm_or_residual: ComputePipeline,
    mtp_dual_rmsnorm_concat: ComputePipeline,
    q4g64_mv_m1: ComputePipeline,
    q4g64_mv_m4: ComputePipeline,
    q4g64_mma_m8: ComputePipeline,
    q4g64_mma_m16: ComputePipeline,
    q4g64_gemm_prefill: ComputePipeline,
    q4g64_swiglu_m1: ComputePipeline,
    q4g64_swiglu_m4: ComputePipeline,
    q4g64_swiglu_mma_m8: ComputePipeline,
    q4g64_swiglu_mma_m16: ComputePipeline,
    q4g64_swiglu_mma_m32: ComputePipeline,
    active_lm_head_s1_m1: ComputePipeline,
    active_lm_head_mma_m8: ComputePipeline,
    active_lm_head_mma_m16: ComputePipeline,
    active_lm_head_s2: ComputePipeline,
    qkvg_norm_rope_paged_q8kv: ComputePipeline,
    kv_build_page_minmax: ComputePipeline,
    fa4_score_cold_pages: ComputePipeline,
    fa4_select_topk_pages: ComputePipeline,
    fa4_gqa_paged_kv: ComputePipeline,
    fa4_gqa_paged_prefill_bq8: ComputePipeline,
    fa4_gqa_reduce_splits: ComputePipeline,
    fa4_commit_branch_b_paged_kv: ComputePipeline,
    deltanet_conv1d_silu: ComputePipeline,
    deltanet_norm_qk_gates: ComputePipeline,
    deltanet_step_verify: ComputePipeline,
    deltanet_rmsnorm_gated: ComputePipeline,
    lora_proj_a_f16: ComputePipeline,
    lora_proj_b_add_f16: ComputePipeline,
    lora_gate_up_swiglu_f16: ComputePipeline,
    swiglu_interleaved_f32: ComputePipeline,
}

impl Pipelines {
    fn load(lib: &MetalLibrary) -> Result<Self> {
        Ok(Self {
            rmsnorm_or_residual: lib.pipeline("rmsnorm_or_residual_f32")?,
            mtp_dual_rmsnorm_concat: lib.pipeline("mtp_dual_rmsnorm_concat_f32")?,
            q4g64_mv_m1: lib.pipeline("q4g64_mv_m1")?,
            q4g64_mv_m4: lib.pipeline("q4g64_mv_m4")?,
            q4g64_mma_m8: lib.pipeline("q4g64_mma_m8")?,
            q4g64_mma_m16: lib.pipeline("q4g64_mma_m16")?,
            q4g64_gemm_prefill: lib.pipeline("q4g64_gemm_simd_prefill")?,
            q4g64_swiglu_m1: lib.pipeline("q4g64_swiglu_m1")?,
            q4g64_swiglu_m4: lib.pipeline("q4g64_swiglu_m4")?,
            q4g64_swiglu_mma_m8: lib.pipeline("q4g64_swiglu_mma_m8")?,
            q4g64_swiglu_mma_m16: lib.pipeline("q4g64_swiglu_mma_m16")?,
            q4g64_swiglu_mma_m32: lib.pipeline("q4g64_swiglu_mma_m32")?,
            active_lm_head_s1_m1: lib.pipeline("active_lm_head_s1_m1")?,
            active_lm_head_mma_m8: lib.pipeline("active_lm_head_mma_m8")?,
            active_lm_head_mma_m16: lib.pipeline("active_lm_head_mma_m16")?,
            active_lm_head_s2: lib.pipeline("active_lm_head_stage2")?,
            qkvg_norm_rope_paged_q8kv: lib.pipeline("qkvg_norm_rope_paged_q8kv")?,
            kv_build_page_minmax: lib.pipeline("kv_build_page_minmax")?,
            fa4_score_cold_pages: lib.pipeline("fa4_score_cold_pages")?,
            fa4_select_topk_pages: lib.pipeline("fa4_select_topk_pages")?,
            fa4_gqa_paged_kv: lib.pipeline("fa4_gqa_paged_kv")?,
            fa4_gqa_paged_prefill_bq8: lib.pipeline("fa4_gqa_paged_prefill_bq8")?,
            fa4_gqa_reduce_splits: lib.pipeline("fa4_gqa_reduce_splits")?,
            fa4_commit_branch_b_paged_kv: lib.pipeline("fa4_commit_branch_b_paged_kv")?,
            deltanet_conv1d_silu: lib.pipeline("deltanet_conv1d_silu")?,
            deltanet_norm_qk_gates: lib.pipeline("deltanet_norm_qk_gates")?,
            deltanet_step_verify: lib.pipeline("deltanet_step_verify")?,
            deltanet_rmsnorm_gated: lib.pipeline("deltanet_rmsnorm_gated")?,
            lora_proj_a_f16: lib.pipeline("lora_proj_a_f16")?,
            lora_proj_b_add_f16: lib.pipeline("lora_proj_b_add_f16")?,
            lora_gate_up_swiglu_f16: lib.pipeline("lora_gate_up_swiglu_f16")?,
            swiglu_interleaved_f32: lib.pipeline("swiglu_interleaved_f32")?,
        })
    }
}

struct DeltaStateSlot {
    conv_committed: MetalBuffer,  // f32 [conv_kernel - 1, conv_dim]
    state_committed: MetalBuffer, // bf16 [hv, dv, dk]
    qkv_logs: [MetalBuffer; 2],   // ping-pong f32 [16, conv_dim]
    k_logs: [MetalBuffer; 2],     // ping-pong f32 [16, hk * dk]
    g_logs: [MetalBuffer; 2],     // ping-pong f32 [16, hv]
    d_logs: [MetalBuffer; 2],     // ping-pong f32 [16, hv * dv]
}

impl DeltaStateSlot {
    fn alloc(device: &MetalDevice, cfg: &ModelConfig) -> Result<Self> {
        let conv_hist = cfg.linear_conv_kernel_dim.saturating_sub(1).max(1);
        let hk = cfg.linear_num_key_heads;
        let hv = cfg.linear_num_value_heads;
        let dk = cfg.linear_key_head_dim;
        let dv = cfg.linear_value_head_dim;
        let k_dim = hk * dk;
        let v_dim = hv * dv;
        let conv_dim = 2 * k_dim + v_dim;
        Ok(Self {
            conv_committed: device.alloc_shared(conv_hist * conv_dim * 4)?,
            state_committed: device.alloc_shared(hv * dv * dk * 2)?,
            qkv_logs: [
                device.alloc_private(16 * conv_dim * 4)?,
                device.alloc_private(16 * conv_dim * 4)?,
            ],
            k_logs: [
                device.alloc_private(16 * k_dim * 4)?,
                device.alloc_private(16 * k_dim * 4)?,
            ],
            g_logs: [
                device.alloc_private(16 * hv * 4)?,
                device.alloc_private(16 * hv * 4)?,
            ],
            d_logs: [
                device.alloc_private(16 * v_dim * 4)?,
                device.alloc_private(16 * v_dim * 4)?,
            ],
        })
    }

    fn clear(&self) {
        self.conv_committed.as_mut_bytes().fill(0);
        self.state_committed.as_mut_bytes().fill(0);
    }
}

struct ScratchBuffers {
    x_cur: MetalBuffer,      // Shared [MAX_BATCH_M, 2560] (CPU writes embeddings, MTP reads h_main!)
    x_norm: MetalBuffer,     // Private [MAX_BATCH_M, 2560]
    proj_big: MetalBuffer,   // Private [MAX_BATCH_M, 18432] (reused for delta_in 12352, qkvg 10240, gate_up 18432!)
    conv_out: MetalBuffer,   // Private [MAX_BATCH_M, 8192]
    g_buf: MetalBuffer,      // Private [MAX_BATCH_M, 32]
    beta_buf: MetalBuffer,   // Private [MAX_BATCH_M, 32]
    attn_mid: MetalBuffer,   // Private [MAX_BATCH_M, 4096] (y_out / attn_out)
    mlp_mid: MetalBuffer,    // Private [MAX_BATCH_M, 9216]
    q_rot: MetalBuffer,      // Private [MAX_BATCH_M, 4096]
    gate_sig: MetalBuffer,   // Private [MAX_BATCH_M, 4096]
    fa4_part_o: MetalBuffer, // Private [MAX_SPLITS, MAX_BATCH_M, 4096]
    fa4_part_ml: MetalBuffer,// Private [MAX_SPLITS, MAX_BATCH_M, 16 * 2]
    mtp_emb_in: MetalBuffer, // Shared  [4, 2560]
    mtp_hid_in: MetalBuffer, // Shared  [4, 2560]
    mtp_concat: MetalBuffer, // Private [MAX_BATCH_M, 5120]
    mtp_x_cur: MetalBuffer,  // Shared  [MAX_BATCH_M, 2560]
    lm_blk_vals: MetalBuffer,// Private [16, max_lm_tgs]
    lm_blk_toks: MetalBuffer,// Private [16, max_lm_tgs]
    lm_out_toks: MetalBuffer,// Shared  [64]
    lm_out_vals: MetalBuffer,// Shared  [64]
    seen_counts: MetalBuffer,// Shared  [vocab_size] u16 (485 KiB, O(1) incremental dirty reset!)
    rope_inv_freq: MetalBuffer, // Shared [32]
    rope_pos_3d: MetalBuffer,   // Shared [MAX_BATCH_M * 4] u32 for 3D M-RoPE during multimodal prefill
    lora_mid: MetalBuffer,   // Private [MAX_BATCH_M, 256] (512 KiB intermediate for Runtime FP16 LoRA)
}

#[derive(Clone, Debug, Serialize)]
pub struct GenerationStats {
    pub text: String,
    pub token_ids: Vec<u32>,
    pub prompt_tokens: usize,
    pub generated_tokens: usize,
    pub prefill_ms: f64,
    pub prefill_tok_per_s: f64,
    pub decode_ms: f64,
    pub main_gpu_ms: f64,
    pub mtp_gpu_ms: f64,
    pub decode_tok_per_s: f64,
    pub sweeps: usize,
    pub mean_accepted_per_sweep: f64,
    pub mtp_drafted: usize,
    pub pld_drafted: usize,
    pub branch_b_hits: usize,
    pub layer_mode: String,
    pub spec_mode: String,
    pub memory: MemorySnapshot,
}

const MAX_TURN_RING: usize = 8;

struct PrefixSnapshot {
    tokens: Vec<u32>,
    mtp_tail_tok: Option<u32>,
    use_mtp: bool,
    pinned_system: bool,
    delta_conv: Vec<Vec<u8>>,
    delta_state: Vec<Vec<u8>>,
}

pub struct Qwen35MetalEngine {
    pub device: MetalDevice,
    queue: CommandQueue,
    pso: Pipelines,
    vision_pso: Option<VisionPipelines>,
    pub manifest: HswManifest,
    pub tokenizer: Tokenizer,
    mmap: Arc<Mmap>,
    model_fingerprint: String,
    shared_gpu_buf: MetalBuffer,
    full_embed_gpu_buf: MetalBuffer,   // Zero-copy UMA buffer over `cpu_embed.embed_full` (Full 248,320 base vocab!)
    active_vocab_bitset: Vec<u64>,     // O(1) check whether a token ID exists in `active_lm_head`
    pub vocab_mode: VocabMode,
    active_use_full_vocab: bool,
    active_sampling: SamplingParams,
    rng: FastRng,
    seen_dirty_ids: Vec<u32>,
    im_end_tok_id: Option<u32>,
    layer_ring: LayerRing,
    pub lora: Option<RuntimeLora>,     // Optional zero-copy FP16 Runtime LoRA sidecar (`.hslora`)
    pub paged_kv: SsdPagedKvPool,      // Tiered 16KB-aligned SSD Paged KV + Sub-Centroids + .hskv overlay
    delta_states: Vec<DeltaStateSlot>, // 24 slots for the 24 GatedDeltaNet layers
    layer_to_slot: Vec<usize>,         // maps layer_idx (0..31) -> GQA slot (0..7) or DeltaStateSlot (0..23)
    scratch: ScratchBuffers,
    max_seq_len: usize,
    log_parity: usize,                 // 0 or 1 ping-pong index for Rank-1 Delta-Log
    pld: PromptLookupDrafter,
    turn_ring: Vec<PrefixSnapshot>,    // Monotonic 8-slot LCP Turn-Tree checkpoint stack (0 extra KV RAM!)
    last_cached_prefix_tokens: usize,
    acc_main_gpu_ms: f64,
    acc_mtp_gpu_ms: f64,
    active_mrope_3d: bool,
    active_rope_pos_delta: i32,
    mrope_h_limit: u32,
    mrope_w_limit: u32,
    active_vis_embeds: Vec<f32>,
    active_vis_slot_map: Vec<i32>,
    active_vis_pos3d: Vec<[u32; 4]>,
}

impl Qwen35MetalEngine {
    pub fn load(
        hsw_path: &Path,
        tokenizer_override: Option<&Path>,
        max_seq_len: usize,
        layer_mode: LayerMode,
    ) -> Result<Self> {
        Self::load_with_kv_budget(
            hsw_path,
            tokenizer_override,
            max_seq_len,
            layer_mode,
            KvBudgetMode::Auto,
        )
    }

    pub fn load_with_kv_budget(
        hsw_path: &Path,
        tokenizer_override: Option<&Path>,
        max_seq_len: usize,
        layer_mode: LayerMode,
        kv_budget: KvBudgetMode,
    ) -> Result<Self> {
        Self::load_with_options(
            hsw_path,
            tokenizer_override,
            None,
            None,
            max_seq_len,
            layer_mode,
            kv_budget,
        )
    }

    pub fn load_with_options(
        hsw_path: &Path,
        tokenizer_override: Option<&Path>,
        lora_override: Option<&Path>,
        lora_scale_override: Option<f32>,
        max_seq_len: usize,
        layer_mode: LayerMode,
        kv_budget: KvBudgetMode,
    ) -> Result<Self> {
        let (manifest, mmap) = load_hsw_mmap(hsw_path)?;
        let tok_path = match tokenizer_override {
            Some(p) => p.to_path_buf(),
            None => {
                let adj = hsw_path.with_extension("tokenizer.json");
                ensure!(
                    adj.exists(),
                    "tokenizer.json not found at {} (pass --tokenizer)",
                    adj.display()
                );
                adj
            }
        };
        let tokenizer = Tokenizer::from_file(&tok_path)
            .map_err(|e| anyhow::anyhow!("failed to load tokenizer {}: {e}", tok_path.display()))?;

        let device = MetalDevice::system_default()?;
        let queue = device.new_command_queue()?;
        let lib = device.new_library_from_bytes(HS_QWEN35_METALLIB)?;
        let pso = Pipelines::load(&lib)?;
        let vision_pso = if manifest.vision.is_some() {
            Some(VisionPipelines::compile(&lib)?)
        } else {
            None
        };
        let (mrope_h_limit, mrope_w_limit) = if let Some(ref vm) = manifest.vision {
            (
                (vm.config.mrope_section[1] * 3) as u32,
                (vm.config.mrope_section[2] * 3) as u32,
            )
        } else {
            (33u32, 30u32)
        };

        if layer_mode == LayerMode::UmaRing {
            madvise_range(
                &mmap,
                manifest.shared_gpu.file_offset,
                manifest.shared_gpu.byte_len,
                libc::POSIX_MADV_WILLNEED,
            );
            madvise_range(
                &mmap,
                manifest.shared_gpu.file_offset,
                manifest.shared_gpu.byte_len,
                libc::POSIX_MADV_RANDOM,
            );
        }
        let shared_gpu_buf = if layer_mode == LayerMode::MetalPrivate {
            let staging = device.wrap_mmap_page_aligned(
                &mmap,
                manifest.shared_gpu.file_offset,
                manifest.shared_gpu.byte_len,
            )?;
            let priv_buf = device.alloc_private(manifest.shared_gpu.byte_len)?;
            let cb = queue.command_buffer()?;
            cb.blit_copy(&staging, 0, &priv_buf, 0, manifest.shared_gpu.byte_len)?;
            cb.commit_and_wait()?;
            drop(staging);
            unsafe {
                let _ = libc::madvise(
                    mmap.as_ptr().add(manifest.shared_gpu.file_offset) as *mut libc::c_void,
                    manifest.shared_gpu.byte_len,
                    libc::MADV_DONTNEED,
                );
            }
            priv_buf
        } else {
            device.wrap_mmap_page_aligned(
                &mmap,
                manifest.shared_gpu.file_offset,
                manifest.shared_gpu.byte_len,
            )?
        };
        let layer_ring = LayerRing::new(
            &device,
            &queue,
            &shared_gpu_buf,
            &mmap,
            &manifest.superblocks,
            layer_mode,
        )?;

        let cfg = &manifest.config;
        let mut gqa_count = 0usize;
        let mut delta_states = Vec::new();
        let mut layer_to_slot = vec![0usize; cfg.num_hidden_layers];
        for sb in &manifest.superblocks {
            for layer in &sb.layers {
                match layer {
                    LayerDesc::DeltaNet(d) => {
                        layer_to_slot[d.layer_idx] = delta_states.len();
                        delta_states.push(DeltaStateSlot::alloc(&device, cfg)?);
                    }
                    LayerDesc::FullGqa(g) => {
                        layer_to_slot[g.layer_idx] = gqa_count;
                        gqa_count += 1;
                    }
                }
            }
        }
        let paged_kv = SsdPagedKvPool::new(
            &device,
            max_seq_len,
            gqa_count,
            cfg.num_key_value_heads,
            cfg.head_dim,
            manifest.shared_gpu.mtp.is_some(),
            kv_budget,
        )?;

        let mut model_fingerprint = compute_model_fingerprint(&mmap, cfg);

        // Auto-discover `<stem>.hslora` next to `.hsw` if `--lora` was not passed explicitly
        let resolved_lora_path = match lora_override {
            Some(p) => Some(p.to_path_buf()),
            None => {
                let adj = hsw_path.with_extension("hslora");
                if adj.exists() { Some(adj) } else { None }
            }
        };
        let lora = match resolved_lora_path {
            Some(ref lp) => {
                let rt = RuntimeLora::load(&device, &queue, lp, cfg, lora_scale_override)?;
                eprintln!(
                    "[LoRA] Active FP16 runtime sidecar: {} ({} pairs, max_rank={}, scale={:.4}, {:.2} MiB zero-copy UMA)",
                    rt.path.display(),
                    rt.manifest.pair_count,
                    rt.manifest.max_rank,
                    rt.manifest.scale,
                    rt.manifest.data_len as f64 / (1024.0 * 1024.0)
                );
                model_fingerprint = format!("{model_fingerprint}-lora-{}", rt.fingerprint);
                Some(rt)
            }
            None => None,
        };

        // Precompute exact FP64 -> FP32 RoPE inverse frequencies from `ModelConfig`
        let rotary_half = cfg.rotary_dim / 2;
        let theta_f64 = cfg.rope_theta as f64;
        let mut inv_freq = vec![0.0f32; rotary_half.max(1)];
        for (i, slot) in inv_freq.iter_mut().take(rotary_half).enumerate() {
            *slot = theta_f64.powf(-(2.0 * i as f64) / (cfg.rotary_dim as f64)) as f32;
        }
        let rope_inv_freq = device.buffer_with_slice(&inv_freq)?;

        let full_embed_gpu_buf = device.wrap_mmap_page_aligned(
            &mmap,
            manifest.cpu_embed.file_offset,
            manifest.cpu_embed.byte_len,
        )?;
        let bitset_words = cfg.vocab_size.div_ceil(64);
        let mut active_vocab_bitset = vec![0u64; bitset_words];
        {
            let ids_off =
                manifest.shared_gpu.file_offset + manifest.shared_gpu.active_token_ids.offset;
            let active_ids = unsafe {
                std::slice::from_raw_parts(
                    mmap.as_ptr().add(ids_off).cast::<u32>(),
                    cfg.active_vocab_size,
                )
            };
            for &tid in active_ids {
                let idx = tid as usize;
                if idx < cfg.vocab_size {
                    active_vocab_bitset[idx >> 6] |= 1u64 << (idx & 63);
                }
            }
        }
        let im_end_tok_id = tokenizer.token_to_id("<|im_end|>");

        let dim = cfg.hidden_size;
        let inter = cfg.intermediate_size;
        let q_dim = cfg.num_attention_heads * cfg.head_dim;
        let kv_dim = cfg.num_key_value_heads * cfg.head_dim;
        let qkvg_dim = 2 * q_dim + 2 * kv_dim;
        let hk = cfg.linear_num_key_heads;
        let hv = cfg.linear_num_value_heads;
        let dk = cfg.linear_key_head_dim;
        let dv = cfg.linear_value_head_dim;
        let conv_dim = (2 * hk * dk + hv * dv).max(1);
        let v_dim = hv * dv;
        let delta_in_dim = conv_dim + v_dim + 2 * hv;
        let proj_big_dim = (2 * inter).max(qkvg_dim).max(delta_in_dim);
        let max_attn_mid = q_dim.max(v_dim).max(1);

        let max_lm_tgs = cfg.vocab_size.div_ceil(8);
        let scratch = ScratchBuffers {
            x_cur: device.alloc_shared(MAX_BATCH_M * dim * 4)?,
            x_norm: device.alloc_private(MAX_BATCH_M * dim * 4)?,
            proj_big: device.alloc_private(MAX_BATCH_M * proj_big_dim * 4)?,
            conv_out: device.alloc_private(MAX_BATCH_M * conv_dim * 4)?,
            g_buf: device.alloc_private(MAX_BATCH_M * hv.max(1) * 4)?,
            beta_buf: device.alloc_private(MAX_BATCH_M * hv.max(1) * 4)?,
            attn_mid: device.alloc_private(MAX_BATCH_M * max_attn_mid * 4)?,
            mlp_mid: device.alloc_private(MAX_BATCH_M * inter * 4)?,
            q_rot: device.alloc_private(MAX_BATCH_M * q_dim * 4)?,
            gate_sig: device.alloc_private(MAX_BATCH_M * q_dim * 4)?,
            fa4_part_o: device.alloc_private(MAX_SPLITS * 16 * q_dim * 4)?,
            fa4_part_ml: device.alloc_private(MAX_SPLITS * 16 * cfg.num_attention_heads * 8)?,
            mtp_emb_in: device.alloc_shared(MAX_BATCH_M * dim * 4)?,
            mtp_hid_in: device.alloc_shared(16 * dim * 4)?,
            mtp_concat: device.alloc_private(MAX_BATCH_M * (2 * dim) * 4)?,
            mtp_x_cur: device.alloc_shared(MAX_BATCH_M * dim * 4)?,
            lm_blk_vals: device.alloc_private(16 * max_lm_tgs * 4)?,
            lm_blk_toks: device.alloc_private(16 * max_lm_tgs * 4)?,
            lm_out_toks: device.alloc_shared(64 * 4)?,
            lm_out_vals: device.alloc_shared(64 * 4)?,
            seen_counts: device.alloc_shared(cfg.vocab_size * 2)?,
            rope_inv_freq,
            rope_pos_3d: device.alloc_shared(MAX_BATCH_M * 16)?,
            lora_mid: device.alloc_private(3 * LORA_MID_SLOT_BYTES)?,
        };
        scratch.seen_counts.as_mut_bytes().fill(0);
        scratch.rope_pos_3d.as_mut_bytes().fill(0);

        let pld = PromptLookupDrafter::new();
        Ok(Self {
            device,
            queue,
            pso,
            vision_pso,
            manifest,
            tokenizer,
            mmap,
            model_fingerprint,
            shared_gpu_buf,
            full_embed_gpu_buf,
            active_vocab_bitset,
            vocab_mode: VocabMode::Auto,
            active_use_full_vocab: false,
            active_sampling: SamplingParams::default(),
            rng: FastRng::new(0),
            seen_dirty_ids: Vec::with_capacity(4096),
            im_end_tok_id,
            layer_ring,
            lora,
            paged_kv,
            delta_states,
            layer_to_slot,
            scratch,
            max_seq_len,
            log_parity: 0,
            pld,
            turn_ring: Vec::with_capacity(MAX_TURN_RING),
            last_cached_prefix_tokens: 0,
            acc_main_gpu_ms: 0.0,
            acc_mtp_gpu_ms: 0.0,
            active_mrope_3d: false,
            active_rope_pos_delta: 0,
            mrope_h_limit,
            mrope_w_limit,
            active_vis_embeds: Vec::new(),
            active_vis_slot_map: Vec::new(),
            active_vis_pos3d: Vec::new(),
        })
    }

    pub fn reset_state(&mut self) {
        for ds in &self.delta_states {
            ds.clear();
        }
        self.paged_kv.reset_session();
        self.turn_ring.clear();
        self.clear_seen_counts();
        self.log_parity = 0;
        self.acc_main_gpu_ms = 0.0;
        self.acc_mtp_gpu_ms = 0.0;
    }

    #[inline]
    fn clear_seen_counts(&mut self) {
        if self.seen_dirty_ids.is_empty() {
            return;
        }
        let counts = self.scratch.seen_counts.as_mut_slice::<u16>();
        for &tid in &self.seen_dirty_ids {
            if let Some(slot) = counts.get_mut(tid as usize) {
                *slot = 0;
            }
        }
        self.seen_dirty_ids.clear();
    }

    #[inline]
    fn record_seen_tokens(&mut self, toks: &[u32]) {
        if !self.active_sampling.has_penalties() {
            return;
        }
        let counts = self.scratch.seen_counts.as_mut_slice::<u16>();
        for &tid in toks {
            if let Some(slot) = counts.get_mut(tid as usize) {
                if *slot == 0 {
                    self.seen_dirty_ids.push(tid);
                }
                *slot = slot.saturating_add(1);
            }
        }
    }

    #[inline]
    fn resolve_use_full_vocab(&self, prompt_tokens: &[u32]) -> bool {
        if self.manifest.config.active_vocab_size >= self.manifest.config.vocab_size {
            return true;
        }
        match self.vocab_mode {
            VocabMode::Full => true,
            VocabMode::Active => false,
            VocabMode::Auto => prompt_tokens.iter().any(|&tid| {
                let idx = tid as usize;
                let word = self.active_vocab_bitset.get(idx >> 6).copied().unwrap_or(0);
                ((word >> (idx & 63)) & 1) == 0
            }),
        }
    }

    fn push_turn_snapshot(
        &mut self,
        prefix_tokens: &[u32],
        mtp_tail_tok: Option<u32>,
        use_mtp: bool,
        pinned_system: bool,
    ) {
        if prefix_tokens.len() < 16 {
            return;
        }
        if let Some(existing) = self
            .turn_ring
            .iter_mut()
            .find(|s| s.tokens.len() == prefix_tokens.len())
        {
            existing.tokens.clear();
            existing.tokens.extend_from_slice(prefix_tokens);
            existing.mtp_tail_tok = mtp_tail_tok;
            existing.use_mtp = use_mtp;
            existing.pinned_system |= pinned_system;
            for (i, ds) in self.delta_states.iter().enumerate() {
                existing.delta_conv[i].copy_from_slice(ds.conv_committed.as_bytes());
                existing.delta_state[i].copy_from_slice(ds.state_committed.as_bytes());
            }
            return;
        }

        let mut delta_conv = Vec::with_capacity(self.delta_states.len());
        let mut delta_state = Vec::with_capacity(self.delta_states.len());
        for ds in &self.delta_states {
            delta_conv.push(ds.conv_committed.as_bytes().to_vec());
            delta_state.push(ds.state_committed.as_bytes().to_vec());
        }
        if self.turn_ring.len() >= MAX_TURN_RING {
            // Keep pinned system+tools checkpoint at slot 0; evict oldest non-pinned turn!
            let evict_idx = self
                .turn_ring
                .iter()
                .position(|s| !s.pinned_system)
                .unwrap_or(0);
            self.turn_ring.remove(evict_idx);
        }
        self.turn_ring.push(PrefixSnapshot {
            tokens: prefix_tokens.to_vec(),
            mtp_tail_tok,
            use_mtp,
            pinned_system,
            delta_conv,
            delta_state,
        });
        self.turn_ring.sort_by_key(|s| s.tokens.len());
    }

    /// Finds the Longest Common Token Prefix (`LCP`) across the monotonic 8-slot Turn-Tree ring
    /// and restores all 24 `DeltaNet` recurrent states in `< 0.35 ms` while keeping `session_kv_buf[0..s_len]`!
    fn try_restore_lcp_snapshot(&mut self, prompt_tokens: &[u32], use_mtp: bool) -> usize {
        let mut best_idx: Option<usize> = None;
        for (idx, snap) in self.turn_ring.iter().enumerate().rev() {
            let s_len = snap.tokens.len();
            if snap.use_mtp != use_mtp
                || s_len == 0
                || prompt_tokens.len() <= s_len
                || prompt_tokens[..s_len] != snap.tokens[..]
            {
                continue;
            }
            if use_mtp && snap.mtp_tail_tok != Some(prompt_tokens[s_len]) {
                continue;
            }
            best_idx = Some(idx);
            break;
        }
        let Some(win_idx) = best_idx else {
            return 0;
        };
        let s_len = self.turn_ring[win_idx].tokens.len();
        for (i, ds) in self.delta_states.iter().enumerate() {
            ds.conv_committed
                .as_mut_bytes()
                .copy_from_slice(&self.turn_ring[win_idx].delta_conv[i]);
            ds.state_committed
                .as_mut_bytes()
                .copy_from_slice(&self.turn_ring[win_idx].delta_state[i]);
        }
        // Maintain monotonic KV-prefix invariant: drop any later branch snapshots > `s_len`
        // whose KV slots `[s_len..]` are about to be overwritten by the new branch!
        self.turn_ring.retain(|s| s.tokens.len() <= s_len);
        self.log_parity = 0;
        self.acc_main_gpu_ms = 0.0;
        self.acc_mtp_gpu_ms = 0.0;
        s_len
    }

    pub fn memory_snapshot(&self) -> Result<MemorySnapshot> {
        query_memory(self.device.current_allocated_size())
    }

    /// Gathers `tokens` (`1..=MAX_BATCH_M`) directly from the CPU-only `mmap` `CpuEmbedSegment`
    /// into `dst_f32` (`[tokens.len(), 2560]`) using ARM64 NEON (`0` bytes GPU RAM for 248K vocab!).
    fn gather_embeddings_cpu_neon(&self, tokens: &[u32], dst_f32: &mut [f32]) {
        let cols = self.manifest.config.hidden_size;
        let w_stride = cols / 8;
        let sb_stride = (cols / QUANT_GROUP_SIZE) * 2;

        let seg_base = self.manifest.cpu_embed.file_offset;
        let w_slice = &self.manifest.cpu_embed.embed_full.weights;
        let sb_slice = &self.manifest.cpu_embed.embed_full.scales_biases;

        let w_all = unsafe {
            std::slice::from_raw_parts(
                self.mmap.as_ptr().add(seg_base + w_slice.offset).cast::<u32>(),
                w_slice.len / 4,
            )
        };
        let sb_all = unsafe {
            std::slice::from_raw_parts(
                self.mmap
                    .as_ptr()
                    .add(seg_base + sb_slice.offset)
                    .cast::<u16>(),
                sb_slice.len / 2,
            )
        };

        for (m, &tok) in tokens.iter().enumerate() {
            let r = (tok as usize).min(self.manifest.config.vocab_size - 1);
            dequant_q4g64_row_to_f32_neon(
                &w_all[r * w_stride..(r + 1) * w_stride],
                &sb_all[r * sb_stride..(r + 1) * sb_stride],
                &mut dst_f32[m * cols..(m + 1) * cols],
            );
        }
    }

    #[inline]
    fn encode_q4_linear(
        &self,
        enc: &ComputeEncoder<'_>,
        x_in: &MetalBuffer,
        seg_buf: &MetalBuffer,
        q4: &Q4G64Desc,
        y_out: &MetalBuffer,
        num_tokens: usize,
        add_to_out: bool,
    ) {
        let rows = q4.weights.rows;
        let cols = q4.weights.cols * 8;
        let params = Q4GemmParams {
            rows: rows as u32,
            cols: cols as u32,
            num_tokens: num_tokens as u32,
            add_to_out: u32::from(add_to_out),
        };
        if num_tokens == 1 {
            enc.set_pipeline(&self.pso.q4g64_mv_m1);
            enc.set_buffer(0, x_in, 0);
            enc.set_buffer(1, seg_buf, q4.weights.offset);
            enc.set_buffer(2, seg_buf, q4.scales_biases.offset);
            enc.set_buffer(3, y_out, 0);
            enc.set_bytes(4, &params);
            enc.dispatch_threadgroups(MtlSize::d1(rows.div_ceil(8)), MtlSize::d1(64));
        } else if num_tokens <= 4 {
            enc.set_pipeline(&self.pso.q4g64_mv_m4);
            enc.set_buffer(0, x_in, 0);
            enc.set_buffer(1, seg_buf, q4.weights.offset);
            enc.set_buffer(2, seg_buf, q4.scales_biases.offset);
            enc.set_buffer(3, y_out, 0);
            enc.set_bytes(4, &params);
            enc.dispatch_threadgroups(MtlSize::d1(rows.div_ceil(8)), MtlSize::d1(64));
        } else if num_tokens <= 8 {
            enc.set_pipeline(&self.pso.q4g64_mma_m8);
            enc.set_buffer(0, x_in, 0);
            enc.set_buffer(1, seg_buf, q4.weights.offset);
            enc.set_buffer(2, seg_buf, q4.scales_biases.offset);
            enc.set_buffer(3, y_out, 0);
            enc.set_bytes(4, &params);
            enc.dispatch_threadgroups(MtlSize::d2(rows.div_ceil(16), 1), MtlSize::d1(64));
        } else if num_tokens <= 16 {
            enc.set_pipeline(&self.pso.q4g64_mma_m16);
            enc.set_buffer(0, x_in, 0);
            enc.set_buffer(1, seg_buf, q4.weights.offset);
            enc.set_buffer(2, seg_buf, q4.scales_biases.offset);
            enc.set_buffer(3, y_out, 0);
            enc.set_bytes(4, &params);
            enc.dispatch_threadgroups(MtlSize::d2(rows.div_ceil(16), 1), MtlSize::d1(64));
        } else {
            enc.set_pipeline(&self.pso.q4g64_gemm_prefill);
            enc.set_buffer(0, x_in, 0);
            enc.set_buffer(1, seg_buf, q4.weights.offset);
            enc.set_buffer(2, seg_buf, q4.scales_biases.offset);
            enc.set_buffer(3, y_out, 0);
            enc.set_bytes(4, &params);
            enc.dispatch_threadgroups(
                MtlSize::d2(rows.div_ceil(64), num_tokens.div_ceil(32)),
                MtlSize::d1(64),
            );
        }
    }

    /// Stage 1 of Runtime FP16 LoRA (`mid[slot] = x_in @ A^T`).
    /// Has ZERO dependency on sibling Q4 GEMMs reading the same `x_in`, so it runs concurrently
    /// before a single shared `memory_barrier_buffers()`.
    #[inline]
    fn encode_lora_stage_a(
        &self,
        enc: &ComputeEncoder<'_>,
        x_in: &MetalBuffer,
        pair: &LoraPairDesc,
        mid_slot: usize,
        num_tokens: usize,
    ) {
        let Some(ref lora) = self.lora else {
            return;
        };
        let params = LoraParams {
            rows: pair.rows as u32,
            cols: pair.cols as u32,
            rank: pair.rank as u32,
            num_tokens: num_tokens as u32,
            out_stride: 0,
            row_offset: 0,
            row_step: 1,
            scale: pair.scale,
        };
        enc.set_pipeline(&self.pso.lora_proj_a_f16);
        enc.set_buffer(0, x_in, 0);
        enc.set_buffer(1, &lora.gpu_buf, pair.a_offset);
        enc.set_buffer(2, &self.scratch.lora_mid, mid_slot * LORA_MID_SLOT_BYTES);
        enc.set_bytes(3, &params);
        enc.dispatch_threadgroups(
            MtlSize::d2(pair.rank, num_tokens.div_ceil(4)),
            MtlSize::d1(32),
        );
    }

    /// Stage 2 of Runtime FP16 LoRA (`y_inout[row_offset + row*row_step] += scale * mid[slot] @ B^T`).
    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn encode_lora_stage_b(
        &self,
        enc: &ComputeEncoder<'_>,
        pair: &LoraPairDesc,
        mid_slot: usize,
        y_inout: &MetalBuffer,
        out_stride: usize,
        row_offset: usize,
        row_step: usize,
        num_tokens: usize,
    ) {
        let Some(ref lora) = self.lora else {
            return;
        };
        let params = LoraParams {
            rows: pair.rows as u32,
            cols: pair.cols as u32,
            rank: pair.rank as u32,
            num_tokens: num_tokens as u32,
            out_stride: out_stride as u32,
            row_offset: row_offset as u32,
            row_step: row_step as u32,
            scale: pair.scale,
        };
        enc.set_pipeline(&self.pso.lora_proj_b_add_f16);
        enc.set_buffer(0, &self.scratch.lora_mid, mid_slot * LORA_MID_SLOT_BYTES);
        enc.set_buffer(1, &lora.gpu_buf, pair.b_t_offset);
        enc.set_buffer(2, y_inout, 0);
        enc.set_bytes(3, &params);
        enc.dispatch_threadgroups(
            MtlSize::d2(pair.rows.div_ceil(64), num_tokens.div_ceil(4)),
            MtlSize::d1(64),
        );
    }

    #[inline]
    #[allow(clippy::too_many_arguments)]
    fn encode_swiglu_mlp(
        &self,
        enc: &ComputeEncoder<'_>,
        x_cur: &MetalBuffer,
        seg_buf: &MetalBuffer,
        post_norm: &TensorSlice,
        w_gate_up: &Q4G64Desc,
        w_down: &Q4G64Desc,
        layer_lora: Option<&LayerLoraDesc>,
        num_tokens: usize,
    ) {
        let dim = self.manifest.config.hidden_size;
        let rn_params = RmsNormParams {
            dim: dim as u32,
            num_tokens: num_tokens as u32,
            eps: self.manifest.config.rms_norm_eps,
            add_residual: 0,
        };
        enc.set_pipeline(&self.pso.rmsnorm_or_residual);
        enc.set_buffer(0, x_cur, 0);
        enc.set_buffer(1, x_cur, 0);
        enc.set_buffer(2, seg_buf, post_norm.offset);
        enc.set_buffer(3, &self.scratch.x_norm, 0);
        enc.set_bytes(4, &rn_params);
        enc.dispatch_threadgroups(MtlSize::d1(num_tokens), MtlSize::d1(256));
        enc.memory_barrier_buffers();

        if let Some(ll) = layer_lora.filter(|l| l.has_gate_or_up()) {
            let out_dim = w_gate_up.weights.rows / 2;
            let gu_stride = w_gate_up.weights.rows;
            // Launch Q4 gate_up GEMM + Stage-A LoRA for gate (slot 0) & up (slot 1) CONCURRENTLY!
            self.encode_q4_linear(
                enc,
                &self.scratch.x_norm,
                seg_buf,
                w_gate_up,
                &self.scratch.proj_big,
                num_tokens,
                false,
            );
            if let Some(ref gp) = ll.gate_proj {
                self.encode_lora_stage_a(enc, &self.scratch.x_norm, gp, 0, num_tokens);
            }
            if let Some(ref up) = ll.up_proj {
                self.encode_lora_stage_a(enc, &self.scratch.x_norm, up, 1, num_tokens);
            }
            enc.memory_barrier_buffers();

            let can_fuse = ll.gate_proj.map_or(true, |p| p.rank <= 128)
                && ll.up_proj.map_or(true, |p| p.rank <= 128);
            if can_fuse {
                if let Some(ref lora) = self.lora {
                    let g_off = ll.gate_proj.map_or(0, |p| p.b_t_offset);
                    let u_off = ll.up_proj.map_or(0, |p| p.b_t_offset);
                    let fparams = LoraGateUpSwiGluParams {
                        out_dim: out_dim as u32,
                        num_tokens: num_tokens as u32,
                        gate_rank: ll.gate_proj.map_or(0, |p| p.rank as u32),
                        up_rank: ll.up_proj.map_or(0, |p| p.rank as u32),
                        gate_scale: ll.gate_proj.map_or(0.0, |p| p.scale),
                        up_scale: ll.up_proj.map_or(0.0, |p| p.scale),
                        pad0: 0,
                        pad1: 0,
                    };
                    enc.set_pipeline(&self.pso.lora_gate_up_swiglu_f16);
                    enc.set_buffer(0, &self.scratch.proj_big, 0);
                    enc.set_buffer(1, &self.scratch.lora_mid, 0);
                    enc.set_buffer(2, &lora.gpu_buf, g_off);
                    enc.set_buffer(3, &self.scratch.lora_mid, LORA_MID_SLOT_BYTES);
                    enc.set_buffer(4, &lora.gpu_buf, u_off);
                    enc.set_buffer(5, &self.scratch.mlp_mid, 0);
                    enc.set_bytes(6, &fparams);
                    enc.dispatch_threadgroups(
                        MtlSize::d2(out_dim.div_ceil(64), num_tokens.div_ceil(4)),
                        MtlSize::d1(64),
                    );
                    enc.memory_barrier_buffers();
                }
            } else {
                if let Some(ref gp) = ll.gate_proj {
                    self.encode_lora_stage_b(enc, gp, 0, &self.scratch.proj_big, gu_stride, 0, 2, num_tokens);
                }
                if let Some(ref up) = ll.up_proj {
                    self.encode_lora_stage_b(enc, up, 1, &self.scratch.proj_big, gu_stride, 1, 2, num_tokens);
                }
                enc.memory_barrier_buffers();
                let sw_params = SwiGluInterleavedParams {
                    out_dim: out_dim as u32,
                    num_tokens: num_tokens as u32,
                    pad0: 0,
                    pad1: 0,
                };
                enc.set_pipeline(&self.pso.swiglu_interleaved_f32);
                enc.set_buffer(0, &self.scratch.proj_big, 0);
                enc.set_buffer(1, &self.scratch.mlp_mid, 0);
                enc.set_bytes(2, &sw_params);
                enc.dispatch_threadgroups(
                    MtlSize::d2(out_dim.div_ceil(256), num_tokens),
                    MtlSize::d1(256),
                );
                enc.memory_barrier_buffers();
            }
        } else {
            self.encode_q4_swiglu_only(enc, seg_buf, w_gate_up, num_tokens);
            enc.memory_barrier_buffers();
        }

        // Launch Q4 `w_down` + Stage-A LoRA `down_proj` CONCURRENTLY before one barrier!
        self.encode_q4_linear(
            enc,
            &self.scratch.mlp_mid,
            seg_buf,
            w_down,
            x_cur,
            num_tokens,
            true,
        );
        if let Some(ref dp) = layer_lora.and_then(|l| l.down_proj) {
            self.encode_lora_stage_a(enc, &self.scratch.mlp_mid, dp, 0, num_tokens);
            enc.memory_barrier_buffers();
            self.encode_lora_stage_b(enc, dp, 0, x_cur, dim, 0, 1, num_tokens);
        }
        enc.memory_barrier_buffers();
    }

    #[inline]
    fn encode_q4_swiglu_only(
        &self,
        enc: &ComputeEncoder<'_>,
        seg_buf: &MetalBuffer,
        w_gate_up: &Q4G64Desc,
        num_tokens: usize,
    ) {
        let gu_params = Q4GemmParams {
            rows: w_gate_up.weights.rows as u32,
            cols: (w_gate_up.weights.cols * 8) as u32,
            num_tokens: num_tokens as u32,
            add_to_out: 0,
        };
        let out_dim = w_gate_up.weights.rows / 2; // 9216
        if num_tokens == 1 {
            enc.set_pipeline(&self.pso.q4g64_swiglu_m1);
            enc.set_buffer(0, &self.scratch.x_norm, 0);
            enc.set_buffer(1, seg_buf, w_gate_up.weights.offset);
            enc.set_buffer(2, seg_buf, w_gate_up.scales_biases.offset);
            enc.set_buffer(3, &self.scratch.mlp_mid, 0);
            enc.set_bytes(4, &gu_params);
            enc.dispatch_threadgroups(MtlSize::d1(out_dim.div_ceil(4)), MtlSize::d1(64));
        } else if num_tokens <= 4 {
            enc.set_pipeline(&self.pso.q4g64_swiglu_m4);
            enc.set_buffer(0, &self.scratch.x_norm, 0);
            enc.set_buffer(1, seg_buf, w_gate_up.weights.offset);
            enc.set_buffer(2, seg_buf, w_gate_up.scales_biases.offset);
            enc.set_buffer(3, &self.scratch.mlp_mid, 0);
            enc.set_bytes(4, &gu_params);
            enc.dispatch_threadgroups(MtlSize::d1(out_dim.div_ceil(4)), MtlSize::d1(64));
        } else if num_tokens <= 8 {
            enc.set_pipeline(&self.pso.q4g64_swiglu_mma_m8);
            enc.set_buffer(0, &self.scratch.x_norm, 0);
            enc.set_buffer(1, seg_buf, w_gate_up.weights.offset);
            enc.set_buffer(2, seg_buf, w_gate_up.scales_biases.offset);
            enc.set_buffer(3, &self.scratch.mlp_mid, 0);
            enc.set_bytes(4, &gu_params);
            enc.dispatch_threadgroups(MtlSize::d2(out_dim.div_ceil(8), 1), MtlSize::d1(64));
        } else if num_tokens <= 16 {
            enc.set_pipeline(&self.pso.q4g64_swiglu_mma_m16);
            enc.set_buffer(0, &self.scratch.x_norm, 0);
            enc.set_buffer(1, seg_buf, w_gate_up.weights.offset);
            enc.set_buffer(2, seg_buf, w_gate_up.scales_biases.offset);
            enc.set_buffer(3, &self.scratch.mlp_mid, 0);
            enc.set_bytes(4, &gu_params);
            enc.dispatch_threadgroups(MtlSize::d2(out_dim.div_ceil(8), 1), MtlSize::d1(64));
        } else {
            enc.set_pipeline(&self.pso.q4g64_swiglu_mma_m32);
            enc.set_buffer(0, &self.scratch.x_norm, 0);
            enc.set_buffer(1, seg_buf, w_gate_up.weights.offset);
            enc.set_buffer(2, seg_buf, w_gate_up.scales_biases.offset);
            enc.set_buffer(3, &self.scratch.mlp_mid, 0);
            enc.set_bytes(4, &gu_params);
            enc.dispatch_threadgroups(
                MtlSize::d2(out_dim.div_ceil(32), num_tokens.div_ceil(32)),
                MtlSize::d1(64),
            );
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_full_gqa_layer(
        &self,
        enc: &ComputeEncoder<'_>,
        x_cur: &MetalBuffer,
        seg_buf: &MetalBuffer,
        desc: &FullGqaLayerDesc,
        layer_slot: usize,
        start_pos: usize,
        num_tokens: usize,
        branch_parent: usize,
        branch_split: usize,
        use_sparse: bool,
        num_active_pages: usize,
        layer_lora: Option<&LayerLoraDesc>,
    ) {
        let dim = self.manifest.config.hidden_size;
        let rn_params = RmsNormParams {
            dim: dim as u32,
            num_tokens: num_tokens as u32,
            eps: self.manifest.config.rms_norm_eps,
            add_residual: 0,
        };
        enc.set_pipeline(&self.pso.rmsnorm_or_residual);
        enc.set_buffer(0, x_cur, 0);
        enc.set_buffer(1, x_cur, 0);
        enc.set_buffer(2, seg_buf, desc.input_norm.offset);
        enc.set_buffer(3, &self.scratch.x_norm, 0);
        enc.set_bytes(4, &rn_params);
        enc.dispatch_threadgroups(MtlSize::d1(num_tokens), MtlSize::d1(256));
        enc.memory_barrier_buffers();

        let cfg = &self.manifest.config;
        let num_q_heads = cfg.num_attention_heads;
        let num_kv_heads = cfg.num_key_value_heads;
        let head_dim = cfg.head_dim;
        let gqa_ratio = (num_q_heads / num_kv_heads).max(1);
        let qkvg_stride = (2 * num_q_heads + 2 * num_kv_heads) * head_dim;

        // QKV+Gate fused projection + Stage-A LoRA (q/k/v) CONCURRENTLY before one barrier!
        self.encode_q4_linear(
            enc,
            &self.scratch.x_norm,
            seg_buf,
            &desc.w_qkvg,
            &self.scratch.proj_big,
            num_tokens,
            false,
        );
        let has_qkv_lora = layer_lora.is_some_and(|l| l.q_proj.is_some() || l.k_proj.is_some() || l.v_proj.is_some());
        if let Some(ll) = layer_lora.filter(|_| has_qkv_lora) {
            if let Some(ref qp) = ll.q_proj {
                self.encode_lora_stage_a(enc, &self.scratch.x_norm, qp, 0, num_tokens);
            }
            if let Some(ref kp) = ll.k_proj {
                self.encode_lora_stage_a(enc, &self.scratch.x_norm, kp, 1, num_tokens);
            }
            if let Some(ref vp) = ll.v_proj {
                self.encode_lora_stage_a(enc, &self.scratch.x_norm, vp, 2, num_tokens);
            }
            enc.memory_barrier_buffers();
            let q_rows = 2 * num_q_heads * head_dim;
            let kv_rows = num_kv_heads * head_dim;
            if let Some(ref qp) = ll.q_proj {
                self.encode_lora_stage_b(enc, qp, 0, &self.scratch.proj_big, qkvg_stride, 0, 1, num_tokens);
            }
            if let Some(ref kp) = ll.k_proj {
                self.encode_lora_stage_b(enc, kp, 1, &self.scratch.proj_big, qkvg_stride, q_rows, 1, num_tokens);
            }
            if let Some(ref vp) = ll.v_proj {
                self.encode_lora_stage_b(enc, vp, 2, &self.scratch.proj_big, qkvg_stride, q_rows + kv_rows, 1, num_tokens);
            }
        }
        enc.memory_barrier_buffers();
        let base_frozen = self.paged_kv.base_frozen_pages() as u32;
        let num_slots = self.paged_kv.num_slots as u32;
        let kv_page_bytes = self.paged_kv.kv_page_bytes as u32;
        let kv_vq_off = self.paged_kv.kv_vq_off as u32;
        let kv_ks_off = self.paged_kv.kv_ks_off as u32;
        let kv_vs_off = self.paged_kv.kv_vs_off as u32;

        // Fused q_norm + k_norm + Partial Split-Half RoPE + gate sigmoid + Paged Q8_0 KV write
        let prep_params = PagedQkvgPrepParams {
            num_tokens: num_tokens as u32,
            start_pos: start_pos as u32,
            eps: cfg.rms_norm_eps,
            branch_split: branch_split as u32,
            branch_parent: branch_parent as u32,
            base_frozen_pages: base_frozen,
            layer_slot: layer_slot as u32,
            num_slots,
            num_q_heads: num_q_heads as u32,
            num_kv_heads: num_kv_heads as u32,
            head_dim: head_dim as u32,
            rotary_half: (cfg.rotary_dim / 2) as u32,
            qkvg_stride: qkvg_stride as u32,
            kv_page_bytes,
            kv_vq_off,
            kv_ks_off,
            kv_vs_off,
            use_mrope_3d: u32::from(self.active_mrope_3d),
            rope_pos_delta: self.active_rope_pos_delta,
            mrope_h_limit: self.mrope_h_limit,
            mrope_w_limit: self.mrope_w_limit,
        };
        enc.set_pipeline(&self.pso.qkvg_norm_rope_paged_q8kv);
        enc.set_buffer(0, &self.scratch.proj_big, 0);
        enc.set_buffer(1, seg_buf, desc.q_norm_w.offset);
        enc.set_buffer(2, seg_buf, desc.k_norm_w.offset);
        enc.set_buffer(3, &self.scratch.rope_inv_freq, 0);
        enc.set_buffer(4, &self.scratch.q_rot, 0);
        enc.set_buffer(5, &self.scratch.gate_sig, 0);
        enc.set_buffer(6, &self.paged_kv.session_kv_buf, 0);
        enc.set_buffer(7, &self.paged_kv.branch_b_scratch_buf, 0);
        enc.set_bytes(8, &prep_params);
        enc.set_buffer(9, &self.scratch.rope_pos_3d, 0);
        enc.dispatch_threadgroups(
            MtlSize::d2(num_q_heads + num_kv_heads, num_tokens),
            MtlSize::d1(32),
        );
        enc.memory_barrier_buffers();

        // Update exact channel-wise 8-token sub-centroids ONLY if sparse KV can ever activate
        // (saves 9 kernel dispatches + 9 full GPU barriers per sweep on standard <= 32K contexts!).
        let valid_end = start_pos + branch_split;
        if use_sparse || self.paged_kv.budget_mode.use_sparse(self.max_seq_len) {
            let first_page = start_pos / KV_PAGE_TOKENS;
            let last_page = valid_end.saturating_sub(1) / KV_PAGE_TOKENS;
            let num_pages_touched = (last_page - first_page + 1).max(1);
            let bound_params = KvBoundBuildParams {
                first_page: first_page as u32,
                num_pages_touched: num_pages_touched as u32,
                valid_tokens_end: valid_end as u32,
                base_frozen_pages: base_frozen,
                layer_slot: layer_slot as u32,
                num_slots,
                num_kv_heads: num_kv_heads as u32,
                head_dim: head_dim as u32,
                kv_page_bytes,
                kv_ks_off,
            };
            enc.set_pipeline(&self.pso.kv_build_page_minmax);
            enc.set_buffer(0, self.paged_kv.base_kv_buffer(), 0);
            enc.set_buffer(1, &self.paged_kv.session_kv_buf, 0);
            enc.set_buffer(2, &self.paged_kv.page_bounds_buf, 0);
            enc.set_bytes(3, &bound_params);
            enc.dispatch_threadgroups(
                MtlSize::d2(num_kv_heads, num_pages_touched),
                MtlSize::d1(head_dim),
            );
            enc.memory_barrier_buffers();
        }

        // Above 32K (or >4.2K in `Sparse32`), score cold pages via 8-sub-centroid cosine & select Top-32!
        if use_sparse {
            let total_pages = valid_end.div_ceil(KV_PAGE_TOKENS);
            let sink_end = SINK_PAGES.min(total_pages);
            let hot_start = total_pages.saturating_sub(HOT_WINDOW_PAGES).max(sink_end);
            let num_cold = hot_start.saturating_sub(sink_end);
            let d_per_lane = (head_dim / 32).max(1);
            let rotary_lanes = cfg.rotary_dim / d_per_lane;
            let score_params = KvPageScoreParams {
                num_tokens: num_tokens as u32,
                branch_split: branch_split as u32,
                cold_start_page: sink_end as u32,
                hot_start_page: hot_start as u32,
                total_pages: total_pages as u32,
                top_k: SPARSE_COLD_TOPK as u32,
                layer_slot: layer_slot as u32,
                num_slots,
                num_q_heads: num_q_heads as u32,
                num_kv_heads: num_kv_heads as u32,
                head_dim: head_dim as u32,
                rotary_lanes: rotary_lanes as u32,
            };
            if num_cold > 0 {
                enc.set_pipeline(&self.pso.fa4_score_cold_pages);
                enc.set_buffer(0, &self.scratch.q_rot, 0);
                enc.set_buffer(1, &self.paged_kv.page_bounds_buf, 0);
                enc.set_buffer(2, &self.paged_kv.page_scores_buf, 0);
                enc.set_bytes(3, &score_params);
                enc.dispatch_threadgroups(
                    MtlSize::d1(num_cold),
                    MtlSize::d1(num_kv_heads * 32),
                );
                enc.memory_barrier_buffers();
            }
            enc.set_pipeline(&self.pso.fa4_select_topk_pages);
            enc.set_buffer(0, &self.paged_kv.page_scores_buf, 0);
            enc.set_buffer(1, &self.paged_kv.active_pages_buf, 0);
            enc.set_bytes(2, &score_params);
            enc.dispatch_threadgroups(MtlSize::d1(1), MtlSize::d1(256));
            enc.memory_barrier_buffers();
        }

        // FlashAttention-4 Paged Dispatch:
        // - For prefill (`num_tokens > 16 && branch_split == num_tokens`), use `fa4_gqa_paged_prefill_bq8`
        //   (`BQ = 8` queries x `gqa_ratio` heads sharing every SRAM KV load).
        // - For decode / speculative tree (`num_tokens <= 16`), use Split-KV `fa4_gqa_paged_kv`.
        let is_prefill_tiled = num_tokens > 16 && branch_split == num_tokens;
        debug_assert!(is_prefill_tiled || num_tokens <= 16);
        let num_splits = if !is_prefill_tiled && num_tokens <= 16 {
            num_active_pages.clamp(2, MAX_SPLITS)
        } else {
            1
        };
        let fa4_params = Fa4PagedParams {
            num_tokens: num_tokens as u32,
            start_pos: start_pos as u32,
            num_active_pages: num_active_pages as u32,
            num_splits: num_splits as u32,
            scale_log2: (1.0f32 / (head_dim as f32).sqrt()) * std::f32::consts::LOG2_E,
            branch_split: branch_split as u32,
            branch_parent: branch_parent as u32,
            base_frozen_pages: base_frozen,
            layer_slot: layer_slot as u32,
            num_slots,
            num_q_heads: num_q_heads as u32,
            num_kv_heads: num_kv_heads as u32,
            head_dim: head_dim as u32,
            kv_page_bytes,
            kv_vq_off,
            kv_ks_off,
            kv_vs_off,
            pad0: 0,
        };
        if is_prefill_tiled {
            enc.set_pipeline(&self.pso.fa4_gqa_paged_prefill_bq8);
            enc.set_buffer(0, &self.scratch.q_rot, 0);
            enc.set_buffer(1, &self.scratch.gate_sig, 0);
            enc.set_buffer(2, self.paged_kv.base_kv_buffer(), 0);
            enc.set_buffer(3, &self.paged_kv.session_kv_buf, 0);
            enc.set_buffer(4, &self.paged_kv.active_pages_buf, 0);
            enc.set_buffer(5, &self.scratch.attn_mid, 0);
            enc.set_bytes(6, &fa4_params);
            enc.dispatch_threadgroups(
                MtlSize::d2(num_kv_heads, num_tokens.div_ceil(8)),
                MtlSize::d1(gqa_ratio * 2 * 32),
            );
            enc.memory_barrier_buffers();
        } else {
            enc.set_pipeline(&self.pso.fa4_gqa_paged_kv);
            enc.set_buffer(0, &self.scratch.q_rot, 0);
            enc.set_buffer(1, &self.scratch.gate_sig, 0);
            enc.set_buffer(2, self.paged_kv.base_kv_buffer(), 0);
            enc.set_buffer(3, &self.paged_kv.session_kv_buf, 0);
            enc.set_buffer(4, &self.paged_kv.branch_b_scratch_buf, 0);
            enc.set_buffer(5, &self.paged_kv.active_pages_buf, 0);
            enc.set_buffer(6, &self.scratch.fa4_part_o, 0);
            enc.set_buffer(7, &self.scratch.fa4_part_ml, 0);
            enc.set_buffer(8, &self.scratch.attn_mid, 0);
            enc.set_bytes(9, &fa4_params);
            enc.dispatch_threadgroups(
                MtlSize::d3(num_kv_heads, num_tokens, num_splits),
                MtlSize::d1(gqa_ratio * 32),
            );
            enc.memory_barrier_buffers();

            if num_splits > 1 {
                enc.set_pipeline(&self.pso.fa4_gqa_reduce_splits);
                enc.set_buffer(0, &self.scratch.fa4_part_o, 0);
                enc.set_buffer(1, &self.scratch.fa4_part_ml, 0);
                enc.set_buffer(2, &self.scratch.gate_sig, 0);
                enc.set_buffer(3, &self.scratch.attn_mid, 0);
                enc.set_bytes(4, &fa4_params);
                enc.dispatch_threadgroups(
                    MtlSize::d2(num_q_heads, num_tokens),
                    MtlSize::d1(32),
                );
                enc.memory_barrier_buffers();
            }
        }

        // Fused `x_cur += matmul(attn_mid, w_o)` + Stage-A `o_proj` LoRA CONCURRENTLY!
        self.encode_q4_linear(
            enc,
            &self.scratch.attn_mid,
            seg_buf,
            &desc.w_o,
            x_cur,
            num_tokens,
            true,
        );
        if let Some(ref op) = layer_lora.and_then(|l| l.o_proj) {
            self.encode_lora_stage_a(enc, &self.scratch.attn_mid, op, 0, num_tokens);
            enc.memory_barrier_buffers();
            self.encode_lora_stage_b(enc, op, 0, x_cur, dim, 0, 1, num_tokens);
        }
        enc.memory_barrier_buffers();

        // Interleaved SwiGLU MLP + residual
        self.encode_swiglu_mlp(
            enc,
            x_cur,
            seg_buf,
            &desc.post_attn_norm,
            &desc.w_gate_up,
            &desc.w_down,
            layer_lora,
            num_tokens,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_deltanet_layer(
        &self,
        enc: &ComputeEncoder<'_>,
        x_cur: &MetalBuffer,
        seg_buf: &MetalBuffer,
        desc: &DeltaNetLayerDesc,
        ds: &DeltaStateSlot,
        num_tokens: usize,
        branch_parent: usize,
        branch_split: usize,
        prev_accepted_mask: u32,
        commit_direct: bool,
        layer_lora: Option<&LayerLoraDesc>,
    ) {
        let dim = self.manifest.config.hidden_size;
        let rn_params = RmsNormParams {
            dim: dim as u32,
            num_tokens: num_tokens as u32,
            eps: self.manifest.config.rms_norm_eps,
            add_residual: 0,
        };
        enc.set_pipeline(&self.pso.rmsnorm_or_residual);
        enc.set_buffer(0, x_cur, 0);
        enc.set_buffer(1, x_cur, 0);
        enc.set_buffer(2, seg_buf, desc.input_norm.offset);
        enc.set_buffer(3, &self.scratch.x_norm, 0);
        enc.set_bytes(4, &rn_params);
        enc.dispatch_threadgroups(MtlSize::d1(num_tokens), MtlSize::d1(256));
        enc.memory_barrier_buffers();

        let cfg = &self.manifest.config;
        let hk = cfg.linear_num_key_heads;
        let hv = cfg.linear_num_value_heads;
        let dk = cfg.linear_key_head_dim;
        let dv = cfg.linear_value_head_dim;
        let conv_dim = 2 * hk * dk + hv * dv;
        let delta_in_stride = conv_dim + hv * dv + 2 * hv;

        // Fused `w_delta_in` + Stage-A LoRA (`in_proj_qkv` slot 0, `in_proj_z` slot 1) CONCURRENTLY!
        self.encode_q4_linear(
            enc,
            &self.scratch.x_norm,
            seg_buf,
            &desc.w_delta_in,
            &self.scratch.proj_big,
            num_tokens,
            false,
        );
        let has_din_lora = layer_lora.is_some_and(|l| l.in_proj_qkv.is_some() || l.in_proj_z.is_some());
        if let Some(ll) = layer_lora.filter(|_| has_din_lora) {
            if let Some(ref qp) = ll.in_proj_qkv {
                self.encode_lora_stage_a(enc, &self.scratch.x_norm, qp, 0, num_tokens);
            }
            if let Some(ref zp) = ll.in_proj_z {
                self.encode_lora_stage_a(enc, &self.scratch.x_norm, zp, 1, num_tokens);
            }
            enc.memory_barrier_buffers();
            if let Some(ref qp) = ll.in_proj_qkv {
                self.encode_lora_stage_b(enc, qp, 0, &self.scratch.proj_big, delta_in_stride, 0, 1, num_tokens);
            }
            if let Some(ref zp) = ll.in_proj_z {
                self.encode_lora_stage_b(enc, zp, 1, &self.scratch.proj_big, delta_in_stride, conv_dim, 1, num_tokens);
            }
        }
        enc.memory_barrier_buffers();
        let dk_f32 = dk as f32;

        let prev_idx = self.log_parity;
        let next_idx = 1 - self.log_parity;
        let prep_params = DeltaPrepParams {
            num_tokens: num_tokens as u32,
            prev_accepted_mask,
            commit_direct: u32::from(commit_direct),
            rms_eps: cfg.rms_norm_eps / dk_f32,
            branch_split: branch_split as u32,
            branch_parent: branch_parent as u32,
            hk: hk as u32,
            hv: hv as u32,
            dk: dk as u32,
            dv: dv as u32,
            conv_dim: conv_dim as u32,
            delta_in_stride: delta_in_stride as u32,
            q_scale: 1.0f32 / dk_f32,
            k_scale: 1.0f32 / dk_f32.sqrt(),
        };

        enc.set_pipeline(&self.pso.deltanet_conv1d_silu);
        enc.set_buffer(0, &self.scratch.proj_big, 0);
        enc.set_buffer(1, seg_buf, desc.conv1d_w.offset);
        enc.set_buffer(2, &ds.conv_committed, 0);
        enc.set_buffer(3, &ds.qkv_logs[prev_idx], 0);
        enc.set_buffer(4, &ds.qkv_logs[next_idx], 0);
        enc.set_buffer(5, &self.scratch.conv_out, 0);
        enc.set_bytes(6, &prep_params);
        enc.dispatch_threadgroups(MtlSize::d1(conv_dim.div_ceil(256)), MtlSize::d1(256));
        enc.memory_barrier_buffers();

        enc.set_pipeline(&self.pso.deltanet_norm_qk_gates);
        enc.set_buffer(0, &self.scratch.conv_out, 0);
        enc.set_buffer(1, &self.scratch.proj_big, 0);
        enc.set_buffer(2, seg_buf, desc.a_log.offset);
        enc.set_buffer(3, seg_buf, desc.dt_bias.offset);
        enc.set_buffer(4, &self.scratch.g_buf, 0);
        enc.set_buffer(5, &self.scratch.beta_buf, 0);
        enc.set_buffer(6, &ds.k_logs[next_idx], 0);
        enc.set_buffer(7, &ds.g_logs[next_idx], 0);
        enc.set_bytes(8, &prep_params);
        enc.dispatch_threadgroups(MtlSize::d2(2 * hk + 1, num_tokens), MtlSize::d1(32));
        enc.memory_barrier_buffers();

        let step_params = DeltaStepParams {
            num_tokens: num_tokens as u32,
            prev_accepted_mask,
            commit_direct: u32::from(commit_direct),
            norm_eps: cfg.rms_norm_eps,
            branch_split: branch_split as u32,
            branch_parent: branch_parent as u32,
            hk: hk as u32,
            hv: hv as u32,
            dk: dk as u32,
            dv: dv as u32,
            conv_dim: conv_dim as u32,
            delta_in_stride: delta_in_stride as u32,
        };
        enc.set_pipeline(&self.pso.deltanet_step_verify);
        enc.set_buffer(0, &self.scratch.conv_out, 0);
        enc.set_buffer(1, &self.scratch.g_buf, 0);
        enc.set_buffer(2, &self.scratch.beta_buf, 0);
        enc.set_buffer(3, &ds.state_committed, 0);
        enc.set_buffer(4, &ds.k_logs[prev_idx], 0);
        enc.set_buffer(5, &ds.g_logs[prev_idx], 0);
        enc.set_buffer(6, &ds.d_logs[prev_idx], 0);
        enc.set_buffer(7, &ds.d_logs[next_idx], 0);
        enc.set_buffer(8, &self.scratch.attn_mid, 0);
        enc.set_bytes(9, &step_params);
        enc.dispatch_threadgroups(MtlSize::d2(dv.div_ceil(32), hv), MtlSize::d1(128));
        enc.memory_barrier_buffers();

        enc.set_pipeline(&self.pso.deltanet_rmsnorm_gated);
        enc.set_buffer(0, &self.scratch.attn_mid, 0);
        enc.set_buffer(1, &self.scratch.proj_big, 0);
        enc.set_buffer(2, seg_buf, desc.delta_norm_w.offset);
        enc.set_bytes(3, &step_params);
        enc.dispatch_threadgroups(MtlSize::d2(hv, num_tokens), MtlSize::d1(32));
        enc.memory_barrier_buffers();

        // Fused `x_cur += matmul(attn_mid, w_delta_out)` + Stage-A `out_proj` LoRA CONCURRENTLY!
        self.encode_q4_linear(
            enc,
            &self.scratch.attn_mid,
            seg_buf,
            &desc.w_delta_out,
            x_cur,
            num_tokens,
            true,
        );
        if let Some(ref op) = layer_lora.and_then(|l| l.out_proj) {
            self.encode_lora_stage_a(enc, &self.scratch.attn_mid, op, 0, num_tokens);
            enc.memory_barrier_buffers();
            self.encode_lora_stage_b(enc, op, 0, x_cur, dim, 0, 1, num_tokens);
        }
        enc.memory_barrier_buffers();

        self.encode_swiglu_mlp(
            enc,
            x_cur,
            seg_buf,
            &desc.post_attn_norm,
            &desc.w_gate_up,
            &desc.w_down,
            layer_lora,
            num_tokens,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn encode_superblock(
        &self,
        enc: &ComputeEncoder<'_>,
        seg_buf: &MetalBuffer,
        sb: &SuperBlockSegment,
        start_pos: usize,
        num_tokens: usize,
        branch_parent: usize,
        branch_split: usize,
        prev_accepted_mask: u32,
        commit_direct: bool,
        use_sparse: bool,
        num_active_pages: usize,
    ) {
        for layer in &sb.layers {
            match layer {
                LayerDesc::DeltaNet(d) => {
                    let slot = self.layer_to_slot[d.layer_idx];
                    let layer_lora = self.lora.as_ref().and_then(|l| l.layer(d.layer_idx));
                    self.encode_deltanet_layer(
                        enc,
                        &self.scratch.x_cur,
                        seg_buf,
                        d,
                        &self.delta_states[slot],
                        num_tokens,
                        branch_parent,
                        branch_split,
                        prev_accepted_mask,
                        commit_direct,
                        layer_lora,
                    );
                }
                LayerDesc::FullGqa(g) => {
                    let slot = self.layer_to_slot[g.layer_idx];
                    let layer_lora = self.lora.as_ref().and_then(|l| l.layer(g.layer_idx));
                    self.encode_full_gqa_layer(
                        enc,
                        &self.scratch.x_cur,
                        seg_buf,
                        g,
                        slot,
                        start_pos,
                        num_tokens,
                        branch_parent,
                        branch_split,
                        use_sparse,
                        num_active_pages,
                        layer_lora,
                    );
                }
            }
        }
    }

    fn encode_branch_b_kv_commit(
        &self,
        enc: &ComputeEncoder<'_>,
        dst_start_pos: usize,
        count: usize,
    ) {
        if count == 0 || self.paged_kv.num_gqa_layers == 0 {
            return;
        }
        let num_kv_heads = self.manifest.config.num_key_value_heads;
        let head_dim = self.manifest.config.head_dim;
        let num_gqa_layers = self.paged_kv.num_gqa_layers;
        let copy_params = PagedBranchKvCopyParams {
            dst_start_pos: dst_start_pos as u32,
            count: count as u32,
            base_frozen_pages: self.paged_kv.base_frozen_pages() as u32,
            num_slots: self.paged_kv.num_slots as u32,
            num_gqa_layers: num_gqa_layers as u32,
            num_kv_heads: num_kv_heads as u32,
            head_dim: head_dim as u32,
            kv_page_bytes: self.paged_kv.kv_page_bytes as u32,
            kv_vq_off: self.paged_kv.kv_vq_off as u32,
            kv_ks_off: self.paged_kv.kv_ks_off as u32,
            kv_vs_off: self.paged_kv.kv_vs_off as u32,
            pad0: 0,
        };
        enc.set_pipeline(&self.pso.fa4_commit_branch_b_paged_kv);
        enc.set_buffer(0, &self.paged_kv.session_kv_buf, 0);
        enc.set_buffer(1, &self.paged_kv.branch_b_scratch_buf, 0);
        enc.set_buffer(2, &self.paged_kv.page_bounds_buf, 0);
        enc.set_bytes(3, &copy_params);
        enc.dispatch_threadgroups(
            MtlSize::d3(num_kv_heads, count, num_gqa_layers),
            MtlSize::d1(head_dim),
        );
        enc.memory_barrier_buffers();
    }

    fn encode_final_norm_and_lm_head(
        &self,
        enc: &ComputeEncoder<'_>,
        x_in: &MetalBuffer,
        x_offset_tokens: usize,
        norm_slice: &TensorSlice,
        num_tokens: usize,
        vocab_cap: Option<usize>,
    ) {
        let dim = self.manifest.config.hidden_size;
        let x_byte_off = x_offset_tokens * dim * 4;
        let rn_params = RmsNormParams {
            dim: dim as u32,
            num_tokens: num_tokens as u32,
            eps: self.manifest.config.rms_norm_eps,
            add_residual: 0,
        };
        enc.set_pipeline(&self.pso.rmsnorm_or_residual);
        enc.set_buffer(0, x_in, x_byte_off);
        enc.set_buffer(1, x_in, x_byte_off);
        enc.set_buffer(2, &self.shared_gpu_buf, norm_slice.offset);
        enc.set_buffer(3, &self.scratch.x_norm, 0);
        enc.set_bytes(4, &rn_params);
        enc.dispatch_threadgroups(MtlSize::d1(num_tokens), MtlSize::d1(256));
        enc.memory_barrier_buffers();

        // If `vocab_cap` is `None` (Main LM Head!) and `active_use_full_vocab` is enabled,
        // run zero-copy directly over the full 248,320 LM head (`lm_head_full` if untied, else `embed_full`).
        let use_full = vocab_cap.is_none() && self.active_use_full_vocab;
        let (eff_vocab, lm_buf, lm_desc, identity_vocab) = if use_full {
            let full_lm_desc = self
                .manifest
                .cpu_embed
                .lm_head_full
                .as_ref()
                .unwrap_or(&self.manifest.cpu_embed.embed_full);
            (
                self.manifest.config.vocab_size,
                &self.full_embed_gpu_buf,
                full_lm_desc,
                1u32,
            )
        } else {
            let cap = vocab_cap
                .unwrap_or(self.manifest.config.active_vocab_size)
                .min(self.manifest.config.active_vocab_size);
            (
                cap,
                &self.shared_gpu_buf,
                &self.manifest.shared_gpu.active_lm_head,
                0u32,
            )
        };
        let is_mtp_head = vocab_cap.is_some();
        let has_pen = !is_mtp_head && self.active_sampling.has_penalties();
        let extract_topk64 = !is_mtp_head && num_tokens == 1 && !self.active_sampling.is_greedy();

        let (rows_per_tg, threads_per_tg, pso_s1) = if num_tokens == 1 {
            (8usize, 64usize, &self.pso.active_lm_head_s1_m1)
        } else if num_tokens <= 8 {
            (16usize, 64usize, &self.pso.active_lm_head_mma_m8)
        } else {
            (16usize, 64usize, &self.pso.active_lm_head_mma_m16)
        };
        let num_tgs = eff_vocab.div_ceil(rows_per_tg);
        let lm_params = LmHeadParams {
            active_vocab_size: eff_vocab as u32,
            cols: dim as u32,
            num_tokens: num_tokens as u32,
            num_tgs: num_tgs as u32,
            identity_vocab,
            has_penalties: u32::from(has_pen),
            rep_penalty: self.active_sampling.repetition_penalty,
            presence_penalty: self.active_sampling.presence_penalty,
            freq_penalty: self.active_sampling.frequency_penalty,
            extract_topk64: u32::from(extract_topk64),
            pad0: 0,
            pad1: 0,
        };
        enc.set_pipeline(pso_s1);
        enc.set_buffer(0, &self.scratch.x_norm, 0);
        enc.set_buffer(1, lm_buf, lm_desc.weights.offset);
        enc.set_buffer(2, lm_buf, lm_desc.scales_biases.offset);
        enc.set_buffer(
            3,
            &self.shared_gpu_buf,
            self.manifest.shared_gpu.active_token_ids.offset,
        );
        enc.set_buffer(4, &self.scratch.lm_blk_vals, 0);
        enc.set_buffer(5, &self.scratch.lm_blk_toks, 0);
        enc.set_buffer(6, &self.scratch.seen_counts, 0);
        enc.set_bytes(7, &lm_params);
        enc.dispatch_threadgroups(MtlSize::d1(num_tgs), MtlSize::d1(threads_per_tg));
        enc.memory_barrier_buffers();

        enc.set_pipeline(&self.pso.active_lm_head_s2);
        enc.set_buffer(0, &self.scratch.lm_blk_vals, 0);
        enc.set_buffer(1, &self.scratch.lm_blk_toks, 0);
        enc.set_buffer(2, &self.scratch.lm_out_toks, 0);
        enc.set_buffer(3, &self.scratch.lm_out_vals, 0);
        enc.set_bytes(4, &lm_params);
        enc.dispatch_threadgroups(MtlSize::d1(num_tokens), MtlSize::d1(256));
    }

    /// Runs a full 32-layer forward sweep on `tokens` (`1..=MAX_BATCH_M`) starting at `start_pos`.
    /// Supports both linear batches (`branch_split == tokens.len()`) and 2-branch speculative trees
    /// (`branch_split < tokens.len()`, where `tokens[branch_split..]` forks off `tokens[branch_parent]`).
    #[allow(clippy::too_many_arguments)]
    pub fn forward_main_sweep(
        &mut self,
        tokens: &[u32],
        start_pos: usize,
        branch_parent: usize,
        branch_split: usize,
        prev_accepted_mask: u32,
        pending_branch_b_kv: Option<(usize, usize)>,
        commit_direct: bool,
        emit_logits: bool,
        only_last_logit: bool,
    ) -> Result<Vec<u32>> {
        let m_len = tokens.len();
        ensure!(m_len > 0 && m_len <= MAX_BATCH_M, "invalid batch size {m_len}");
        ensure!(
            branch_split >= 1 && branch_split <= m_len && branch_parent < branch_split,
            "invalid tree (branch_parent={branch_parent}, branch_split={branch_split}, m_len={m_len})"
        );
        let max_pos_excl = start_pos + branch_split;
        ensure!(
            max_pos_excl <= self.max_seq_len,
            "context length {} exceeds max_seq_len {}",
            max_pos_excl,
            self.max_seq_len
        );

        // Grow sparse file-backed KV pool in 4K-token slabs on demand (0 upfront RAM for unused 256K capacity!)
        self.paged_kv
            .ensure_token_capacity(&self.device, max_pos_excl + 16)?;

        let use_sparse = self.paged_kv.budget_mode.use_sparse(max_pos_excl);
        let num_active_pages = if use_sparse {
            let total_pages = max_pos_excl.div_ceil(KV_PAGE_TOKENS);
            let sink_end = SINK_PAGES.min(total_pages);
            let hot_start = total_pages.saturating_sub(HOT_WINDOW_PAGES).max(sink_end);
            let num_cold = hot_start.saturating_sub(sink_end);
            let k_sel = SPARSE_COLD_TOPK.min(num_cold).min(64);
            sink_end + k_sel + (total_pages - hot_start)
        } else {
            self.paged_kv.fill_dense_active_pages(max_pos_excl)
        };

        let dim = self.manifest.config.hidden_size;
        {
            let x_slice = &mut self.scratch.x_cur.as_mut_slice::<f32>()[..m_len * dim];
            self.gather_embeddings_cpu_neon(tokens, x_slice);
            if self.active_mrope_3d && !self.active_vis_slot_map.is_empty() {
                for m in 0..m_len {
                    let abs_idx = start_pos + m;
                    if let Some(&slot) = self.active_vis_slot_map.get(abs_idx) {
                        if slot >= 0 {
                            let s = slot as usize;
                            x_slice[m * dim..(m + 1) * dim]
                                .copy_from_slice(&self.active_vis_embeds[s * dim..(s + 1) * dim]);
                        }
                    }
                }
                let pos_dst = self.scratch.rope_pos_3d.as_mut_slice::<[u32; 4]>();
                for m in 0..m_len {
                    let abs_idx = start_pos + m;
                    pos_dst[m] = self
                        .active_vis_pos3d
                        .get(abs_idx)
                        .copied()
                        .unwrap_or([(abs_idx as u32), (abs_idx as u32), (abs_idx as u32), 0]);
                }
            }
        }

        match self.layer_ring.mode() {
            LayerMode::MetalPrivate | LayerMode::UmaRing | LayerMode::SsdStream => {
                // Encode optional Branch-B KV commit + ALL 8 Super-Blocks (32 layers) + Final Norm + LM Head into ONE CommandBuffer!
                let cb = self.queue.command_buffer()?;
                let enc = cb.compute_encoder()?;
                if let Some((dst_pos, cnt)) = pending_branch_b_kv {
                    self.encode_branch_b_kv_commit(&enc, dst_pos, cnt);
                }
                for (b_idx, sb) in self.manifest.superblocks.iter().enumerate() {
                    let seg_buf = self.layer_ring.uma_buffer(b_idx);
                    self.encode_superblock(
                        &enc,
                        seg_buf,
                        sb,
                        start_pos,
                        m_len,
                        branch_parent,
                        branch_split,
                        prev_accepted_mask,
                        commit_direct,
                        use_sparse,
                        num_active_pages,
                    );
                }
                let out_count = if emit_logits {
                    let (off_tok, cnt) = if only_last_logit {
                        (m_len - 1, 1)
                    } else {
                        (0, m_len)
                    };
                    self.encode_final_norm_and_lm_head(
                        &enc,
                        &self.scratch.x_cur,
                        off_tok,
                        &self.manifest.shared_gpu.final_norm,
                        cnt,
                        None,
                    );
                    cnt
                } else {
                    0
                };
                enc.end();
                cb.commit_and_wait()?;
                self.acc_main_gpu_ms += cb.gpu_duration_ms();
                self.paged_kv.maybe_evict_cold_pages(start_pos);

                if !commit_direct {
                    self.log_parity = 1 - self.log_parity;
                }
                if out_count == 1 && !self.active_sampling.is_greedy() {
                    let tok = sample_from_sorted_topk(
                        &self.scratch.lm_out_vals.as_slice::<f32>()[..64],
                        &self.scratch.lm_out_toks.as_slice::<u32>()[..64],
                        &self.active_sampling,
                        &mut self.rng,
                    );
                    Ok(vec![tok])
                } else {
                    Ok(self.scratch.lm_out_toks.as_slice::<u32>()[..out_count].to_vec())
                }
            }
            LayerMode::Strict2Slot => {
                // Ping-pong 2 physical 4-layer `MTLBuffer` slots, overlapping CPU staging of `b + 1`
                // while GPU executes `b`!
                let num_blocks = self.manifest.superblocks.len();
                self.layer_ring.stage_slot(0, 0);

                for b_idx in 0..num_blocks {
                    let cur_slot = b_idx & 1;
                    let cb = self.queue.command_buffer()?;
                    let enc = cb.compute_encoder()?;
                    if b_idx == 0 {
                        if let Some((dst_pos, cnt)) = pending_branch_b_kv {
                            self.encode_branch_b_kv_commit(&enc, dst_pos, cnt);
                        }
                    }
                    {
                        let seg_buf = self.layer_ring.slot_buffer(cur_slot);
                        let sb = &self.manifest.superblocks[b_idx];
                        self.encode_superblock(
                            &enc,
                            seg_buf,
                            sb,
                            start_pos,
                            m_len,
                            branch_parent,
                            branch_split,
                            prev_accepted_mask,
                            commit_direct,
                            use_sparse,
                            num_active_pages,
                        );
                    }
                    let is_last_block = b_idx + 1 == num_blocks;
                    let mut out_count = 0usize;
                    if is_last_block && emit_logits {
                        let (off_tok, cnt) = if only_last_logit {
                            (m_len - 1, 1)
                        } else {
                            (0, m_len)
                        };
                        self.encode_final_norm_and_lm_head(
                            &enc,
                            &self.scratch.x_cur,
                            off_tok,
                            &self.manifest.shared_gpu.final_norm,
                            cnt,
                            None,
                        );
                        out_count = cnt;
                    }
                    enc.end();
                    cb.commit();

                    // Overlap CPU staging of next Super-Block `b_idx + 1` into `1 - cur_slot` while GPU runs!
                    if !is_last_block {
                        self.layer_ring.stage_slot(1 - cur_slot, b_idx + 1);
                    }
                    cb.wait_until_completed()?;
                    self.acc_main_gpu_ms += cb.gpu_duration_ms();

                    if is_last_block {
                        self.paged_kv.maybe_evict_cold_pages(start_pos);
                        if !commit_direct {
                            self.log_parity = 1 - self.log_parity;
                        }
                        if out_count == 1 && !self.active_sampling.is_greedy() {
                            let tok = sample_from_sorted_topk(
                                &self.scratch.lm_out_vals.as_slice::<f32>()[..64],
                                &self.scratch.lm_out_toks.as_slice::<u32>()[..64],
                                &self.active_sampling,
                                &mut self.rng,
                            );
                            return Ok(vec![tok]);
                        }
                        return Ok(self.scratch.lm_out_toks.as_slice::<u32>()[..out_count].to_vec());
                    }
                }
                unreachable!()
            }
        }
    }

    /// Runs Qwen3.5's Native MTP module on `next_tokens` (`1..=MAX_BATCH_M`) paired with the
    /// hidden states `hid_src` (`[num_tokens, 2560]`) starting at `start_pos`.
    /// Updates MTP's causal KV cache at `start_pos .. start_pos + num_tokens` and, if `predict_draft`
    /// is true, returns `(top1, logit1, top2, logit2)` from the last position (`m = num_tokens - 1`).
    fn forward_mtp_step(
        &mut self,
        next_tokens: &[u32],
        hid_from_main_x_cur: bool,
        start_pos: usize,
        predict_draft: bool,
    ) -> Result<Option<MtpDraft>> {
        let Some(mtp_desc) = self.manifest.shared_gpu.mtp.clone() else {
            return Ok(None);
        };
        let m_len = next_tokens.len();
        if m_len == 0 {
            return Ok(None);
        }
        let dim = self.manifest.config.hidden_size;

        let max_mtp_pos_excl = start_pos + m_len;
        self.paged_kv
            .ensure_token_capacity(&self.device, max_mtp_pos_excl + 16)?;
        let mtp_use_sparse = self.paged_kv.budget_mode.use_sparse(max_mtp_pos_excl);
        let mtp_active_pages = if mtp_use_sparse {
            let total_pages = max_mtp_pos_excl.div_ceil(KV_PAGE_TOKENS);
            let sink_end = SINK_PAGES.min(total_pages);
            let hot_start = total_pages.saturating_sub(HOT_WINDOW_PAGES).max(sink_end);
            let num_cold = hot_start.saturating_sub(sink_end);
            let k_sel = SPARSE_COLD_TOPK.min(num_cold).min(64);
            sink_end + k_sel + (total_pages - hot_start)
        } else {
            self.paged_kv.fill_dense_active_pages(max_mtp_pos_excl)
        };

        self.gather_embeddings_cpu_neon(
            next_tokens,
            &mut self.scratch.mtp_emb_in.as_mut_slice::<f32>()[..m_len * dim],
        );

        let cb = self.queue.command_buffer()?;
        let enc = cb.compute_encoder()?;

        let hid_buf = if hid_from_main_x_cur {
            &self.scratch.x_cur
        } else {
            &self.scratch.mtp_hid_in
        };

        let c_params = MtpConcatParams {
            dim: dim as u32,
            num_tokens: m_len as u32,
            eps: self.manifest.config.rms_norm_eps,
            pad0: 0,
        };
        enc.set_pipeline(&self.pso.mtp_dual_rmsnorm_concat);
        enc.set_buffer(0, &self.scratch.mtp_emb_in, 0);
        enc.set_buffer(1, hid_buf, 0);
        enc.set_buffer(2, &self.shared_gpu_buf, mtp_desc.pre_fc_norm_emb.offset);
        enc.set_buffer(3, &self.shared_gpu_buf, mtp_desc.pre_fc_norm_hid.offset);
        enc.set_buffer(4, &self.scratch.mtp_concat, 0);
        enc.set_bytes(5, &c_params);
        enc.dispatch_threadgroups(MtlSize::d1(m_len), MtlSize::d1(256));
        enc.memory_barrier_buffers();

        // `mtp.fc` `[2560, 5120]` -> `mtp_x_cur [m_len, 2560]`
        self.encode_q4_linear(
            &enc,
            &self.scratch.mtp_concat,
            &self.shared_gpu_buf,
            &mtp_desc.w_fc,
            &self.scratch.mtp_x_cur,
            m_len,
            false,
        );
        enc.memory_barrier_buffers();

        // `mtp.layers.0` (slot `num_gqa_layers` inside `paged_kv`) — never apply main-layer LoRA!
        self.encode_full_gqa_layer(
            &enc,
            &self.scratch.mtp_x_cur,
            &self.shared_gpu_buf,
            &mtp_desc.decoder,
            self.paged_kv.num_gqa_layers,
            start_pos,
            m_len,
            0,
            m_len,
            mtp_use_sparse,
            mtp_active_pages,
            None,
        );

        if predict_draft {
            let vocab_cap = Some(MTP_FAST_VOCAB.min(self.manifest.config.active_vocab_size));
            self.encode_final_norm_and_lm_head(
                &enc,
                &self.scratch.mtp_x_cur,
                m_len - 1,
                &mtp_desc.final_norm,
                1,
                vocab_cap,
            );
        }

        enc.end();
        cb.commit_and_wait()?;
        self.acc_mtp_gpu_ms += cb.gpu_duration_ms();

        if predict_draft {
            let src_off = (m_len - 1) * dim;
            let src = &self.scratch.mtp_x_cur.as_slice::<f32>()[src_off..src_off + dim];
            let dst = &mut self.scratch.mtp_hid_in.as_mut_slice::<f32>()[..dim];
            dst.copy_from_slice(src);
            let out_toks = self.scratch.lm_out_toks.as_slice::<u32>();
            let out_vals = self.scratch.lm_out_vals.as_slice::<f32>();
            Ok(Some(MtpDraft {
                top1: out_toks[0],
                logit1: out_vals[0],
                top2: out_toks[16],
                logit2: out_vals[16],
            }))
        } else {
            Ok(None)
        }
    }

    /// Generates up to `max_new_tokens` from pre-tokenized `prompt_tokens`.
    pub fn generate_tokens(
        &mut self,
        prompt_tokens: &[u32],
        max_new_tokens: usize,
        spec_mode: SpecMode,
        stop_strings: &[&str],
    ) -> Result<GenerationStats> {
        self.active_sampling = SamplingParams::default();
        self.active_use_full_vocab = self.resolve_use_full_vocab(prompt_tokens);
        self.generate_tokens_inner(
            prompt_tokens,
            0,
            max_new_tokens,
            spec_mode,
            stop_strings,
            None,
            false,
            false,
            None,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn generate_tokens_inner(
        &mut self,
        prompt_tokens: &[u32],
        pre_restored_cursor: usize,
        max_new_tokens: usize,
        spec_mode: SpecMode,
        stop_strings: &[&str],
        cache_prefix_hint: Option<usize>,
        require_think_close: bool,
        allow_lcp_turn_ring: bool,
        mut on_tokens: Option<&mut dyn FnMut(&[u32])>,
    ) -> Result<GenerationStats> {
        ensure!(!prompt_tokens.is_empty(), "prompt_tokens cannot be empty");

        let eff_spec_mode = if self.active_sampling.is_greedy() {
            spec_mode
        } else {
            SpecMode::None
        };
        let dim = self.manifest.config.hidden_size;
        let eos = self.manifest.config.eos_token_id;
        let eos_alt = self.im_end_tok_id.unwrap_or(eos);
        let eos_pair = (eos, eos_alt);
        let is_stop_tok = |t: u32| is_eos_token(t, eos, eos_alt);
        let use_mtp = matches!(
            eff_spec_mode,
            SpecMode::MtpPld | SpecMode::Mtp2Pld | SpecMode::Mtp3Pld | SpecMode::MtpTree
        ) && self.manifest.shared_gpu.mtp.is_some();
        let mtp_chain_depth: usize = match eff_spec_mode {
            SpecMode::Mtp3Pld if use_mtp => 3,
            SpecMode::Mtp2Pld if use_mtp => 2,
            SpecMode::MtpPld | SpecMode::MtpTree if use_mtp => 1,
            _ => 0,
        };

        self.clear_seen_counts();
        self.record_seen_tokens(prompt_tokens);

        // ---------------- 1. Prefill Phase (With Persistent .hskv or <0.35ms LCP Turn-Tree Ring!) ----------------
        let t_prefill_start = Instant::now();
        let mut cursor = if pre_restored_cursor > 0 && pre_restored_cursor < prompt_tokens.len() {
            pre_restored_cursor
        } else {
            if self.paged_kv.base_frozen_pages() > 0 {
                self.paged_kv.unmount_base();
            }
            if allow_lcp_turn_ring || cache_prefix_hint.is_some() {
                let restored = self.try_restore_lcp_snapshot(prompt_tokens, use_mtp);
                if restored == 0 {
                    self.reset_state();
                    self.record_seen_tokens(prompt_tokens);
                }
                restored
            } else {
                self.reset_state();
                self.record_seen_tokens(prompt_tokens);
                0
            }
        };
        self.last_cached_prefix_tokens = cursor;

        // Build ordered mid-prefill checkpoint boundaries `(tok_len, pinned_system)`:
        // 1. Pinned System+Tools boundary (explicit `cache_prefix_hint` or first `<|im_end|>\n` >= 24 tokens)
        //    so forked sub-agents share system/tool definitions at 0 re-prefill cost.
        // 2. Last Turn `<|im_end|>\n` boundary (before `<|im_start|>assistant\n<think>...`) for prompts >= 64 tokens,
        //    guaranteeing 100% LCP Turn-Tree cache hits across multi-turn chats even when `enable_thinking: false`
        //    or when clients omit `<think>` from prior assistant turns!
        let mut snap_points: Vec<(usize, bool)> = Vec::with_capacity(2);
        let auto_sys_boundary = if allow_lcp_turn_ring && cache_prefix_hint.is_none() {
            self.im_end_tok_id.and_then(|im_end| {
                prompt_tokens
                    .iter()
                    .position(|&t| t == im_end)
                    .map(|p| (p + 2).min(prompt_tokens.len()))
                    .filter(|&len| len >= 24 && len + 16 <= prompt_tokens.len())
            })
        } else {
            None
        };
        if let Some(sys_h) = cache_prefix_hint
            .or(auto_sys_boundary)
            .filter(|&h| cursor < h && h >= 24 && h + 8 <= prompt_tokens.len())
        {
            snap_points.push((sys_h, true));
        }
        if allow_lcp_turn_ring
            && self.paged_kv.base_frozen_pages() == 0
            && prompt_tokens.len() >= 64
        {
            if let Some(im_end) = self.im_end_tok_id {
                if let Some(last_pos) = prompt_tokens.iter().rposition(|&t| t == im_end) {
                    let turn_h = last_pos + 2;
                    if turn_h > cursor
                        && turn_h >= 24
                        && turn_h < prompt_tokens.len()
                        && !snap_points.iter().any(|&(h, _)| h == turn_h)
                    {
                        snap_points.push((turn_h, false));
                    }
                }
            }
        }
        snap_points.sort_by_key(|&(h, _)| h);

        let mut first_gen_tok = 0u32;
        let mut last_mtp_draft: Option<MtpDraft> = None;

        while cursor < prompt_tokens.len() {
            let chunk_cap = if self
                .paged_kv
                .budget_mode
                .use_sparse(cursor + KV_PAGE_TOKENS)
            {
                KV_PAGE_TOKENS
            } else {
                MAX_BATCH_M
            };
            let mut end = (cursor + chunk_cap).min(prompt_tokens.len());
            if let Some(&(next_h, _)) = snap_points.iter().find(|&&(h, _)| h > cursor && h < end) {
                end = next_h;
            }
            let is_last_chunk = end == prompt_tokens.len();
            let chunk = &prompt_tokens[cursor..end];

            let preds = self.forward_main_sweep(
                chunk,
                cursor,
                0,
                chunk.len(),
                0,
                None,
                true, // commit_direct = true during prefill!
                is_last_chunk,
                true, // only_last_logit = true
            )?;

            if use_mtp {
                if is_last_chunk {
                    first_gen_tok = preds[0];
                    let mut mtp_next = Vec::with_capacity(chunk.len());
                    if chunk.len() > 1 {
                        mtp_next.extend_from_slice(&chunk[1..]);
                    }
                    mtp_next.push(first_gen_tok);
                    last_mtp_draft = self.forward_mtp_step(&mtp_next, true, cursor, true)?;
                } else {
                    let mtp_next = &prompt_tokens[cursor + 1..end + 1];
                    let _ = self.forward_mtp_step(mtp_next, true, cursor, false)?;
                }
            } else if is_last_chunk {
                first_gen_tok = preds[0];
            }

            cursor = end;
            if self.paged_kv.base_frozen_pages() == 0 {
                if let Some(&(_, pinned)) = snap_points.iter().find(|&&(h, _)| h == cursor) {
                    self.push_turn_snapshot(
                        &prompt_tokens[..cursor],
                        prompt_tokens.get(cursor).copied(),
                        use_mtp,
                        pinned,
                    );
                }
            }
        }
        // Save zero-cost end-of-prefill Turn checkpoint (`0` extra GPU sweeps!) so the next
        // multi-turn chat / agent tool-response turn skips 100% of this prompt!
        if (allow_lcp_turn_ring || cache_prefix_hint.is_some())
            && self.paged_kv.base_frozen_pages() == 0
            && prompt_tokens.len() >= 16
        {
            self.push_turn_snapshot(
                prompt_tokens,
                Some(first_gen_tok),
                use_mtp,
                false,
            );
        }
        let prefill_ms = t_prefill_start.elapsed().as_secs_f64() * 1000.0;
        // Release transient multimodal prefill buffers immediately before entering decode loop!
        if self.active_mrope_3d {
            self.active_mrope_3d = false;
            self.active_vis_embeds.clear();
            self.active_vis_slot_map.clear();
            self.active_vis_pos3d.clear();
        }
        self.acc_main_gpu_ms = 0.0;
        self.acc_mtp_gpu_ms = 0.0;

        // ---------------- 2. Decode / Speculative Verify Loop ----------------
        let t_decode_start = Instant::now();
        let mut generated: Vec<u32> = Vec::with_capacity(max_new_tokens + 4);
        let mut history: Vec<u32> = Vec::with_capacity(prompt_tokens.len() + max_new_tokens + 4);
        history.extend_from_slice(prompt_tokens);

        let mut sweeps = 0usize;
        let mut mtp_drafted = 0usize;
        let mut pld_drafted = 0usize;
        let mut branch_b_hits = 0usize;

        if max_new_tokens == 0 || is_stop_tok(first_gen_tok) {
            let mem = self.memory_snapshot()?;
            return Ok(GenerationStats {
                text: String::new(),
                token_ids: generated,
                prompt_tokens: prompt_tokens.len(),
                generated_tokens: 0,
                prefill_ms,
                prefill_tok_per_s: (prompt_tokens.len() as f64) / (prefill_ms / 1000.0).max(1e-9),
                decode_ms: 0.0,
                main_gpu_ms: 0.0,
                mtp_gpu_ms: 0.0,
                decode_tok_per_s: 0.0,
                sweeps: 0,
                mean_accepted_per_sweep: 0.0,
                mtp_drafted: 0,
                pld_drafted: 0,
                branch_b_hits: 0,
                layer_mode: format!("{:?}", self.layer_ring.mode()),
                spec_mode: format!("{spec_mode:?}"),
                memory: mem,
            });
        }

        generated.push(first_gen_tok);
        history.push(first_gen_tok);
        self.record_seen_tokens(&[first_gen_tok]);
        if let Some(cb) = on_tokens.as_mut() {
            cb(&[first_gen_tok]);
        }

        let mut pending_tok = first_gen_tok;
        let mut cur_pos = prompt_tokens.len(); // RoPE position of `pending_tok`
        let mut prev_accepted_mask = 0u32;     // 0 on first sweep after prefill (`commit_direct` was used)
        let mut pending_branch_b_kv: Option<(usize, usize)> = None;

        while generated.len() < max_new_tokens {
            if cur_pos + 24 >= self.max_seq_len {
                break;
            }

            if eff_spec_mode == SpecMode::None {
                let preds = self.forward_main_sweep(
                    &[pending_tok],
                    cur_pos,
                    0,
                    1,
                    0,
                    None,
                    true,
                    true,
                    false,
                )?;
                sweeps += 1;
                cur_pos += 1;
                let next_tok = preds[0];
                if is_stop_tok(next_tok) {
                    break;
                }
                generated.push(next_tok);
                history.push(next_tok);
                self.record_seen_tokens(&[next_tok]);
                if let Some(cb) = on_tokens.as_mut() {
                    cb(&[next_tok]);
                }
                pending_tok = next_tok;
            } else {
                let max_draft = (max_new_tokens - generated.len()).min(15);
                let mut batch = Vec::with_capacity(16);
                batch.push(pending_tok);
                let mut branch_parent = 0usize;
                let branch_split: usize;

                if eff_spec_mode == SpecMode::MtpTree {
                    let (pld_direct, live_n) =
                        self.pld.draft_with_confidence(&history, max_draft, eos_pair);
                    let mtp_agrees_with_pld = match (last_mtp_draft, pld_direct.first().copied()) {
                        (Some(m), Some(p0)) => m.top1 == p0,
                        (None, Some(_)) => true,
                        _ => false,
                    };
                    let mtp0_margin = last_mtp_draft
                        .map(|m| m.logit1 - m.logit2)
                        .unwrap_or(0.0);

                    // Regime 1: Deep Exact AST/Code Span Burst (`BM = 16`) ONLY when live history has a very strong
                    // `>= 6`-gram exact repeat of `>= 10` tokens AND neural MTP agrees on token 1 (avoids firing
                    // register-heavy `M=16` sweeps on short boilerplate 4-grams with different coordinates/args!).
                    if live_n >= 6
                        && pld_direct.len() >= 10
                        && max_draft >= 10
                        && (mtp_agrees_with_pld || mtp0_margin < 1.5)
                    {
                        let keep = max_draft.min(15).min(pld_direct.len());
                        pld_drafted += keep;
                        batch.extend_from_slice(&pld_direct[..keep]);
                        branch_split = batch.len();
                    } else {
                        // Regime 2: Confidence-Gated 7-Step Neural MTP Trunk + Dual-Branch Speculative Tree
                        // inside our 100%-coalesced `BM = 8` kernel (`1 pending + up to 7 drafts = 8 tokens`)!
                        // - Lets high-confidence distilled MTP chain up to 7 tokens uninterrupted; leaves 1-2
                        //   slots for Branch B rescue ONLY when a node has `margin < 2.8` or PLD disagrees.
                        // - Undistilled models with lower margins seamlessly hand off to PLD + Branch B.
                        let trunk_cap = max_draft.min(7);
                        let mut trunk: Vec<u32> = Vec::with_capacity(trunk_cap);
                        let mut fork_candidate: Option<(usize, Vec<u32>)> = None;
                        let mut prev_margin = mtp0_margin;

                        for d in 0..7usize {
                            // Reserve 1 slot for Branch B if we already detected an uncertain fork node!
                            let eff_cap = if fork_candidate.is_some() {
                                trunk_cap.min(6)
                            } else {
                                trunk_cap
                            };
                            if trunk.len() >= eff_cap {
                                break;
                            }
                            let mut probe = history.clone();
                            probe.extend_from_slice(&trunk);
                            let rem_trunk = eff_cap - trunk.len();
                            let (pld_here, live_n_here) =
                                self.pld.draft_live_only(&probe, rem_trunk, 2, eos_pair);

                            if d >= 1
                                && !pld_here.is_empty()
                                && (live_n_here >= 5 || (live_n_here >= 4 && prev_margin < 2.5))
                            {
                                if fork_candidate.is_none() {
                                    let (alt, alt_n) = self.pld.draft_alt_branch(
                                        &probe,
                                        2,
                                        pld_here[0],
                                        eos_pair,
                                    );
                                    if alt_n >= 2 && !alt.is_empty() {
                                        fork_candidate = Some((d, alt));
                                    }
                                }
                                pld_drafted += pld_here.len();
                                trunk.extend(pld_here);
                                break;
                            }

                            let min_chain_margin = match d {
                                1 => 0.35,
                                2 => 0.50,
                                3 => 0.65,
                                4 => 0.80,
                                5 => 1.00,
                                _ => 1.20,
                            };
                            let m_cur = if d == 0 {
                                last_mtp_draft
                            } else if use_mtp && prev_margin >= min_chain_margin {
                                let last_t = *trunk.last().unwrap();
                                self.forward_mtp_step(&[last_t], false, cur_pos + d - 1, true)?
                            } else {
                                None
                            };

                            if d == 0
                                && live_n_here >= 3
                                && !pld_here.is_empty()
                                && (m_cur.is_none() || mtp0_margin < 1.8)
                            {
                                if fork_candidate.is_none() {
                                    if let Some(mc) = m_cur {
                                        if mc.top1 != pld_here[0] && !is_stop_tok(mc.top1) {
                                            fork_candidate = Some((0, vec![mc.top1]));
                                            mtp_drafted += 1;
                                        } else if mc.top2 != pld_here[0]
                                            && !is_stop_tok(mc.top2)
                                            && mc.top2 != 0
                                        {
                                            fork_candidate = Some((0, vec![mc.top2]));
                                            mtp_drafted += 1;
                                        }
                                    }
                                }
                                pld_drafted += pld_here.len();
                                trunk.extend(pld_here);
                                break;
                            }

                            if let Some(mc) = m_cur {
                                if is_stop_tok(mc.top1) {
                                    break;
                                }
                                let margin = mc.logit1 - mc.logit2;
                                let pld_disagrees = live_n_here >= 2
                                    && !pld_here.is_empty()
                                    && pld_here[0] != mc.top1
                                    && !is_stop_tok(pld_here[0]);
                                if fork_candidate.is_none() && (margin < 2.8 || pld_disagrees) {
                                    if pld_disagrees {
                                        let take = pld_here.len().min(3);
                                        fork_candidate = Some((d, pld_here[..take].to_vec()));
                                        pld_drafted += take;
                                    } else if mc.top2 != mc.top1
                                        && !is_stop_tok(mc.top2)
                                        && mc.top2 != 0
                                    {
                                        fork_candidate = Some((d, vec![mc.top2]));
                                        mtp_drafted += 1;
                                    }
                                }
                                trunk.push(mc.top1);
                                mtp_drafted += 1;
                                prev_margin = margin;
                            } else {
                                if live_n_here >= 2 && !pld_here.is_empty() {
                                    pld_drafted += pld_here.len();
                                    trunk.extend(pld_here);
                                }
                                break;
                            }
                        }

                        // Extend any remaining trunk capacity up to `trunk_cap` (`5`) via live AST history!
                        if !trunk.is_empty() && trunk.len() < trunk_cap {
                            let mut probe = history.clone();
                            probe.extend_from_slice(&trunk);
                            let (ext, ext_n) = self.pld.draft_live_only(
                                &probe,
                                trunk_cap - trunk.len(),
                                2,
                                eos_pair,
                            );
                            if ext_n >= 2 && !ext.is_empty() {
                                pld_drafted += ext.len();
                                trunk.extend(ext);
                            }
                        }

                        batch.extend_from_slice(&trunk);
                        let tmp_split = batch.len();

                        // Fill remaining `BM = 8` slots (`8 - batch.len()`) with Branch B forked at `p_slot`!
                        let rem_tile = 8usize.saturating_sub(batch.len());
                        if !trunk.is_empty() && rem_tile >= 1 {
                            if fork_candidate.is_none() {
                                if let Some(m0) = last_mtp_draft {
                                    if m0.top2 != trunk[0] && !is_stop_tok(m0.top2) && m0.top2 != 0 {
                                        fork_candidate = Some((0, vec![m0.top2]));
                                        mtp_drafted += 1;
                                    }
                                }
                            }
                            if let Some((p_slot, mut alt_b)) = fork_candidate {
                                let rem_gen = (max_new_tokens - generated.len())
                                    .saturating_sub(p_slot);
                                let cap_b = rem_tile.min(rem_gen).min(3);
                                if p_slot < trunk.len()
                                    && cap_b >= 1
                                    && !alt_b.is_empty()
                                    && alt_b[0] != trunk[p_slot]
                                    && !is_stop_tok(alt_b[0])
                                {
                                    alt_b.truncate(cap_b);
                                    if alt_b.len() < cap_b {
                                        let mut probe_b = history.clone();
                                        probe_b.extend_from_slice(&trunk[..p_slot]);
                                        probe_b.extend_from_slice(&alt_b);
                                        let (ext_b, ext_bn) = self.pld.draft_live_only(
                                            &probe_b,
                                            cap_b - alt_b.len(),
                                            2,
                                            eos_pair,
                                        );
                                        if ext_bn >= 2 && !ext_b.is_empty() {
                                            pld_drafted += ext_b.len();
                                            alt_b.extend(ext_b);
                                        }
                                    }
                                    branch_parent = p_slot;
                                    batch.extend_from_slice(&alt_b);
                                }
                            }
                        }

                        branch_split = if batch.len() > tmp_split {
                            tmp_split
                        } else {
                            branch_parent = 0;
                            batch.len()
                        };
                    }
                } else {
                    // Legacy linear speculative modes (`Pld`, `MtpPld`, `Mtp2Pld`, `Mtp3Pld`)
                    let mut drafts = Vec::with_capacity(max_draft);
                    let (pld_direct, live_n) =
                        self.pld.draft_with_confidence(&history, max_draft, eos_pair);
                    if live_n >= 3 && !pld_direct.is_empty() {
                        let keep = if live_n >= 4 { 15 } else { 7 }.min(pld_direct.len());
                        pld_drafted += keep;
                        drafts.extend_from_slice(&pld_direct[..keep]);
                    } else if use_mtp {
                        if let Some(m1) = last_mtp_draft {
                            if !is_stop_tok(m1.top1) && drafts.len() < max_draft {
                                drafts.push(m1.top1);
                                mtp_drafted += 1;

                                for step_idx in 1..mtp_chain_depth {
                                    if drafts.len() >= max_draft.min(7) {
                                        break;
                                    }
                                    let mut probe_hist = history.clone();
                                    probe_hist.extend_from_slice(&drafts);
                                    let (pld_tail, tail_live_n) = self.pld.draft_with_confidence(
                                        &probe_hist,
                                        max_draft.min(7) - drafts.len(),
                                        eos_pair,
                                    );
                                    if tail_live_n >= 3 && !pld_tail.is_empty() {
                                        pld_drafted += pld_tail.len();
                                        drafts.extend(pld_tail);
                                        break;
                                    }
                                    let prev_draft = *drafts.last().unwrap();
                                    if let Some(mn) = self.forward_mtp_step(
                                        &[prev_draft],
                                        false,
                                        cur_pos + step_idx - 1,
                                        true,
                                    )? {
                                        if !is_stop_tok(mn.top1) {
                                            drafts.push(mn.top1);
                                            mtp_drafted += 1;
                                        } else {
                                            break;
                                        }
                                    } else {
                                        break;
                                    }
                                }
                            }
                        }
                    }

                    let fill_cap = max_draft.min(7);
                    if drafts.len() < fill_cap {
                        let mut tmp_hist = history.clone();
                        tmp_hist.extend_from_slice(&drafts);
                        let extra = self.pld.draft(&tmp_hist, fill_cap - drafts.len(), eos_pair);
                        pld_drafted += extra.len();
                        drafts.extend(extra);
                    }
                    batch.extend_from_slice(&drafts);
                    branch_split = batch.len();
                }

                // Verify entire batch (linear or 2-branch tree) in ONE 32-layer sweep!
                let target_preds = self.forward_main_sweep(
                    &batch,
                    cur_pos,
                    branch_parent,
                    branch_split,
                    prev_accepted_mask,
                    pending_branch_b_kv,
                    false, // zero-copy Rank-1 Delta-Log speculative mode!
                    true,
                    false,
                )?;
                sweeps += 1;

                let vr = verify_tree_drafts(
                    &batch,
                    branch_parent,
                    branch_split,
                    &target_preds,
                    eos_pair,
                );
                let k_acc = 1 + vr.confirmed.len();
                prev_accepted_mask = vr.accepted_mask;

                if vr.branch_b_accepted > 0 {
                    branch_b_hits += 1;
                    pending_branch_b_kv =
                        Some((cur_pos + branch_parent + 1, vr.branch_b_accepted));
                    // Compact accepted Branch-B hidden states `x_cur[branch_split..branch_split + k_b]`
                    // into `x_cur[branch_parent + 1..branch_parent + 1 + k_b]` (`Shared` UMA buffer, ~0.2 us)!
                    let src_start = branch_split * dim;
                    let src_end = (branch_split + vr.branch_b_accepted) * dim;
                    let dst_start = (branch_parent + 1) * dim;
                    self.scratch
                        .x_cur
                        .as_mut_slice::<f32>()
                        .copy_within(src_start..src_end, dst_start);
                } else {
                    pending_branch_b_kv = None;
                }

                let mut sweep_emitted = Vec::with_capacity(vr.confirmed.len() + 1);
                for &ct in &vr.confirmed {
                    if generated.len() < max_new_tokens {
                        generated.push(ct);
                        history.push(ct);
                        sweep_emitted.push(ct);
                    }
                }

                if is_stop_tok(vr.bonus_tok) || generated.len() >= max_new_tokens {
                    if !sweep_emitted.is_empty() {
                        self.record_seen_tokens(&sweep_emitted);
                        if let Some(cb) = on_tokens.as_mut() {
                            cb(&sweep_emitted);
                        }
                    }
                    cur_pos += k_acc;
                    let _ = cur_pos;
                    break;
                }

                generated.push(vr.bonus_tok);
                history.push(vr.bonus_tok);
                sweep_emitted.push(vr.bonus_tok);
                self.record_seen_tokens(&sweep_emitted);
                if let Some(cb) = on_tokens.as_mut() {
                    cb(&sweep_emitted);
                }

                // Update Native MTP KV cache on all `k_acc` accepted transitions `[confirmed..., bonus_tok]`
                // paired with `x_cur[0..k_acc]` at `cur_pos .. cur_pos + k_acc`, and produce next `(top1, top2)`!
                if use_mtp {
                    let mut mtp_next = Vec::with_capacity(k_acc);
                    mtp_next.extend_from_slice(&vr.confirmed);
                    mtp_next.push(vr.bonus_tok);
                    last_mtp_draft = self.forward_mtp_step(&mtp_next, true, cur_pos, true)?;
                }

                cur_pos += k_acc;
                pending_tok = vr.bonus_tok;
            }

            if !stop_strings.is_empty() {
                if let Ok(partial) = self.tokenizer.decode(&generated, true) {
                    let search_base = if require_think_close {
                        partial.find("</think>").map(|p| p + "</think>".len())
                    } else {
                        Some(0)
                    };
                    if let Some(base) = search_base {
                        if let Some(rel_cut) = stop_strings
                            .iter()
                            .filter_map(|s| partial[base..].find(s))
                            .min()
                        {
                            let cut = base + rel_cut;
                            let trimmed = partial[..cut].to_string();
                            let decode_ms = t_decode_start.elapsed().as_secs_f64() * 1000.0;
                            let mem = self.memory_snapshot()?;
                            let gen_cnt = generated.len();
                            let decode_cnt = gen_cnt.saturating_sub(1);
                            return Ok(GenerationStats {
                                text: trimmed,
                                token_ids: generated,
                                prompt_tokens: prompt_tokens.len(),
                                generated_tokens: gen_cnt,
                                prefill_ms,
                                prefill_tok_per_s: (prompt_tokens.len() as f64)
                                    / (prefill_ms / 1000.0).max(1e-9),
                                decode_ms,
                                main_gpu_ms: self.acc_main_gpu_ms,
                                mtp_gpu_ms: self.acc_mtp_gpu_ms,
                                decode_tok_per_s: (decode_cnt as f64)
                                    / (decode_ms / 1000.0).max(1e-9),
                                sweeps,
                                mean_accepted_per_sweep: (decode_cnt as f64)
                                    / (sweeps.max(1) as f64),
                                mtp_drafted,
                                pld_drafted,
                                branch_b_hits,
                                layer_mode: format!("{:?}", self.layer_ring.mode()),
                                spec_mode: format!("{spec_mode:?}"),
                                memory: mem,
                            });
                        }
                    }
                }
            }
        }

        let decode_ms = t_decode_start.elapsed().as_secs_f64() * 1000.0;
        let text = self
            .tokenizer
            .decode(&generated, true)
            .unwrap_or_else(|_| String::new());
        let mem = self.memory_snapshot()?;
        let gen_cnt = generated.len();
        let decode_cnt = gen_cnt.saturating_sub(1);

        Ok(GenerationStats {
            text,
            token_ids: generated,
            prompt_tokens: prompt_tokens.len(),
            generated_tokens: gen_cnt,
            prefill_ms,
            prefill_tok_per_s: (prompt_tokens.len() as f64) / (prefill_ms / 1000.0).max(1e-9),
            decode_ms,
            main_gpu_ms: self.acc_main_gpu_ms,
            mtp_gpu_ms: self.acc_mtp_gpu_ms,
            decode_tok_per_s: (decode_cnt as f64) / (decode_ms / 1000.0).max(1e-9),
            sweeps,
            mean_accepted_per_sweep: (decode_cnt as f64) / (sweeps.max(1) as f64),
            mtp_drafted,
            pld_drafted,
            branch_b_hits,
            layer_mode: format!("{:?}", self.layer_ring.mode()),
            spec_mode: format!("{spec_mode:?}"),
            memory: mem,
        })
    }

    /// Profiles per-kernel-family GPU hardware duration (`GPUStartTime..GPUEndTime`) across 1 full 32-layer sweep
    /// for `m_len` tokens (`1..=16`), plus compares `NoCopy mmap` vs `AnonShared` bandwidth on `SuperBlock 0`!
    pub fn profile_sweep(&mut self, m_len: usize) -> Result<()> {
        let toks = vec![100u32; m_len];
        let dim = self.manifest.config.hidden_size;
        self.gather_embeddings_cpu_neon(
            &toks,
            &mut self.scratch.x_cur.as_mut_slice::<f32>()[..m_len * dim],
        );

        // Warmup 2 sweeps
        for i in 0..2 {
            let _ = self.forward_main_sweep(
                &toks,
                i * m_len,
                0,
                m_len,
                0,
                None,
                true,
                true,
                m_len > 16,
            )?;
        }

        let run_one = |f: &dyn Fn(&ComputeEncoder<'_>)| -> Result<f64> {
            let cb = self.queue.command_buffer()?;
            let enc = cb.compute_encoder()?;
            f(&enc);
            enc.end();
            cb.commit_and_wait()?;
            Ok(cb.gpu_duration_ms())
        };

        let mut t_norm = 0.0;
        let mut t_q4_mv = 0.0;
        let mut t_swiglu = 0.0;
        let mut t_deltanet = 0.0;
        let mut t_fa4 = 0.0;
        let mut bytes_q4_mv = 0usize;
        let mut bytes_swiglu = 0usize;

        let cfg = &self.manifest.config;
        let eps = cfg.rms_norm_eps;
        let hk = cfg.linear_num_key_heads;
        let hv = cfg.linear_num_value_heads;
        let dk = cfg.linear_key_head_dim;
        let dv = cfg.linear_value_head_dim;
        let conv_dim = 2 * hk * dk + hv * dv;
        let delta_in_stride = conv_dim + hv * dv + 2 * hv;
        let dk_f32 = dk as f32;
        let num_q_heads = cfg.num_attention_heads;
        let num_kv_heads = cfg.num_key_value_heads;
        let head_dim = cfg.head_dim;
        let gqa_ratio = (num_q_heads / num_kv_heads).max(1);
        let qkvg_stride = (2 * num_q_heads + 2 * num_kv_heads) * head_dim;
        let scale_log2 = (1.0f32 / (head_dim as f32).sqrt()) * std::f32::consts::LOG2_E;

        for (b_idx, sb) in self.manifest.superblocks.iter().enumerate() {
            let seg_buf = self.layer_ring.uma_buffer(b_idx);
            for layer in &sb.layers {
                match layer {
                    LayerDesc::DeltaNet(d) => {
                        let slot = self.layer_to_slot[d.layer_idx];
                        let ds = &self.delta_states[slot];
                        t_norm += run_one(&|enc| {
                            let p = RmsNormParams { dim: dim as u32, num_tokens: m_len as u32, eps, add_residual: 0 };
                            enc.set_pipeline(&self.pso.rmsnorm_or_residual);
                            enc.set_buffer(0, &self.scratch.x_cur, 0);
                            enc.set_buffer(1, &self.scratch.x_cur, 0);
                            enc.set_buffer(2, seg_buf, d.input_norm.offset);
                            enc.set_buffer(3, &self.scratch.x_norm, 0);
                            enc.set_bytes(4, &p);
                            enc.dispatch_threadgroups(MtlSize::d1(m_len), MtlSize::d1(256));
                        })?;
                        t_q4_mv += run_one(&|enc| {
                            self.encode_q4_linear(enc, &self.scratch.x_norm, seg_buf, &d.w_delta_in, &self.scratch.proj_big, m_len, false);
                        })?;
                        bytes_q4_mv += d.w_delta_in.weights.len + d.w_delta_in.scales_biases.len;

                        t_deltanet += run_one(&|enc| {
                            let prep = DeltaPrepParams {
                                num_tokens: m_len as u32,
                                prev_accepted_mask: 0,
                                commit_direct: 1,
                                rms_eps: eps / dk_f32,
                                branch_split: m_len as u32,
                                branch_parent: 0,
                                hk: hk as u32,
                                hv: hv as u32,
                                dk: dk as u32,
                                dv: dv as u32,
                                conv_dim: conv_dim as u32,
                                delta_in_stride: delta_in_stride as u32,
                                q_scale: 1.0f32 / dk_f32,
                                k_scale: 1.0f32 / dk_f32.sqrt(),
                            };
                            enc.set_pipeline(&self.pso.deltanet_conv1d_silu);
                            enc.set_buffer(0, &self.scratch.proj_big, 0);
                            enc.set_buffer(1, seg_buf, d.conv1d_w.offset);
                            enc.set_buffer(2, &ds.conv_committed, 0);
                            enc.set_buffer(3, &ds.qkv_logs[0], 0);
                            enc.set_buffer(4, &ds.qkv_logs[1], 0);
                            enc.set_buffer(5, &self.scratch.conv_out, 0);
                            enc.set_bytes(6, &prep);
                            enc.dispatch_threadgroups(MtlSize::d1(conv_dim.div_ceil(256)), MtlSize::d1(256));
                            enc.memory_barrier_buffers();

                            enc.set_pipeline(&self.pso.deltanet_norm_qk_gates);
                            enc.set_buffer(0, &self.scratch.conv_out, 0);
                            enc.set_buffer(1, &self.scratch.proj_big, 0);
                            enc.set_buffer(2, seg_buf, d.a_log.offset);
                            enc.set_buffer(3, seg_buf, d.dt_bias.offset);
                            enc.set_buffer(4, &self.scratch.g_buf, 0);
                            enc.set_buffer(5, &self.scratch.beta_buf, 0);
                            enc.set_buffer(6, &ds.k_logs[1], 0);
                            enc.set_buffer(7, &ds.g_logs[1], 0);
                            enc.set_bytes(8, &prep);
                            enc.dispatch_threadgroups(MtlSize::d2(2 * hk + 1, m_len), MtlSize::d1(32));
                            enc.memory_barrier_buffers();

                            let sp = DeltaStepParams {
                                num_tokens: m_len as u32,
                                prev_accepted_mask: 0,
                                commit_direct: 1,
                                norm_eps: eps,
                                branch_split: m_len as u32,
                                branch_parent: 0,
                                hk: hk as u32,
                                hv: hv as u32,
                                dk: dk as u32,
                                dv: dv as u32,
                                conv_dim: conv_dim as u32,
                                delta_in_stride: delta_in_stride as u32,
                            };
                            enc.set_pipeline(&self.pso.deltanet_step_verify);
                            enc.set_buffer(0, &self.scratch.conv_out, 0);
                            enc.set_buffer(1, &self.scratch.g_buf, 0);
                            enc.set_buffer(2, &self.scratch.beta_buf, 0);
                            enc.set_buffer(3, &ds.state_committed, 0);
                            enc.set_buffer(4, &ds.k_logs[0], 0);
                            enc.set_buffer(5, &ds.g_logs[0], 0);
                            enc.set_buffer(6, &ds.d_logs[0], 0);
                            enc.set_buffer(7, &ds.d_logs[1], 0);
                            enc.set_buffer(8, &self.scratch.attn_mid, 0);
                            enc.set_bytes(9, &sp);
                            enc.dispatch_threadgroups(MtlSize::d2(dv.div_ceil(32), hv), MtlSize::d1(128));
                            enc.memory_barrier_buffers();

                            enc.set_pipeline(&self.pso.deltanet_rmsnorm_gated);
                            enc.set_buffer(0, &self.scratch.attn_mid, 0);
                            enc.set_buffer(1, &self.scratch.proj_big, 0);
                            enc.set_buffer(2, seg_buf, d.delta_norm_w.offset);
                            enc.set_bytes(3, &sp);
                            enc.dispatch_threadgroups(MtlSize::d2(hv, m_len), MtlSize::d1(32));
                        })?;

                        t_q4_mv += run_one(&|enc| {
                            self.encode_q4_linear(enc, &self.scratch.attn_mid, seg_buf, &d.w_delta_out, &self.scratch.x_cur, m_len, true);
                        })?;
                        bytes_q4_mv += d.w_delta_out.weights.len + d.w_delta_out.scales_biases.len;

                        t_swiglu += run_one(&|enc| {
                            self.encode_q4_swiglu_only(enc, seg_buf, &d.w_gate_up, m_len);
                        })?;
                        bytes_swiglu += d.w_gate_up.weights.len + d.w_gate_up.scales_biases.len;

                        t_q4_mv += run_one(&|enc| {
                            self.encode_q4_linear(enc, &self.scratch.mlp_mid, seg_buf, &d.w_down, &self.scratch.x_cur, m_len, true);
                        })?;
                        bytes_q4_mv += d.w_down.weights.len + d.w_down.scales_biases.len;
                    }
                    LayerDesc::FullGqa(g) => {
                        let slot = self.layer_to_slot[g.layer_idx];
                        self.paged_kv.ensure_token_capacity(&self.device, 256 + m_len + 16)?;
                        let n_ap = self.paged_kv.fill_dense_active_pages(256 + m_len);
                        let num_slots = self.paged_kv.num_slots as u32;
                        let kv_page_bytes = self.paged_kv.kv_page_bytes as u32;
                        let kv_vq_off = self.paged_kv.kv_vq_off as u32;
                        let kv_ks_off = self.paged_kv.kv_ks_off as u32;
                        let kv_vs_off = self.paged_kv.kv_vs_off as u32;
                        t_q4_mv += run_one(&|enc| {
                            self.encode_q4_linear(enc, &self.scratch.x_norm, seg_buf, &g.w_qkvg, &self.scratch.proj_big, m_len, false);
                        })?;
                        bytes_q4_mv += g.w_qkvg.weights.len + g.w_qkvg.scales_biases.len;

                        t_fa4 += run_one(&|enc| {
                            let prep = PagedQkvgPrepParams {
                                num_tokens: m_len as u32,
                                start_pos: 256,
                                eps,
                                branch_split: m_len as u32,
                                branch_parent: 0,
                                base_frozen_pages: 0,
                                layer_slot: slot as u32,
                                num_slots,
                                num_q_heads: num_q_heads as u32,
                                num_kv_heads: num_kv_heads as u32,
                                head_dim: head_dim as u32,
                                rotary_half: (cfg.rotary_dim / 2) as u32,
                                qkvg_stride: qkvg_stride as u32,
                                kv_page_bytes,
                                kv_vq_off,
                                kv_ks_off,
                                kv_vs_off,
                                use_mrope_3d: 0,
                                rope_pos_delta: 0,
                                mrope_h_limit: 33,
                                mrope_w_limit: 30,
                            };
                            enc.set_pipeline(&self.pso.qkvg_norm_rope_paged_q8kv);
                            enc.set_buffer(0, &self.scratch.proj_big, 0);
                            enc.set_buffer(1, seg_buf, g.q_norm_w.offset);
                            enc.set_buffer(2, seg_buf, g.k_norm_w.offset);
                            enc.set_buffer(3, &self.scratch.rope_inv_freq, 0);
                            enc.set_buffer(4, &self.scratch.q_rot, 0);
                            enc.set_buffer(5, &self.scratch.gate_sig, 0);
                            enc.set_buffer(6, &self.paged_kv.session_kv_buf, 0);
                            enc.set_buffer(7, &self.paged_kv.branch_b_scratch_buf, 0);
                            enc.set_bytes(8, &prep);
                            enc.set_buffer(9, &self.scratch.rope_pos_3d, 0);
                            enc.dispatch_threadgroups(MtlSize::d2(num_q_heads + num_kv_heads, m_len), MtlSize::d1(32));
                            enc.memory_barrier_buffers();

                            if m_len > 16 {
                                let fp = Fa4PagedParams {
                                    num_tokens: m_len as u32,
                                    start_pos: 256,
                                    num_active_pages: n_ap as u32,
                                    num_splits: 1,
                                    scale_log2,
                                    branch_split: m_len as u32,
                                    branch_parent: 0,
                                    base_frozen_pages: 0,
                                    layer_slot: slot as u32,
                                    num_slots,
                                    num_q_heads: num_q_heads as u32,
                                    num_kv_heads: num_kv_heads as u32,
                                    head_dim: head_dim as u32,
                                    kv_page_bytes,
                                    kv_vq_off,
                                    kv_ks_off,
                                    kv_vs_off,
                                    pad0: 0,
                                };
                                enc.set_pipeline(&self.pso.fa4_gqa_paged_prefill_bq8);
                                enc.set_buffer(0, &self.scratch.q_rot, 0);
                                enc.set_buffer(1, &self.scratch.gate_sig, 0);
                                enc.set_buffer(2, self.paged_kv.base_kv_buffer(), 0);
                                enc.set_buffer(3, &self.paged_kv.session_kv_buf, 0);
                                enc.set_buffer(4, &self.paged_kv.active_pages_buf, 0);
                                enc.set_buffer(5, &self.scratch.attn_mid, 0);
                                enc.set_bytes(6, &fp);
                                enc.dispatch_threadgroups(MtlSize::d2(num_kv_heads, m_len.div_ceil(8)), MtlSize::d1(gqa_ratio * 2 * 32));
                            } else {
                                let fp = Fa4PagedParams {
                                    num_tokens: m_len as u32,
                                    start_pos: 256,
                                    num_active_pages: n_ap as u32,
                                    num_splits: 4,
                                    scale_log2,
                                    branch_split: m_len as u32,
                                    branch_parent: 0,
                                    base_frozen_pages: 0,
                                    layer_slot: slot as u32,
                                    num_slots,
                                    num_q_heads: num_q_heads as u32,
                                    num_kv_heads: num_kv_heads as u32,
                                    head_dim: head_dim as u32,
                                    kv_page_bytes,
                                    kv_vq_off,
                                    kv_ks_off,
                                    kv_vs_off,
                                    pad0: 0,
                                };
                                enc.set_pipeline(&self.pso.fa4_gqa_paged_kv);
                                enc.set_buffer(0, &self.scratch.q_rot, 0);
                                enc.set_buffer(1, &self.scratch.gate_sig, 0);
                                enc.set_buffer(2, self.paged_kv.base_kv_buffer(), 0);
                                enc.set_buffer(3, &self.paged_kv.session_kv_buf, 0);
                                enc.set_buffer(4, &self.paged_kv.branch_b_scratch_buf, 0);
                                enc.set_buffer(5, &self.paged_kv.active_pages_buf, 0);
                                enc.set_buffer(6, &self.scratch.fa4_part_o, 0);
                                enc.set_buffer(7, &self.scratch.fa4_part_ml, 0);
                                enc.set_buffer(8, &self.scratch.attn_mid, 0);
                                enc.set_bytes(9, &fp);
                                enc.dispatch_threadgroups(MtlSize::d3(num_kv_heads, m_len, 4), MtlSize::d1(gqa_ratio * 32));
                                enc.memory_barrier_buffers();

                                enc.set_pipeline(&self.pso.fa4_gqa_reduce_splits);
                                enc.set_buffer(0, &self.scratch.fa4_part_o, 0);
                                enc.set_buffer(1, &self.scratch.fa4_part_ml, 0);
                                enc.set_buffer(2, &self.scratch.gate_sig, 0);
                                enc.set_buffer(3, &self.scratch.attn_mid, 0);
                                enc.set_bytes(4, &fp);
                                enc.dispatch_threadgroups(MtlSize::d2(num_q_heads, m_len), MtlSize::d1(32));
                            }
                        })?;

                        t_q4_mv += run_one(&|enc| {
                            self.encode_q4_linear(enc, &self.scratch.attn_mid, seg_buf, &g.w_o, &self.scratch.x_cur, m_len, true);
                        })?;
                        bytes_q4_mv += g.w_o.weights.len + g.w_o.scales_biases.len;

                        t_swiglu += run_one(&|enc| {
                            self.encode_q4_swiglu_only(enc, seg_buf, &g.w_gate_up, m_len);
                        })?;
                        bytes_swiglu += g.w_gate_up.weights.len + g.w_gate_up.scales_biases.len;

                        t_q4_mv += run_one(&|enc| {
                            self.encode_q4_linear(enc, &self.scratch.mlp_mid, seg_buf, &g.w_down, &self.scratch.x_cur, m_len, true);
                        })?;
                        bytes_q4_mv += g.w_down.weights.len + g.w_down.scales_biases.len;
                    }
                }
            }
        }

        let lm_desc = &self.manifest.shared_gpu.active_lm_head;
        let bytes_lm = lm_desc.weights.len + lm_desc.scales_biases.len;
        let t_lm = run_one(&|enc| {
            self.encode_final_norm_and_lm_head(
                enc,
                &self.scratch.x_cur,
                m_len - 1,
                &self.manifest.shared_gpu.final_norm,
                1,
                None,
            );
        })?;

        // Also test anonymous `alloc_shared` copy vs `NoCopy mmap` on SuperBlock 0's `w_down`!
        let sb0_seg = &self.manifest.superblocks[0];
        let anon_buf = self.device.alloc_shared(sb0_seg.byte_len)?;
        anon_buf.as_mut_bytes()[..sb0_seg.byte_len]
            .copy_from_slice(&self.mmap[sb0_seg.file_offset..sb0_seg.file_offset + sb0_seg.byte_len]);
        let w_down0 = match &sb0_seg.layers[0] {
            LayerDesc::DeltaNet(d) => &d.w_down,
            LayerDesc::FullGqa(g) => &g.w_down,
        };
        let _ = run_one(&|enc| {
            self.encode_q4_linear(enc, &self.scratch.mlp_mid, &anon_buf, w_down0, &self.scratch.x_cur, m_len, false);
        })?;
        let t_nocopy_d0 = run_one(&|enc| {
            self.encode_q4_linear(enc, &self.scratch.mlp_mid, self.layer_ring.uma_buffer(0), w_down0, &self.scratch.x_cur, m_len, false);
        })?;
        let t_anon_d0 = run_one(&|enc| {
            self.encode_q4_linear(enc, &self.scratch.mlp_mid, &anon_buf, w_down0, &self.scratch.x_cur, m_len, false);
        })?;
        let b_d0 = (w_down0.weights.len + w_down0.scales_biases.len) as f64;

        println!("=== PROFILE M={m_len} ===");
        println!("  q4g64_mv     : {:6.2} ms ({:6.2} GB/s, {:.1} MB)", t_q4_mv, (bytes_q4_mv as f64 / 1e9) / (t_q4_mv / 1e3), bytes_q4_mv as f64 / 1e6);
        println!("  q4g64_swiglu : {:6.2} ms ({:6.2} GB/s, {:.1} MB)", t_swiglu, (bytes_swiglu as f64 / 1e9) / (t_swiglu / 1e3), bytes_swiglu as f64 / 1e6);
        println!("  active_lm    : {:6.2} ms ({:6.2} GB/s, {:.1} MB)", t_lm, (bytes_lm as f64 / 1e9) / (t_lm / 1e3), bytes_lm as f64 / 1e6);
        println!("  deltanet_rec : {:6.2} ms", t_deltanet);
        println!("  fa4_attn     : {:6.2} ms", t_fa4);
        println!("  rmsnorm      : {:6.2} ms", t_norm);
        println!("  TOTAL SUM    : {:6.2} ms", t_q4_mv + t_swiglu + t_lm + t_deltanet + t_fa4 + t_norm);
        println!("  NoCopy w_down: {:6.3} ms ({:6.2} GB/s) vs AnonShared w_down: {:6.3} ms ({:6.2} GB/s)",
            t_nocopy_d0, (b_d0 / 1e9) / (t_nocopy_d0 / 1e3),
            t_anon_d0,   (b_d0 / 1e9) / (t_anon_d0 / 1e3));
        Ok(())
    }

    /// Formats a Qwen3.5 ChatML prompt with optional `enable_thinking` and `assistant_prefix`
    /// (e.g. `<<<RUST>>>\npub fn ... {\n` for instant deterministic prefix fast-forwarding!).
    pub fn generate_chat(
        &mut self,
        system_prompt: &str,
        user_prompt: &str,
        assistant_prefix: &str,
        enable_thinking: bool,
        max_new_tokens: usize,
        spec_mode: SpecMode,
        stop_strings: &[&str],
    ) -> Result<GenerationStats> {
        let think_prefix = if enable_thinking {
            "<think>\n"
        } else {
            "<think>\n\n</think>\n\n"
        };
        let full_prompt = format!(
            "<|im_start|>system\n{system_prompt}<|im_end|>\n<|im_start|>user\n{user_prompt}<|im_end|>\n<|im_start|>assistant\n{think_prefix}{assistant_prefix}"
        );
        let enc = self
            .tokenizer
            .encode(full_prompt.as_str(), false)
            .map_err(|e| anyhow::anyhow!("tokenizer encode failed: {e}"))?;
        self.active_sampling = SamplingParams::default();
        self.active_use_full_vocab = self.resolve_use_full_vocab(enc.get_ids());
        let mut stats = self.generate_tokens_inner(
            enc.get_ids(),
            0,
            max_new_tokens,
            spec_mode,
            stop_strings,
            None,
            enable_thinking,
            false,
            None,
        )?;
        if !assistant_prefix.is_empty() {
            stats.text = format!("{assistant_prefix}{}", stats.text);
        }
        Ok(stats)
    }

    fn compute_hskv_hash(&self, system_prompt: &str, ws_ctx: &str, use_mtp: bool) -> String {
        let mut h1: u64 = 0xcbf29ce484222325;
        let mut h2: u64 = 0x84222325cbf29ce4;
        for chunk in [
            self.model_fingerprint.as_bytes(),
            b"\x1e",
            &self.manifest.config.active_vocab_size.to_le_bytes()[..],
            &[u8::from(use_mtp)][..],
            system_prompt.as_bytes(),
            b"\x1f",
            ws_ctx.as_bytes(),
        ] {
            for &b in chunk {
                h1 ^= b as u64;
                h1 = h1.wrapping_mul(0x100000001b3);
                h2 = h2.wrapping_add(b as u64).wrapping_mul(0x9e3779b97f4a7c15);
            }
        }
        format!("{h1:016x}{h2:016x}")
    }

    /// Ensures `.human/cache/context.hskv` exists on SSD and is mounted Zero-Copy via `mmap`,
    /// restoring the 24-layer `DeltaNet` state + partial tail page and returning `(committed_len, cache_hit)`.
    fn prepare_persistent_hskv_prefix(
        &mut self,
        cache_path: &Path,
        ctx_hash: &str,
        ws_ids: &[u32],
        use_mtp: bool,
    ) -> Result<(usize, bool)> {
        ensure!(ws_ids.len() >= 2, "ws_ids must have at least 2 tokens");
        let committed_len = ws_ids.len() - 1;
        let mut cache_hit = self.paged_kv.try_mount_hskv_snapshot(
            &self.device,
            cache_path,
            ctx_hash,
            use_mtp,
        )?;

        if !cache_hit {
            self.paged_kv.unmount_base();
            self.reset_state();

            let mut cur = 0usize;
            while cur < committed_len {
                let chunk_cap = if self
                    .paged_kv
                    .budget_mode
                    .use_sparse(cur + KV_PAGE_TOKENS)
                {
                    KV_PAGE_TOKENS
                } else {
                    MAX_BATCH_M
                };
                let end = (cur + chunk_cap).min(committed_len);
                let chunk = &ws_ids[cur..end];
                let _ = self.forward_main_sweep(
                    chunk,
                    cur,
                    0,
                    chunk.len(),
                    0,
                    None,
                    true,
                    false,
                    true,
                )?;
                if use_mtp {
                    let mtp_next = &ws_ids[cur + 1..end + 1];
                    let _ = self.forward_mtp_step(mtp_next, true, cur, false)?;
                }
                cur = end;
            }

            let conv_refs: Vec<&[u8]> = self
                .delta_states
                .iter()
                .map(|ds| ds.conv_committed.as_bytes())
                .collect();
            let state_refs: Vec<&[u8]> = self
                .delta_states
                .iter()
                .map(|ds| ds.state_committed.as_bytes())
                .collect();
            self.paged_kv.save_hskv_snapshot(
                cache_path,
                ctx_hash,
                &ws_ids[..committed_len],
                use_mtp,
                &conv_refs,
                &state_refs,
            )?;
            let mounted = self.paged_kv.try_mount_hskv_snapshot(
                &self.device,
                cache_path,
                ctx_hash,
                use_mtp,
            )?;
            ensure!(mounted, "failed to mount newly written .hskv snapshot");
            cache_hit = false;
        }

        // Restore DeltaNet `conv_committed` + `state_committed` from `mounted_base` (`< 0.35 ms`!)
        let base = self.paged_kv.mounted_base.as_ref().unwrap();
        if let Some(first_ds) = self.delta_states.first() {
            let conv_stride = first_ds.conv_committed.len();
            let state_stride = first_ds.state_committed.len();
            ensure!(
                base.delta_conv_all.len() == self.delta_states.len() * conv_stride
                    && base.delta_state_all.len() == self.delta_states.len() * state_stride,
                "corrupted .hskv DeltaNet payload: conv={} (expected {}), state={} (expected {})",
                base.delta_conv_all.len(),
                self.delta_states.len() * conv_stride,
                base.delta_state_all.len(),
                self.delta_states.len() * state_stride
            );
            for (i, ds) in self.delta_states.iter_mut().enumerate() {
                ds.conv_committed
                    .as_mut_bytes()
                    .copy_from_slice(&base.delta_conv_all[i * conv_stride..(i + 1) * conv_stride]);
                ds.state_committed
                    .as_mut_bytes()
                    .copy_from_slice(&base.delta_state_all[i * state_stride..(i + 1) * state_stride]);
            }
        }
        self.turn_ring.clear();
        self.log_parity = 0;
        self.acc_main_gpu_ms = 0.0;
        self.acc_mtp_gpu_ms = 0.0;
        Ok((committed_len, cache_hit))
    }

    /// Persistent daemon entry point: supports BOTH persistent disk-backed `.human/cache/context.hskv`
    /// (`workspace_context` + `context_cache_path` across entire Cargo crates & CLI invocations!) AND
    /// automatic in-RAM `0.35 ms` `PrefixSnapshot` reuse, plus cross-method AST token carryover!
    #[allow(clippy::too_many_arguments)]
    pub fn generate_daemon_chat(
        &mut self,
        system_prompt: &str,
        user_prompt: &str,
        assistant_prefix: &str,
        enable_thinking: bool,
        max_new_tokens: usize,
        spec_mode: SpecMode,
        stop_strings: &[&str],
        workspace_context: Option<&str>,
        context_cache_path: Option<&Path>,
    ) -> Result<(GenerationStats, usize, bool)> {
        let think_prefix = if enable_thinking {
            "<think>\n"
        } else {
            "<think>\n\n</think>\n\n"
        };
        let use_mtp = matches!(
            spec_mode,
            SpecMode::MtpPld | SpecMode::Mtp2Pld | SpecMode::Mtp3Pld | SpecMode::MtpTree
        ) && self.manifest.shared_gpu.mtp.is_some();

        if let (Some(ws_ctx), Some(cache_path)) = (
            workspace_context.filter(|s| !s.trim().is_empty()),
            context_cache_path,
        ) {
            let ws_prefix_str = format!(
                "<|im_start|>system\n{system_prompt}<|im_end|>\n<|im_start|>user\n{ws_ctx}\n\n"
            );
            let suffix_str = format!(
                "{user_prompt}<|im_end|>\n<|im_start|>assistant\n{think_prefix}{assistant_prefix}"
            );
            let ws_enc = self
                .tokenizer
                .encode(ws_prefix_str.as_str(), false)
                .map_err(|e| anyhow::anyhow!("tokenizer encode ws_prefix failed: {e}"))?;
            let suf_enc = self
                .tokenizer
                .encode(suffix_str.as_str(), false)
                .map_err(|e| anyhow::anyhow!("tokenizer encode suffix failed: {e}"))?;

            if ws_enc.get_ids().len() >= 16 && !suf_enc.get_ids().is_empty() {
                let ctx_hash = self.compute_hskv_hash(system_prompt, ws_ctx, use_mtp);
                let (committed_len, cache_hit) = self.prepare_persistent_hskv_prefix(
                    cache_path,
                    &ctx_hash,
                    ws_enc.get_ids(),
                    use_mtp,
                )?;
                let mut full_ids =
                    Vec::with_capacity(ws_enc.get_ids().len() + suf_enc.get_ids().len());
                full_ids.extend_from_slice(ws_enc.get_ids());
                full_ids.extend_from_slice(suf_enc.get_ids());

                self.active_sampling = SamplingParams::default();
                self.active_use_full_vocab = self.resolve_use_full_vocab(&full_ids);
                let mut stats = self.generate_tokens_inner(
                    &full_ids,
                    committed_len,
                    max_new_tokens,
                    spec_mode,
                    stop_strings,
                    None,
                    enable_thinking,
                    false,
                    None,
                )?;
                self.pld.record_session_tokens(&stats.token_ids);
                if !assistant_prefix.is_empty() {
                    stats.text = format!("{assistant_prefix}{}", stats.text);
                }
                return Ok((stats, committed_len, cache_hit));
            }
        }

        let full_prompt = format!(
            "<|im_start|>system\n{system_prompt}<|im_end|>\n<|im_start|>user\n{user_prompt}<|im_end|>\n<|im_start|>assistant\n{think_prefix}{assistant_prefix}"
        );
        let enc = self
            .tokenizer
            .encode(full_prompt.as_str(), false)
            .map_err(|e| anyhow::anyhow!("tokenizer encode failed: {e}"))?;

        self.active_sampling = SamplingParams::default();
        self.active_use_full_vocab = self.resolve_use_full_vocab(enc.get_ids());
        let mut stats = self.generate_tokens_inner(
            enc.get_ids(),
            0,
            max_new_tokens,
            spec_mode,
            stop_strings,
            None,
            enable_thinking,
            true,
            None,
        )?;
        self.pld.record_session_tokens(&stats.token_ids);
        if !assistant_prefix.is_empty() {
            stats.text = format!("{assistant_prefix}{}", stats.text);
        }
        Ok((stats, self.last_cached_prefix_tokens, self.last_cached_prefix_tokens > 0))
    }

    /// General-purpose & Agentic Multi-Turn entry point:
    /// - Full Qwen 3.5 multi-turn `messages` + native `<tools>` / `<tool_call>` support
    /// - Base-model `SamplingParams` (`temperature`, `top_p`, `top_k`, `min_p`, `repetition/presence/frequency` penalties, `seed`)
    /// - Automatic Full 248,320 base-model tied vocabulary (`VocabMode::Full` / `VocabMode::Auto`)
    /// - `< 0.35 ms` Monotonic 8-Slot LCP Turn-Tree Checkpointing (zero re-prefill across turns & agent branches!)
    /// - Optional persistent `.hskv` base snapshot AND real-time token streaming callback (`on_tokens`).
    #[allow(clippy::too_many_arguments)]
    pub fn generate_messages_agentic(
        &mut self,
        messages: &[ChatMessage],
        tools: Option<&[serde_json::Value]>,
        assistant_prefix: &str,
        enable_thinking: bool,
        max_new_tokens: usize,
        spec_mode: SpecMode,
        sampling: SamplingParams,
        vocab_override: Option<VocabMode>,
        stop_strings: &[&str],
        context_cache_path: Option<&Path>,
        on_tokens: Option<&mut dyn FnMut(&[u32])>,
    ) -> Result<(GenerationStats, usize, bool)> {
        let prev_vocab_mode = self.vocab_mode;
        if let Some(vm) = vocab_override {
            self.vocab_mode = vm;
        }
        if sampling.seed != 0 {
            self.rng = FastRng::new(sampling.seed);
        }
        self.active_sampling = sampling;

        let formatted = format_qwen35_chatml(messages, tools, enable_thinking, assistant_prefix);
        let enc = self
            .tokenizer
            .encode(formatted.as_str(), false)
            .map_err(|e| anyhow::anyhow!("tokenizer encode agentic chatml failed: {e}"))?;
        let prompt_ids = enc.get_ids();
        self.active_use_full_vocab = self.resolve_use_full_vocab(prompt_ids);

        let eff_spec = if sampling.is_greedy() {
            spec_mode
        } else {
            SpecMode::None
        };
        let use_mtp = matches!(
            eff_spec,
            SpecMode::MtpPld | SpecMode::Mtp2Pld | SpecMode::Mtp3Pld | SpecMode::MtpTree
        ) && self.manifest.shared_gpu.mtp.is_some();

        // Optional persistent `.hskv` snapshot over the system+tools prefix when `context_cache_path` is provided
        if let Some(cache_path) = context_cache_path {
            if let Some(im_end) = self.im_end_tok_id {
                if let Some(pos) = prompt_ids.iter().position(|&t| t == im_end) {
                    let sys_len = (pos + 2).min(prompt_ids.len());
                    if sys_len >= 24 && sys_len + 4 <= prompt_ids.len() {
                        let sys_hash_src = self
                            .tokenizer
                            .decode(&prompt_ids[..sys_len], false)
                            .unwrap_or_default();
                        let ctx_hash = self.compute_hskv_hash(&sys_hash_src, "", use_mtp);
                        let (committed_len, cache_hit) = self.prepare_persistent_hskv_prefix(
                            cache_path,
                            &ctx_hash,
                            &prompt_ids[..sys_len],
                            use_mtp,
                        )?;
                        let mut stats = self.generate_tokens_inner(
                            prompt_ids,
                            committed_len,
                            max_new_tokens,
                            eff_spec,
                            stop_strings,
                            None,
                            enable_thinking,
                            false,
                            on_tokens,
                        )?;
                        self.vocab_mode = prev_vocab_mode;
                        self.pld.record_session_tokens(&stats.token_ids);
                        if !assistant_prefix.is_empty() {
                            stats.text = format!("{assistant_prefix}{}", stats.text);
                        }
                        return Ok((stats, committed_len, cache_hit));
                    }
                }
            }
        }

        let mut stats = self.generate_tokens_inner(
            prompt_ids,
            0,
            max_new_tokens,
            eff_spec,
            stop_strings,
            None,
            enable_thinking,
            true,
            on_tokens,
        )?;
        self.vocab_mode = prev_vocab_mode;
        self.pld.record_session_tokens(&stats.token_ids);
        if !assistant_prefix.is_empty() {
            stats.text = format!("{assistant_prefix}{}", stats.text);
        }
        Ok((
            stats,
            self.last_cached_prefix_tokens,
            self.last_cached_prefix_tokens > 0,
        ))
    }

    /// Runs sequential-streaming Vision Tower encoding for 0..N images, expands `<|image_pad|>`
    /// tokens in `raw_prompt`, builds exact Qwen3.5 3D interleaved M-RoPE `[11, 11, 10]` positions,
    /// injects visual embeddings during prefill, and releases all vision memory (`0 MiB`) before decode!
    #[allow(clippy::too_many_arguments)]
    pub fn generate_multimodal_raw(
        &mut self,
        raw_prompt: &str,
        images: &[PreprocessedImage],
        max_new_tokens: usize,
        spec_mode: SpecMode,
        stop_strings: &[&str],
        sampling: SamplingParams,
        vocab_mode_override: Option<VocabMode>,
        on_tokens: Option<&mut dyn FnMut(&[u32])>,
    ) -> Result<(GenerationStats, f64)> {
        let mut total_vision_ms = 0.0;
        let encoded_images: Vec<EncodedImage> = if !images.is_empty() {
            let vis_manifest = self
                .manifest
                .vision
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("this .hsw model has no vision_tower (re-pack with --include-vision)"))?;
            let vis_pso = self
                .vision_pso
                .as_ref()
                .ok_or_else(|| anyhow::anyhow!("vision pipelines not initialized"))?;
            let mut encs = Vec::with_capacity(images.len());
            for (i, img) in images.iter().enumerate() {
                let e = vis_pso.encode_image(&self.device, &self.queue, &self.mmap, vis_manifest, img)?;
                eprintln!(
                    "[VISION] Image {}/{}: grid={}x{} -> {} tokens encoded sequentially in {:.1} ms (weights evicted)",
                    i + 1,
                    images.len(),
                    img.grid_h,
                    img.grid_w,
                    e.num_merged,
                    e.encode_ms
                );
                total_vision_ms += e.encode_ms;
                encs.push(e);
            }
            encs
        } else {
            Vec::new()
        };

        let raw_ids = self
            .tokenizer
            .encode(raw_prompt, false)
            .map_err(|e| anyhow::anyhow!("tokenizer encode failed: {e}"))?
            .get_ids()
            .to_vec();

        if encoded_images.is_empty() {
            self.active_mrope_3d = false;
            self.active_rope_pos_delta = 0;
            self.active_sampling = sampling;
            self.rng = FastRng::new(sampling.seed);
            let prev_vm = self.vocab_mode;
            if let Some(vm) = vocab_mode_override {
                self.vocab_mode = vm;
            }
            self.active_use_full_vocab = self.resolve_use_full_vocab(&raw_ids);
            let stats = self.generate_tokens_inner(
                &raw_ids,
                0,
                max_new_tokens,
                spec_mode,
                stop_strings,
                None,
                false,
                false,
                on_tokens,
            )?;
            self.vocab_mode = prev_vm;
            return Ok((stats, 0.0));
        }

        let image_tok_id = self
            .manifest
            .vision
            .as_ref()
            .map(|v| v.config.image_token_id)
            .unwrap_or(248056);
        let dim = self.manifest.config.hidden_size;

        // Expand each single `<|image_pad|>` token into `enc.num_merged` placeholders & build exact 3D M-RoPE
        let total_vis_tokens: usize = encoded_images.iter().map(|e| e.num_merged).sum();
        let mut expanded_ids: Vec<u32> = Vec::with_capacity(raw_ids.len() + total_vis_tokens);
        let mut slot_map: Vec<i32> = Vec::with_capacity(raw_ids.len() + total_vis_tokens);
        let mut pos3d: Vec<[u32; 4]> = Vec::with_capacity(raw_ids.len() + total_vis_tokens);
        let mut all_vis_embeds: Vec<f32> = Vec::with_capacity(total_vis_tokens * dim);

        let mut img_cursor = 0usize;
        let mut cur_pos: u32 = 0;
        let mut vis_row_idx: i32 = 0;

        for &tid in &raw_ids {
            if tid == image_tok_id {
                ensure!(
                    img_cursor < encoded_images.len(),
                    "prompt contains more <|image_pad|> tokens than provided images ({})",
                    encoded_images.len()
                );
                let enc = &encoded_images[img_cursor];
                img_cursor += 1;
                all_vis_embeds.extend_from_slice(&enc.embeddings);
                let start_p = cur_pos;
                for r in 0..enc.llm_grid_h {
                    for c in 0..enc.llm_grid_w {
                        expanded_ids.push(image_tok_id);
                        slot_map.push(vis_row_idx);
                        pos3d.push([start_p, start_p + (r as u32), start_p + (c as u32), 0]);
                        vis_row_idx += 1;
                    }
                }
                cur_pos = start_p + (enc.llm_grid_h.max(enc.llm_grid_w) as u32);
            } else {
                expanded_ids.push(tid);
                slot_map.push(-1);
                pos3d.push([cur_pos, cur_pos, cur_pos, 0]);
                cur_pos += 1;
            }
        }
        ensure!(
            img_cursor == encoded_images.len(),
            "provided {} images but prompt only contained {} <|image_pad|> placeholders",
            encoded_images.len(),
            img_cursor
        );

        let mrope_delta = (cur_pos as i32) - (expanded_ids.len() as i32);

        self.active_vis_embeds = all_vis_embeds;
        self.active_vis_slot_map = slot_map;
        self.active_vis_pos3d = pos3d;
        self.active_mrope_3d = true;
        self.active_rope_pos_delta = mrope_delta;

        self.active_sampling = sampling;
        self.rng = FastRng::new(sampling.seed);
        let prev_vm = self.vocab_mode;
        if let Some(vm) = vocab_mode_override {
            self.vocab_mode = vm;
        }
        self.active_use_full_vocab = self.resolve_use_full_vocab(&expanded_ids);

        let res = self.generate_tokens_inner(
            &expanded_ids,
            0,
            max_new_tokens,
            spec_mode,
            stop_strings,
            None,
            false,
            false,
            on_tokens,
        );
        self.vocab_mode = prev_vm;
        self.active_mrope_3d = false;
        self.active_rope_pos_delta = 0;
        self.active_vis_embeds.clear();
        self.active_vis_slot_map.clear();
        self.active_vis_pos3d.clear();
        Ok((res?, total_vision_ms))
    }
}

/// Computes a fast deterministic 128-bit fingerprint of the loaded `.hsw` weights & architecture
/// (sampling header + 32 evenly spaced 4 KiB slices across the mmap) so `.hskv` caches are
/// automatically invalidated when switching between Base and LoRA checkpoints.
fn compute_model_fingerprint(mmap: &Mmap, cfg: &ModelConfig) -> String {
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            h1 ^= b as u64;
            h1 = h1.wrapping_mul(0x100000001b3);
            h2 = h2.wrapping_add(b as u64).wrapping_mul(0x9e3779b97f4a7c15);
        }
    };
    mix(&(mmap.len() as u64).to_le_bytes());
    mix(&(cfg.hidden_size as u64).to_le_bytes());
    mix(&(cfg.num_hidden_layers as u64).to_le_bytes());
    mix(&(cfg.vocab_size as u64).to_le_bytes());
    let head_len = mmap.len().min(65_536);
    mix(&mmap[..head_len]);
    if mmap.len() > head_len {
        let samples = 32usize;
        let span = mmap.len() - head_len;
        for i in 0..samples {
            let off = head_len + (span * i) / samples;
            let end = (off + 4096).min(mmap.len());
            mix(&mmap[off..end]);
        }
    }
    format!("{h1:016x}{h2:016x}")
}
