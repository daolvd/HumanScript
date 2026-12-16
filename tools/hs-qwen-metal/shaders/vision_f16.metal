#include "common.h"

// ============================================================================
// Sequential-Streaming FP16 Vision Tower Kernels (Qwen3.5 VLM / Sandflow Dust)
// ============================================================================

inline float fast_erf_approx(float x) {
    // Abramowitz & Stegun 7.1.26 (max error < 1.5e-7)
    float sgn = (x < 0.0f) ? -1.0f : 1.0f;
    float ax = fabs(x);
    float t = 1.0f / (1.0f + 0.3275911f * ax);
    float y = 1.0f - (((((1.061405429f * t - 1.453152027f) * t) + 1.421413741f) * t - 0.284496736f) * t + 0.254829592f) * t * precise::exp(-ax * ax);
    return sgn * y;
}

inline float apply_vis_act(float x, uint act_mode) {
    if (act_mode == 1u) {
        // gelu_pytorch_tanh
        float inner = 0.7978845608028654f * (x + 0.044715f * x * x * x);
        return 0.5f * x * (1.0f + precise::tanh(inner));
    } else if (act_mode == 2u) {
        // exact GELU (nn.GELU)
        return 0.5f * x * (1.0f + fast_erf_approx(x * 0.7071067811865475f));
    }
    return x;
}

// ----------------------------------------------------------------------------
// 1. Standard LayerNorm: y = ((x - mean) * rsqrt(var + eps)) * w + b
// Grid: (num_tokens, 1, 1), ThreadsPerTG: (256, 1, 1)
// ----------------------------------------------------------------------------
kernel void vision_layernorm(
    device const float* x       [[buffer(0)]],
    device const float* w       [[buffer(1)]],
    device const float* b       [[buffer(2)]],
    device float* y             [[buffer(3)]],
    constant VisionLnParams& p  [[buffer(4)]],
    uint tid                    [[thread_index_in_threadgroup]],
    uint sg_id                  [[simdgroup_index_in_threadgroup]],
    uint lane                   [[thread_index_in_simdgroup]],
    uint tg_x                   [[threadgroup_position_in_grid]]
) {
    if (tg_x >= p.num_tokens) return;
    const uint D = p.dim;
    device const float* x_row = x + ulong(tg_x) * ulong(D);
    device float* y_row = y + ulong(tg_x) * ulong(D);

    float local_sum = 0.0f;
    for (uint d = tid; d < D; d += 256u) {
        local_sum += x_row[d];
    }
    float sg_sum = simd_sum(local_sum);
    threadgroup float shared_vals[8];
    if (lane == 0u) shared_vals[sg_id] = sg_sum;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    float total_sum = 0.0f;
    if (sg_id == 0u) {
        float v = (lane < 8u) ? shared_vals[lane] : 0.0f;
        total_sum = simd_sum(v);
        if (lane == 0u) shared_vals[0] = total_sum / float(D);
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    float mean = shared_vals[0];

    float local_var = 0.0f;
    for (uint d = tid; d < D; d += 256u) {
        float diff = x_row[d] - mean;
        local_var = fma(diff, diff, local_var);
    }
    float sg_var = simd_sum(local_var);
    if (lane == 0u) shared_vals[sg_id] = sg_var;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    if (sg_id == 0u) {
        float v = (lane < 8u) ? shared_vals[lane] : 0.0f;
        float total_var = simd_sum(v);
        if (lane == 0u) shared_vals[0] = rsqrt(total_var / float(D) + p.eps);
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);
    float inv_std = shared_vals[0];

    for (uint d = tid; d < D; d += 256u) {
        y_row[d] = (x_row[d] - mean) * inv_std * w[d] + b[d];
    }
}

// ----------------------------------------------------------------------------
// 2. Add Bilinear-Interpolated Position Embedding (`pos_embed` in FP16)
// Grid: (ceil(dim / 256), num_tokens, 1), ThreadsPerTG: (256, 1, 1)
// ----------------------------------------------------------------------------
kernel void vision_add_pos_embed(
    device float* x                 [[buffer(0)]], // [N, D] in-place
    device const half* pos_embed    [[buffer(1)]], // [num_pos, D]
    device const uint4* interp_idx  [[buffer(2)]], // [N] -> 4 table indices
    device const float4* interp_w   [[buffer(3)]], // [N] -> 4 bilinear weights
    constant VisionPosParams& p     [[buffer(4)]],
    uint2 gid                       [[thread_position_in_grid]]
) {
    const uint d = gid.x;
    const uint t = gid.y;
    if (t >= p.num_tokens || d >= p.dim) return;
    uint4 idx = interp_idx[t];
    float4 wt = interp_w[t];
    ulong D = ulong(p.dim);
    float pe = wt.x * float(pos_embed[ulong(idx.x) * D + d])
             + wt.y * float(pos_embed[ulong(idx.y) * D + d])
             + wt.z * float(pos_embed[ulong(idx.z) * D + d])
             + wt.w * float(pos_embed[ulong(idx.w) * D + d]);
    x[ulong(t) * D + d] += pe;
}

// ----------------------------------------------------------------------------
// 3. Tiled FP16 Tensor-Core GEMM with Bias + Activation + Optional Residual:
//    Y[m, n] = (add_residual ? Y[m, n] : 0) + act(sum_k X[m, k] * W_f16[n, k] + bias[n])
//    Tile: BM=32, BN=32, BK=32, 4 simdgroups (128 threads), 2x2 simdgroup_matrix<float,8,8>
// Grid: (ceil(N / 32), ceil(M / 32), 1), ThreadsPerTG: (128, 1, 1)
// ----------------------------------------------------------------------------
kernel void vision_f16_gemm_bias_act(
    device const float* x           [[buffer(0)]], // [M, K]
    device const half* w            [[buffer(1)]], // [N, K]
    device const float* bias        [[buffer(2)]], // [N]
    device float* y                 [[buffer(3)]], // [M, N]
    constant VisionGemmParams& p    [[buffer(4)]],
    uint tid                        [[thread_index_in_threadgroup]],
    uint sg_id                      [[simdgroup_index_in_threadgroup]],
    uint2 tg_pos                    [[threadgroup_position_in_grid]]
) {
    const uint n0 = tg_pos.x * 32u;
    const uint m0 = tg_pos.y * 32u;
    if (m0 >= p.m || n0 >= p.n) return;

    // Shared memory tiles: A [32, 32] half, B_t [32, 32] half (K-major for simdgroup_multiply_accumulate)
    threadgroup half sh_a[32 * 32];
    threadgroup half sh_b[32 * 32]; // stored as [k, n] so A * B computes X * W^T

    simdgroup_matrix<float, 8, 8> acc[2][2];
    for (uint i = 0; i < 2; ++i)
        for (uint j = 0; j < 2; ++j)
            acc[i][j] = make_filled_simdgroup_matrix<float, 8, 8>(0.0f);

    const uint sg_m = (sg_id >> 1) * 16u; // 0 or 16
    const uint sg_n = (sg_id & 1u) * 16u; // 0 or 16

    for (uint k0 = 0u; k0 < p.k; k0 += 32u) {
        // Cooperative load of A[32, 32] and B[32, 32] (1024 elements / 128 threads = 8 elements/thread)
        for (uint e = tid; e < 1024u; e += 128u) {
            uint r = e >> 5;   // 0..31
            uint c = e & 31u;  // 0..31
            uint gm = m0 + r;
            uint gk = k0 + c;
            sh_a[r * 32u + c] = (gm < p.m && gk < p.k) ? half(x[ulong(gm) * ulong(p.k) + gk]) : half(0.0h);

            uint gn = n0 + r;
            sh_b[c * 32u + r] = (gn < p.n && gk < p.k) ? w[ulong(gn) * ulong(p.k) + gk] : half(0.0h);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        for (uint ks = 0u; ks < 32u; ks += 8u) {
            simdgroup_matrix<half, 8, 8> ma0, ma1, mb0, mb1;
            simdgroup_load(ma0, &sh_a[(sg_m + 0u) * 32u + ks], 32u);
            simdgroup_load(ma1, &sh_a[(sg_m + 8u) * 32u + ks], 32u);
            simdgroup_load(mb0, &sh_b[ks * 32u + (sg_n + 0u)], 32u);
            simdgroup_load(mb1, &sh_b[ks * 32u + (sg_n + 8u)], 32u);
            simdgroup_multiply_accumulate(acc[0][0], ma0, mb0, acc[0][0]);
            simdgroup_multiply_accumulate(acc[0][1], ma0, mb1, acc[0][1]);
            simdgroup_multiply_accumulate(acc[1][0], ma1, mb0, acc[1][0]);
            simdgroup_multiply_accumulate(acc[1][1], ma1, mb1, acc[1][1]);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }

    // Store accumulators to threadgroup float staging to apply bias/act/residual safely for arbitrary M, N
    threadgroup float sh_c[32 * 32];
    simdgroup_store(acc[0][0], &sh_c[(sg_m + 0u) * 32u + (sg_n + 0u)], 32u);
    simdgroup_store(acc[0][1], &sh_c[(sg_m + 0u) * 32u + (sg_n + 8u)], 32u);
    simdgroup_store(acc[1][0], &sh_c[(sg_m + 8u) * 32u + (sg_n + 0u)], 32u);
    simdgroup_store(acc[1][1], &sh_c[(sg_m + 8u) * 32u + (sg_n + 8u)], 32u);
    threadgroup_barrier(mem_flags::mem_threadgroup);

    for (uint e = tid; e < 1024u; e += 128u) {
        uint r = e >> 5;
        uint c = e & 31u;
        uint gm = m0 + r;
        uint gn = n0 + c;
        if (gm < p.m && gn < p.n) {
            float v = apply_vis_act(sh_c[e] + bias[gn], p.act_mode);
            ulong out_idx = ulong(gm) * ulong(p.n) + gn;
            if (p.add_residual != 0u) {
                y[out_idx] += v;
            } else {
                y[out_idx] = v;
            }
        }
    }
}

// ----------------------------------------------------------------------------
// 4. Split QKV [N, 3*D] -> Head-Major Q, K, V [H, N, head_dim] + 2D Axial Vision RoPE
// Grid: (num_heads, num_tokens, 1), ThreadsPerTG: (64, 1, 1) (supports head_dim <= 128)
// ----------------------------------------------------------------------------
kernel void vision_qkv_rope(
    device const float* qkv_in      [[buffer(0)]], // [N, 3 * D]
    device const float* cos_sin     [[buffer(1)]], // [N, head_dim] -> [cos(0..half), sin(0..half)]
    device float* q_out             [[buffer(2)]], // [H, N, head_dim]
    device float* k_out             [[buffer(3)]], // [H, N, head_dim]
    device float* v_out             [[buffer(4)]], // [H, N, head_dim]
    constant VisionRopeParams& p    [[buffer(5)]],
    uint tid                        [[thread_index_in_threadgroup]],
    uint2 tg_pos                    [[threadgroup_position_in_grid]]
) {
    const uint h = tg_pos.x;
    const uint t = tg_pos.y;
    if (h >= p.num_heads || t >= p.num_tokens) return;

    const uint Dh = p.head_dim;
    const uint half_d = Dh >> 1;
    const uint D = p.num_heads * Dh;
    device const float* tok_qkv = qkv_in + ulong(t) * ulong(3u * D);
    device const float* q_src = tok_qkv + ulong(h * Dh);
    device const float* k_src = tok_qkv + ulong(D + h * Dh);
    device const float* v_src = tok_qkv + ulong(2u * D + h * Dh);
    device const float* cs_tok = cos_sin + ulong(t) * ulong(Dh);

    ulong dst_base = (ulong(h) * ulong(p.num_tokens) + ulong(t)) * ulong(Dh);
    if (tid < half_d) {
        float c = cs_tok[tid];
        float s = cs_tok[half_d + tid];

        float q0 = q_src[tid];
        float q1 = q_src[tid + half_d];
        q_out[dst_base + tid]          = q0 * c - q1 * s;
        q_out[dst_base + tid + half_d] = q1 * c + q0 * s;

        float k0 = k_src[tid];
        float k1 = k_src[tid + half_d];
        k_out[dst_base + tid]          = k0 * c - k1 * s;
        k_out[dst_base + tid + half_d] = k1 * c + k0 * s;

        v_out[dst_base + tid]          = v_src[tid];
        v_out[dst_base + tid + half_d] = v_src[tid + half_d];
    }
}

// ----------------------------------------------------------------------------
// 5. Bidirectional Multi-Head Attention (1 simdgroup per (head, query_token))
//    Supports head_dim <= 96 (Qwen3.5 ViT head_dim = 72 -> 3 regs/lane)
// Grid: (num_heads, num_tokens, 1), ThreadsPerTG: (32, 1, 1)
// ----------------------------------------------------------------------------
kernel void vision_attn_bidir(
    device const float* q_in        [[buffer(0)]], // [H, N, head_dim]
    device const float* k_in        [[buffer(1)]], // [H, N, head_dim]
    device const float* v_in        [[buffer(2)]], // [H, N, head_dim]
    device float* attn_out          [[buffer(3)]], // [N, H * head_dim]
    constant VisionAttnParams& p    [[buffer(4)]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint2 tg_pos                    [[threadgroup_position_in_grid]]
) {
    const uint h = tg_pos.x;
    const uint qt = tg_pos.y;
    if (h >= p.num_heads || qt >= p.num_tokens) return;

    const uint Dh = p.head_dim;
    const uint N = p.num_tokens;
    const uint D = p.num_heads * Dh;
    ulong head_base = ulong(h) * ulong(N) * ulong(Dh);

    float qv[3] = {0.0f, 0.0f, 0.0f};
    float ov[3] = {0.0f, 0.0f, 0.0f};
    device const float* q_ptr = q_in + head_base + ulong(qt) * ulong(Dh);
    for (uint g = 0u; g < 3u; ++g) {
        uint d = g * 32u + lane;
        if (d < Dh) qv[g] = q_ptr[d];
    }

    float m_max = -1e30f;
    float l_sum = 0.0f;

    for (uint kt = 0u; kt < N; ++kt) {
        device const float* k_ptr = k_in + head_base + ulong(kt) * ulong(Dh);
        float dot = 0.0f;
        for (uint g = 0u; g < 3u; ++g) {
            uint d = g * 32u + lane;
            if (d < Dh) dot = fma(qv[g], k_ptr[d], dot);
        }
        float score = simd_sum(dot) * p.scale;
        float m_new = fmax(m_max, score);
        float alpha = precise::exp(m_max - m_new);
        float beta = precise::exp(score - m_new);
        l_sum = l_sum * alpha + beta;
        m_max = m_new;

        device const float* v_ptr = v_in + head_base + ulong(kt) * ulong(Dh);
        for (uint g = 0u; g < 3u; ++g) {
            uint d = g * 32u + lane;
            if (d < Dh) {
                ov[g] = ov[g] * alpha + beta * v_ptr[d];
            }
        }
    }

    float inv_l = 1.0f / fmax(l_sum, 1e-12f);
    device float* dst = attn_out + ulong(qt) * ulong(D) + ulong(h * Dh);
    for (uint g = 0u; g < 3u; ++g) {
        uint d = g * 32u + lane;
        if (d < Dh) dst[d] = ov[g] * inv_l;
    }
}
