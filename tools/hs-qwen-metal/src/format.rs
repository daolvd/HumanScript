use serde::{Deserialize, Serialize};

pub const HSW_MAGIC: &[u8; 8] = b"HSQWEN35";
pub const HSW_VERSION: u32 = 1;
pub const APPLE_PAGE_SIZE: usize = 16_384;
pub const QUANT_GROUP_SIZE: usize = 64;

#[inline]
pub const fn align_up(val: usize, align: usize) -> usize {
    (val + align - 1) & !(align - 1)
}

/// Byte slice inside a specific page-aligned segment of the `.hsw` file.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
pub struct TensorSlice {
    /// Relative byte offset from the start of its owning segment.
    pub offset: usize,
    /// Length in bytes.
    pub len: usize,
    /// Output dimension (rows `N`).
    pub rows: usize,
    /// Input dimension (columns `K`).
    pub cols: usize,
}

/// 4-bit affine group-64 matrix (`w = nibble * scale + bias`):
/// - `weights`: `u32 [rows, cols / 8]` (8 4-bit values per `u32`, little-endian nibbles `0..7`)
/// - `scales_biases`: interleaved `f16x2 [rows, cols / 64]` (`half2(scale, bias)`).
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
pub struct Q4G64Desc {
    pub weights: TensorSlice,
    pub scales_biases: TensorSlice,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeltaNetLayerDesc {
    pub layer_idx: usize,
    /// `f32 [2560]` (already includes `+ 1.0` Qwen3.5 RMSNorm offset)
    pub input_norm: TensorSlice,
    /// `f32 [2560]`
    pub post_attn_norm: TensorSlice,
    /// Fused `[in_proj_qkv (8192); in_proj_z (4096); in_proj_a (32); in_proj_b (32)]` -> `[12352, 2560]`
    pub w_delta_in: Q4G64Desc,
    /// `f16 [8192, 4]` causal depthwise conv1d taps `[t-3, t-2, t-1, t]`
    pub conv1d_w: TensorSlice,
    /// `f32 [32]`
    pub a_log: TensorSlice,
    /// `f32 [32]`
    pub dt_bias: TensorSlice,
    /// `f32 [128]` (RMSNormGated weight, note: initialized to ones in Qwen3NextRMSNormGated)
    pub delta_norm_w: TensorSlice,
    /// `[2560, 4096]`
    pub w_delta_out: Q4G64Desc,
    /// Row-interleaved `[gate_0, up_0, gate_1, up_1, ...]` -> `[18432, 2560]`
    pub w_gate_up: Q4G64Desc,
    /// `[2560, 9216]`
    pub w_down: Q4G64Desc,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct FullGqaLayerDesc {
    pub layer_idx: usize,
    /// `f32 [2560]`
    pub input_norm: TensorSlice,
    /// `f32 [2560]`
    pub post_attn_norm: TensorSlice,
    /// Fused `[q_proj_with_gate (8192); k_proj (1024); v_proj (1024)]` -> `[10240, 2560]`
    pub w_qkvg: Q4G64Desc,
    /// `f32 [256]`
    pub q_norm_w: TensorSlice,
    /// `f32 [256]`
    pub k_norm_w: TensorSlice,
    /// `[2560, 4096]`
    pub w_o: Q4G64Desc,
    /// Row-interleaved `[gate_0, up_0, ...]` -> `[18432, 2560]`
    pub w_gate_up: Q4G64Desc,
    /// `[2560, 9216]`
    pub w_down: Q4G64Desc,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "kind")]
pub enum LayerDesc {
    DeltaNet(DeltaNetLayerDesc),
    FullGqa(FullGqaLayerDesc),
}

/// Page-aligned file segment (`file_offset` and `byte_len` are multiples of `16,384`).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SuperBlockSegment {
    pub block_idx: usize,
    pub file_offset: usize,
    pub byte_len: usize,
    pub layers: Vec<LayerDesc>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MtpBlockDesc {
    pub pre_fc_norm_emb: TensorSlice,
    pub pre_fc_norm_hid: TensorSlice,
    /// `[2560, 5120]` quantized to Q4G64!
    pub w_fc: Q4G64Desc,
    pub decoder: FullGqaLayerDesc,
    pub final_norm: TensorSlice,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SharedGpuSegment {
    pub file_offset: usize,
    pub byte_len: usize,
    /// `f32 [2560]`
    pub final_norm: TensorSlice,
    /// `u32 [active_vocab_size]` mapping active index -> full Qwen3.5 token ID
    pub active_token_ids: TensorSlice,
    /// `[active_vocab_size, 2560]` Q4G64 subset of tied embeddings
    pub active_lm_head: Q4G64Desc,
    pub mtp: Option<MtpBlockDesc>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CpuEmbedSegment {
    pub file_offset: usize,
    pub byte_len: usize,
    /// Full `[vocab_size, hidden_size]` Q4G64 input embeddings kept on CPU `mmap` (0 bytes wired GPU RAM!)
    pub embed_full: Q4G64Desc,
    /// Optional untied `[vocab_size, hidden_size]` Q4G64 output LM head (e.g. Qwen3.5-9B).
    /// When `None` (default, backward-compatible with v1 4B `.hsw`), weights are tied to `embed_full`.
    #[serde(default)]
    pub lm_head_full: Option<Q4G64Desc>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ModelConfig {
    pub hidden_size: usize,
    pub intermediate_size: usize,
    pub num_hidden_layers: usize,
    pub vocab_size: usize,
    pub active_vocab_size: usize,
    pub num_attention_heads: usize,
    pub num_key_value_heads: usize,
    pub head_dim: usize,
    pub rotary_dim: usize,
    pub rope_theta: f32,
    pub rms_norm_eps: f32,
    pub linear_num_key_heads: usize,
    pub linear_num_value_heads: usize,
    pub linear_key_head_dim: usize,
    pub linear_value_head_dim: usize,
    pub linear_conv_kernel_dim: usize,
    pub eos_token_id: u32,
    pub layers_per_superblock: usize,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VisionConfig {
    pub hidden_size: usize,
    pub intermediate_size: usize,
    pub depth: usize,
    pub num_heads: usize,
    pub patch_size: usize,
    pub temporal_patch_size: usize,
    pub spatial_merge_size: usize,
    pub in_channels: usize,
    pub num_position_embeddings: usize,
    pub out_hidden_size: usize,
    pub image_token_id: u32,
    pub vision_start_token_id: u32,
    pub vision_end_token_id: u32,
    pub mrope_section: [usize; 3],
}

/// Page-aligned FP16/FP32 segment for ONE ViT block (`~29 MiB`), streamed sequentially
/// and released via `MADV_DONTNEED` immediately after execution.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VisionBlockSegment {
    pub block_idx: usize,
    pub file_offset: usize,
    pub byte_len: usize,
    /// `f32 [hidden_size]`
    pub norm1_w: TensorSlice,
    pub norm1_b: TensorSlice,
    /// `f16 [3 * hidden_size, hidden_size]`
    pub qkv_w: TensorSlice,
    /// `f32 [3 * hidden_size]`
    pub qkv_b: TensorSlice,
    /// `f16 [hidden_size, hidden_size]`
    pub proj_w: TensorSlice,
    /// `f32 [hidden_size]`
    pub proj_b: TensorSlice,
    /// `f32 [hidden_size]`
    pub norm2_w: TensorSlice,
    pub norm2_b: TensorSlice,
    /// `f16 [intermediate_size, hidden_size]`
    pub fc1_w: TensorSlice,
    /// `f32 [intermediate_size]`
    pub fc1_b: TensorSlice,
    /// `f16 [hidden_size, intermediate_size]`
    pub fc2_w: TensorSlice,
    /// `f32 [hidden_size]`
    pub fc2_b: TensorSlice,
}

/// Page-aligned segment for `patch_embed`, `pos_embed`, and `merger` (`~84 MiB`), also released after prefill.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VisionSharedSegment {
    pub file_offset: usize,
    pub byte_len: usize,
    /// Canonical `[hidden_size, in_channels * temporal_patch_size * patch_size * patch_size]` in `f16`
    pub patch_embed_w: TensorSlice,
    /// `f32 [hidden_size]`
    pub patch_embed_b: TensorSlice,
    /// `f16 [num_position_embeddings, hidden_size]`
    pub pos_embed: TensorSlice,
    /// `f32 [hidden_size]`
    pub merger_norm_w: TensorSlice,
    pub merger_norm_b: TensorSlice,
    /// `f16 [hidden_size * merge^2, hidden_size * merge^2]`
    pub merger_fc1_w: TensorSlice,
    /// `f32 [hidden_size * merge^2]`
    pub merger_fc1_b: TensorSlice,
    /// `f16 [out_hidden_size, hidden_size * merge^2]`
    pub merger_fc2_w: TensorSlice,
    /// `f32 [out_hidden_size]`
    pub merger_fc2_b: TensorSlice,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct VisionManifest {
    pub config: VisionConfig,
    pub shared: VisionSharedSegment,
    pub blocks: Vec<VisionBlockSegment>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HswManifest {
    pub version: u32,
    pub config: ModelConfig,
    pub cpu_embed: CpuEmbedSegment,
    pub shared_gpu: SharedGpuSegment,
    pub superblocks: Vec<SuperBlockSegment>,
    /// Optional sequential-streaming Vision Tower (Qwen3.5 VLM / Sandflow Dust).
    #[serde(default)]
    pub vision: Option<VisionManifest>,
}
