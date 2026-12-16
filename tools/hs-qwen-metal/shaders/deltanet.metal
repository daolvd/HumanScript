#include "common.h"

// ============================================================================
// Flash-GatedDeltaNet (Parameterized via DeltaPrepParams / DeltaStepParams)
//
// Optimizations:
// 1. BF16 (`bfloat`) global recurrent state with full FP32 register recurrence
//    and FP32 `RMSNormGated`.
// 2. Threadgroup SRAM caching (`q_sh`, `k_sh`) inside `deltanet_step_verify`,
//    eliminating redundant global reads across `M = 1..512` tokens.
// 3. Zero-Copy Rank-1 Delta-Log Speculative Rollback supporting up to `M = 16` parallel draft tokens.
// ============================================================================

kernel void deltanet_conv1d_silu(
    device const float* delta_in   [[buffer(0)]], // [M, delta_in_stride]
    device const half* conv_w      [[buffer(1)]], // [conv_dim, 4]
    device float* conv_committed   [[buffer(2)]], // [3, conv_dim]
    device const float* qkv_prev   [[buffer(3)]], // [16, conv_dim]
    device float* qkv_next         [[buffer(4)]], // [16, conv_dim]
    device float* conv_out         [[buffer(5)]], // [M, conv_dim]
    constant DeltaPrepParams& p    [[buffer(6)]],
    uint gid                       [[thread_position_in_grid]]
) {
    const uint ch = gid;
    const uint conv_dim = p.conv_dim;
    if (ch >= conv_dim) return;

    float h0 = conv_committed[0u * conv_dim + ch];
    float h1 = conv_committed[1u * conv_dim + ch];
    float h2 = conv_committed[2u * conv_dim + ch];

    if (p.prev_accepted_mask != 0u) {
        for (uint s = 0; s < 16u; ++s) {
            if (((p.prev_accepted_mask >> s) & 1u) != 0u) {
                float x_acc = qkv_prev[s * conv_dim + ch];
                h0 = h1;
                h1 = h2;
                h2 = x_acc;
            }
        }
        if (p.commit_direct == 0u) {
            conv_committed[0u * conv_dim + ch] = h0;
            conv_committed[1u * conv_dim + ch] = h1;
            conv_committed[2u * conv_dim + ch] = h2;
        }
    }

    device const half* w = conv_w + ch * 4u;
    float w0 = float(w[0]);
    float w1 = float(w[1]);
    float w2 = float(w[2]);
    float w3 = float(w[3]);

    float h0_after_m0 = h0;
    float h1_after_m0 = h1;
    float h2_after_m0 = h2;

    for (uint m = 0; m < p.num_tokens; ++m) {
        if (m == p.branch_split) {
            h0 = h0_after_m0;
            h1 = h1_after_m0;
            h2 = h2_after_m0;
        }
        float x_cur = delta_in[m * p.delta_in_stride + ch];
        if (p.commit_direct == 0u && m < 16u) {
            qkv_next[m * conv_dim + ch] = x_cur;
        }
        float c = fma(w0, h0, fma(w1, h1, fma(w2, h2, w3 * x_cur)));
        conv_out[m * conv_dim + ch] = precise_silu(c);
        h0 = h1;
        h1 = h2;
        h2 = x_cur;
        if (m == p.branch_parent) {
            h0_after_m0 = h0;
            h1_after_m0 = h1;
            h2_after_m0 = h2;
        }
    }

    if (p.commit_direct != 0u) {
        conv_committed[0u * conv_dim + ch] = h0;
        conv_committed[1u * conv_dim + ch] = h1;
        conv_committed[2u * conv_dim + ch] = h2;
    }
}

kernel void deltanet_norm_qk_gates(
    device float* conv_out          [[buffer(0)]], // [M, conv_dim]
    device const float* delta_in    [[buffer(1)]], // [M, delta_in_stride]
    device const float* a_log       [[buffer(2)]], // [hv]
    device const float* dt_bias     [[buffer(3)]], // [hv]
    device float* g_out             [[buffer(4)]], // [M, hv]
    device float* beta_out          [[buffer(5)]], // [M, hv]
    device float* k_log_next        [[buffer(6)]], // [16, hk * dk]
    device float* g_log_next        [[buffer(7)]], // [16, hv]
    constant DeltaPrepParams& p     [[buffer(8)]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint2 tg_pos                    [[threadgroup_position_in_grid]]
) {
    const uint slot = tg_pos.x;
    const uint m = tg_pos.y;
    const uint qk_slots = p.hk * 2u;
    if (m >= p.num_tokens || slot > qk_slots) return;

    const uint k_dim = p.hk * p.dk;
    const uint v_dim = p.hv * p.dv;

    if (slot < qk_slots) {
        const bool is_k = (slot >= p.hk);
        const uint hk = is_k ? (slot - p.hk) : slot;
        const uint base = m * p.conv_dim + (is_k ? k_dim : 0u) + hk * p.dk;
        const float scale = is_k ? p.k_scale : p.q_scale;
        const uint d_per_lane = p.dk >> 5;
        const uint d_off = lane * d_per_lane;

        float vals[8];
        float sq = 0.0f;
        for (uint i = 0u; i < d_per_lane; ++i) {
            float v = conv_out[base + d_off + i];
            vals[i] = v;
            sq = fma(v, v, sq);
        }
        float inv_rms = scale * rsqrt(simd_sum(sq) / float(p.dk) + p.rms_eps);

        for (uint i = 0u; i < d_per_lane; ++i) {
            vals[i] *= inv_rms;
            conv_out[base + d_off + i] = vals[i];
        }

        if (is_k && p.commit_direct == 0u && m < 16u) {
            uint k_log_base = m * k_dim + hk * p.dk + d_off;
            for (uint i = 0u; i < d_per_lane; ++i) {
                k_log_next[k_log_base + i] = vals[i];
            }
        }
    } else {
        const uint a_off = p.conv_dim + v_dim;
        const uint b_off = a_off + p.hv;
        for (uint hv = lane; hv < p.hv; hv += 32u) {
            const float a_val = delta_in[m * p.delta_in_stride + a_off + hv];
            const float b_val = delta_in[m * p.delta_in_stride + b_off + hv];
            const float a_exp = precise::exp(a_log[hv]);
            const float sp = precise_softplus(a_val + dt_bias[hv]);
            const float g = precise::exp(-a_exp * sp);
            const float beta = 1.0f / (1.0f + precise::exp(-b_val));

            g_out[m * p.hv + hv] = g;
            beta_out[m * p.hv + hv] = beta;
            if (p.commit_direct == 0u && m < 16u) {
                g_log_next[m * p.hv + hv] = g;
            }
        }
    }
}

inline float subwarp4_sum(float val) {
    val += simd_shuffle_xor(val, 1);
    val += simd_shuffle_xor(val, 2);
    return val;
}

kernel void deltanet_step_verify(
    device const float* conv_out    [[buffer(0)]], // [M, conv_dim]
    device const float* g_in        [[buffer(1)]], // [M, hv]
    device const float* beta_in     [[buffer(2)]], // [M, hv]
    device bfloat* state_committed  [[buffer(3)]], // [hv, dv, dk] BF16
    device const float* k_log_prev  [[buffer(4)]], // [16, hk * dk]
    device const float* g_log_prev  [[buffer(5)]], // [16, hv]
    device const float* d_log_prev  [[buffer(6)]], // [16, hv * dv]
    device float* d_log_next        [[buffer(7)]], // [16, hv * dv]
    device float* y_out             [[buffer(8)]], // [M, hv * dv]
    constant DeltaStepParams& p     [[buffer(9)]],
    uint tid                        [[thread_index_in_threadgroup]],
    uint sgit                       [[simdgroup_index_in_threadgroup]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint2 tg_pos                    [[threadgroup_position_in_grid]]
) {
    const uint dv_blk = tg_pos.x;
    const uint hv = tg_pos.y;
    const uint dv_blocks = (p.dv + 31u) >> 5;
    if (dv_blk >= dv_blocks || hv >= p.hv) return;

    const uint hv_per_hk = max(p.hv / p.hk, 1u);
    const uint hk = hv / hv_per_hk;
    const uint k_dim = p.hk * p.dk;
    const uint v_dim = p.hv * p.dv;
    const uint row_in_sg = lane >> 2;
    const uint sub_lane = lane & 3u;
    const uint dv = dv_blk * 32u + sgit * 8u + row_in_sg;
    const bool valid_dv = (dv < p.dv);
    const uint dk_per_sub = p.dk >> 2;
    const uint n_f4 = dk_per_sub >> 2; // 8 for dk=128 (max 16 for dk=256)
    const uint dk_base = sub_lane * dk_per_sub;

    device bfloat* st_ptr = state_committed + ((hv * p.dv + min(dv, p.dv - 1u)) * p.dk) + dk_base;
    float4 st[16];
    for (uint i = 0u; i < n_f4; ++i) {
        st[i] = valid_dv
            ? float4(*reinterpret_cast<device const bfloat4*>(st_ptr + i * 4u))
            : float4(0.0f);
    }

    threadgroup float q_sh[256];
    threadgroup float k_sh[256];

    if (p.prev_accepted_mask != 0u) {
        for (uint s = 0; s < 16u; ++s) {
            if (((p.prev_accepted_mask >> s) & 1u) != 0u) {
                for (uint d = tid; d < p.dk; d += 128u) {
                    k_sh[d] = k_log_prev[s * k_dim + hk * p.dk + d];
                }
                threadgroup_barrier(mem_flags::mem_threadgroup);

                if (valid_dv) {
                    float g_acc = g_log_prev[s * p.hv + hv];
                    float d_acc = d_log_prev[s * v_dim + hv * p.dv + dv];
                    for (uint i = 0u; i < n_f4; ++i) {
                        float4 kv = *reinterpret_cast<threadgroup const float4*>(k_sh + dk_base + i * 4u);
                        st[i] = fma(kv, float4(d_acc), st[i] * g_acc);
                    }
                }
                threadgroup_barrier(mem_flags::mem_threadgroup);
            }
        }
        if (p.commit_direct == 0u && valid_dv) {
            for (uint i = 0u; i < n_f4; ++i) {
                *reinterpret_cast<device bfloat4*>(st_ptr + i * 4u) = bfloat4(st[i]);
            }
        }
    }

    float4 st_after_m0[16];
    for (uint m = 0; m < p.num_tokens; ++m) {
        if (m == p.branch_split) {
            for (uint i = 0u; i < n_f4; ++i) st[i] = st_after_m0[i];
        }
        for (uint d = tid; d < p.dk; d += 128u) {
            q_sh[d] = conv_out[m * p.conv_dim + hk * p.dk + d];
            k_sh[d] = conv_out[m * p.conv_dim + k_dim + hk * p.dk + d];
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        const float g_val = g_in[m * p.hv + hv];
        const float beta_val = beta_in[m * p.hv + hv];
        const float v_val = valid_dv ? conv_out[m * p.conv_dim + 2u * k_dim + hv * p.dv + dv] : 0.0f;

        float4 k_vec[16];
        float kv_part = 0.0f;
        for (uint i = 0u; i < n_f4; ++i) {
            float4 kv = *reinterpret_cast<threadgroup const float4*>(k_sh + dk_base + i * 4u);
            k_vec[i] = kv;
            st[i] *= g_val;
            float4 prod = st[i] * kv;
            kv_part += (prod.x + prod.y) + (prod.z + prod.w);
        }
        float kv_mem = subwarp4_sum(kv_part);
        float delta = (v_val - kv_mem) * beta_val;

        if (p.commit_direct == 0u && m < 16u && sub_lane == 0u && valid_dv) {
            d_log_next[m * v_dim + hv * p.dv + dv] = delta;
        }

        float y_part = 0.0f;
        for (uint i = 0u; i < n_f4; ++i) {
            float4 qv = *reinterpret_cast<threadgroup const float4*>(q_sh + dk_base + i * 4u);
            st[i] = fma(k_vec[i], float4(delta), st[i]);
            float4 prod = st[i] * qv;
            y_part += (prod.x + prod.y) + (prod.z + prod.w);
        }
        float y_val = subwarp4_sum(y_part);
        if (sub_lane == 0u && valid_dv) {
            y_out[m * v_dim + hv * p.dv + dv] = y_val;
        }
        if (m == p.branch_parent && p.branch_split < p.num_tokens) {
            for (uint i = 0u; i < n_f4; ++i) st_after_m0[i] = st[i];
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }

    if (p.commit_direct != 0u && valid_dv) {
        for (uint i = 0u; i < n_f4; ++i) {
            *reinterpret_cast<device bfloat4*>(st_ptr + i * 4u) = bfloat4(st[i]);
        }
    }
}

kernel void deltanet_rmsnorm_gated(
    device float* y_inout             [[buffer(0)]],
    device const float* delta_in      [[buffer(1)]],
    device const float* delta_norm_w  [[buffer(2)]],
    constant DeltaStepParams& p       [[buffer(3)]],
    uint lane                         [[thread_index_in_simdgroup]],
    uint2 tg_pos                      [[threadgroup_position_in_grid]]
) {
    const uint hv = tg_pos.x;
    const uint m = tg_pos.y;
    if (hv >= p.hv || m >= p.num_tokens) return;

    const uint v_dim = p.hv * p.dv;
    const uint d_per_lane = p.dv >> 5;
    const uint d_off = lane * d_per_lane;
    const uint y_base = m * v_dim + hv * p.dv + d_off;
    const uint z_base = m * p.delta_in_stride + p.conv_dim + hv * p.dv + d_off;

    float yv[8];
    float sq = 0.0f;
    for (uint i = 0u; i < d_per_lane; ++i) {
        float y = y_inout[y_base + i];
        yv[i] = y;
        sq = fma(y, y, sq);
    }
    float inv_rms = rsqrt(simd_sum(sq) / float(p.dv) + p.norm_eps);

    for (uint i = 0u; i < d_per_lane; ++i) {
        float z = delta_in[z_base + i];
        float w = delta_norm_w[d_off + i];
        y_inout[y_base + i] = precise_silu(z) * (yv[i] * inv_rms) * w;
    }
}
