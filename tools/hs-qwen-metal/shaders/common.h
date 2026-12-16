#pragma once

#include <metal_stdlib>
#include <metal_simdgroup>
#include <metal_simdgroup_matrix>

using namespace metal;

constant float LOG2_E = 1.4426950408889634f;
constant float FA4_TAU_LOG2 = 8.0f; // Lazy online-softmax rescaling threshold (2^8 = 256 << FP32 max)

// ============================================================================
// FlashAttention-4 Software FMA exp2(x):
// Replaces bottlenecked GPU SFU exp2 calls with 4 pure vector FMA instructions
// + 1 IEEE-754 integer exponent shift on centered f in [-0.5, 0.5].
// Max relative error < 2.5e-6 across [-126, 126] (400x tighter than FP16 eps).
// ============================================================================
inline float fast_exp2_fma(float x) {
    float xc = clamp(x, -126.0f, 126.0f);
    float n = rint(xc);
    float f = xc - n; // f in [-0.5, +0.5]
    float p = 0.00967604f;
    p = fma(p, f, 0.05582820f);
    p = fma(p, f, 0.24022651f);
    p = fma(p, f, 0.69314718f);
    p = fma(p, f, 1.00000000f);
    int exp_bits = (int(n) + 127) << 23;
    return p * as_type<float>(exp_bits);
}

inline float fast_sigmoid_fma(float x) {
    float neg_log2 = -x * LOG2_E;
    return 1.0f / (1.0f + fast_exp2_fma(neg_log2));
}

inline float precise_silu(float x) {
    return x / (1.0f + precise::exp(-x));
}

inline float precise_softplus(float x) {
    if (x > 20.0f) return x;
    if (x < -20.0f) return precise::exp(x);
    return precise::log(1.0f + precise::exp(x));
}

// ============================================================================
// Shared Parameter Structs (16-byte / 4-byte aligned, matching Rust #[repr(C)])
// ============================================================================

struct RmsNormParams {
    uint dim;
    uint num_tokens;
    float eps;
    uint add_residual; // 0: out = rmsnorm(x), 1: x += res; out = rmsnorm(x)
};

struct MtpConcatParams {
    uint dim;        // 2560
    uint num_tokens; // M_mtp (usually 1)
    float eps;
    uint pad0;
};

struct Q4GemmParams {
    uint rows;       // N
    uint cols;       // K (always multiple of 256 in Qwen3.5-4B)
    uint num_tokens; // M
    uint add_to_out; // 0: overwrite out, 1: out += matmul(x, W) (fused residual!)
};

struct LmHeadParams {
    uint active_vocab_size;
    uint cols;              // hidden_size
    uint num_tokens;        // M (1..16)
    uint num_tgs;           // ceil(active_vocab_size / rows_per_tg)
    uint identity_vocab;    // 1 when running directly over full tied cpu_embed
    uint has_penalties;     // 1 when repetition/presence/frequency penalty is active
    float rep_penalty;      // default 1.0
    float presence_penalty; // default 0.0
    float freq_penalty;     // default 0.0
    uint extract_topk64;    // 1 when sampling (temperature > 0) -> Stage-2 emits sorted Top-64
    uint pad0;
    uint pad1;
};

// ============================================================================
// Tiered SSD-Paged KV (`KvPage64`) & Sub-Centroid Sparse Index Params
// ============================================================================

struct PagedQkvgPrepParams {
    uint num_tokens;        // M
    uint start_pos;         // logical token offset of m=0
    float eps;              // rms_norm_eps
    uint branch_split;      // M if linear; < M if [branch_split..M) is Branch B
    uint branch_parent;     // parent slot (0..branch_split-1) that Branch B forks off
    uint base_frozen_pages; // pages [0..base_frozen_pages) live in read-only .hskv base
    uint layer_slot;        // 0..num_gqa_layers-1 for main GQA, num_gqa_layers for Native MTP
    uint num_slots;         // num_gqa_layers (+1 if MTP)
    uint num_q_heads;       // attention Q heads
    uint num_kv_heads;      // attention KV heads
    uint head_dim;          // attention head dim (multiple of 32, <= 256)
    uint rotary_half;       // rotary_dim / 2
    uint qkvg_stride;       // (2 * num_q_heads + 2 * num_kv_heads) * head_dim
    uint kv_page_bytes;     // 16KB-aligned bytes per KvPage64
    uint kv_vq_off;         // byte offset of v_q inside KvPage64
    uint kv_ks_off;         // byte offset of k_s inside KvPage64
    uint kv_vs_off;         // byte offset of v_s inside KvPage64
    uint use_mrope_3d;      // 0 = standard 1D RoPE (+ rope_pos_delta), 1 = 3D interleaved M-RoPE from buffer(9)
    int rope_pos_delta;     // applied during decode after multimodal prefill (0 for text-only!)
    uint mrope_h_limit;     // mrope_section[1] * 3 (33 for [11, 11, 10])
    uint mrope_w_limit;     // mrope_section[2] * 3 (30 for [11, 11, 10])
};

struct PagedBranchKvCopyParams {
    uint dst_start_pos;     // start_pos + branch_parent + 1
    uint count;             // k_b (1..4)
    uint base_frozen_pages; // frozen prefix pages
    uint num_slots;         // total slots
    uint num_gqa_layers;    // main GQA layers (copies 0..num_gqa_layers in 1 dispatch)
    uint num_kv_heads;      // attention KV heads
    uint head_dim;          // attention head dim
    uint kv_page_bytes;     // 16KB-aligned bytes per KvPage64
    uint kv_vq_off;         // byte offset of v_q inside KvPage64
    uint kv_ks_off;         // byte offset of k_s inside KvPage64
    uint kv_vs_off;         // byte offset of v_s inside KvPage64
    uint pad0;
};

struct KvBoundBuildParams {
    uint first_page;        // start_pos >> 6
    uint num_pages_touched; // ((end_pos_incl) >> 6) - first_page + 1
    uint valid_tokens_end;  // start_pos + branch_split
    uint base_frozen_pages; // frozen prefix pages
    uint layer_slot;        // 0..num_slots-1
    uint num_slots;         // total slots
    uint num_kv_heads;      // attention KV heads
    uint head_dim;          // attention head dim
    uint kv_page_bytes;     // 16KB-aligned bytes per KvPage64
    uint kv_ks_off;         // byte offset of k_s inside KvPage64
};

struct KvPageScoreParams {
    uint num_tokens;        // M
    uint branch_split;      // Branch A token count
    uint cold_start_page;   // SINK_PAGES
    uint hot_start_page;    // total_pages - HOT_WINDOW_PAGES
    uint total_pages;       // ceil((start_pos + branch_split) / 64)
    uint top_k;             // SPARSE_COLD_TOPK
    uint layer_slot;        // 0..num_slots-1
    uint num_slots;         // total slots
    uint num_q_heads;       // attention Q heads
    uint num_kv_heads;      // attention KV heads
    uint head_dim;          // attention head dim
    uint rotary_lanes;      // rotary_dim / (head_dim / 32)
};

struct Fa4PagedParams {
    uint num_tokens;        // M
    uint start_pos;         // logical token offset of m=0
    uint num_active_pages;  // length of active_pages[]
    uint num_splits;        // 2..16 Split-KV partitions across active_pages
    float scale_log2;       // (1.0 / sqrt(head_dim)) * LOG2_E
    uint branch_split;      // M if linear; < M for 2-branch tree
    uint branch_parent;     // parent slot for Branch B
    uint base_frozen_pages; // frozen prefix pages in base_kv_buf
    uint layer_slot;        // 0..num_slots-1
    uint num_slots;         // total slots
    uint num_q_heads;       // attention Q heads
    uint num_kv_heads;      // attention KV heads
    uint head_dim;          // attention head dim
    uint kv_page_bytes;     // 16KB-aligned bytes per KvPage64
    uint kv_vq_off;         // byte offset of v_q inside KvPage64
    uint kv_ks_off;         // byte offset of k_s inside KvPage64
    uint kv_vs_off;         // byte offset of v_s inside KvPage64
    uint pad0;
};

struct DeltaPrepParams {
    uint num_tokens;         // M
    uint prev_accepted_mask; // bitmask of accepted token indices (0..15) from previous sweep
    uint commit_direct;      // 1 during prefill or non-speculative M=1 decode
    float rms_eps;           // rms_norm_eps / dk
    uint branch_split;       // M if linear; < M if Branch B forks after branch_parent
    uint branch_parent;      // parent slot (0..branch_split-1) that Branch B forks off!
    uint hk;                 // linear_num_key_heads
    uint hv;                 // linear_num_value_heads
    uint dk;                 // linear_key_head_dim
    uint dv;                 // linear_value_head_dim
    uint conv_dim;           // 2 * hk * dk + hv * dv
    uint delta_in_stride;    // conv_dim + hv * dv + 2 * hv
    float q_scale;           // 1.0 / dk
    float k_scale;           // 1.0 / sqrt(dk)
};

struct DeltaStepParams {
    uint num_tokens;         // M
    uint prev_accepted_mask; // bitmask of accepted token indices (0..15) from previous sweep
    uint commit_direct;      // 1 during prefill or non-speculative M=1 decode
    float norm_eps;          // rms_norm_eps for RMSNormGated
    uint branch_split;       // M if linear; < M if Branch B forks after branch_parent
    uint branch_parent;      // parent slot (0..branch_split-1) that Branch B forks off!
    uint hk;                 // linear_num_key_heads
    uint hv;                 // linear_num_value_heads
    uint dk;                 // linear_key_head_dim
    uint dv;                 // linear_value_head_dim
    uint conv_dim;           // 2 * hk * dk + hv * dv
    uint delta_in_stride;    // conv_dim + hv * dv + 2 * hv
};

// ============================================================================
// Runtime FP16 LoRA Sidecar (`y += scale * B @ (A @ x)`) & Interleaved SwiGLU
// ============================================================================

struct LoraParams {
    uint rows;       // N (output rows of this LoRA module)
    uint cols;       // K (input cols, multiple of 4)
    uint rank;       // R (1..=256)
    uint num_tokens; // M (1..=512)
    uint out_stride; // full row stride of y_out (e.g. 12352, 10240, 18432, 2560)
    uint row_offset; // starting output offset inside each y_out row
    uint row_step;   // 1 for contiguous projections, 2 for interleaved gate/up
    float scale;     // lora_alpha / rank
};

struct SwiGluInterleavedParams {
    uint out_dim;    // intermediate_size (e.g. 9216)
    uint num_tokens; // M
    uint pad0;
    uint pad1;
};

struct LoraGateUpSwiGluParams {
    uint out_dim;    // intermediate_size (e.g. 9216)
    uint num_tokens; // M
    uint gate_rank;  // 0 if no gate LoRA
    uint up_rank;    // 0 if no up LoRA
    float gate_scale;
    float up_scale;
    uint pad0;
    uint pad1;
};

// ============================================================================
// Sequential-Streaming FP16 Vision Tower Params
// ============================================================================

struct VisionLnParams {
    uint dim;
    uint num_tokens;
    float eps;
    uint pad0;
};

struct VisionPosParams {
    uint dim;
    uint num_tokens;
    uint pad0;
    uint pad1;
};

struct VisionGemmParams {
    uint m;
    uint n;
    uint k;
    uint act_mode;     // 0=none, 1=gelu_pytorch_tanh, 2=gelu_exact
    uint add_residual; // 0=overwrite, 1=add
    uint pad0;
    uint pad1;
    uint pad2;
};

struct VisionRopeParams {
    uint num_tokens;
    uint num_heads;
    uint head_dim;
    uint pad0;
};

struct VisionAttnParams {
    uint num_tokens;
    uint num_heads;
    uint head_dim;
    float scale;
};
