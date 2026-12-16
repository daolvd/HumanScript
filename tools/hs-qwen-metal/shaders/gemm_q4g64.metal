#include "common.h"

// ============================================================================
// 1. Fused Residual + FP32 RMSNorm + MTP Dual-RMSNorm Concat
// ============================================================================

kernel void rmsnorm_or_residual_f32(
    device float* x_inout            [[buffer(0)]],
    device const float* residual_in  [[buffer(1)]],
    device const float* norm_weight  [[buffer(2)]],
    device float* x_norm_out         [[buffer(3)]],
    constant RmsNormParams& p        [[buffer(4)]],
    uint tid                         [[thread_index_in_threadgroup]],
    uint sgit                        [[simdgroup_index_in_threadgroup]],
    uint lane                        [[thread_index_in_simdgroup]],
    uint tg_m                        [[threadgroup_position_in_grid]]
) {
    if (tg_m >= p.num_tokens) return;
    threadgroup float sg_sums[8];
    const uint base = tg_m * p.dim;

    float sum_sq = 0.0f;
    if (p.add_residual != 0) {
        for (uint i = tid; i < p.dim; i += 256) {
            float v = x_inout[base + i] + residual_in[base + i];
            x_inout[base + i] = v;
            sum_sq = fma(v, v, sum_sq);
        }
    } else {
        for (uint i = tid; i < p.dim; i += 256) {
            float v = x_inout[base + i];
            sum_sq = fma(v, v, sum_sq);
        }
    }

    sum_sq = simd_sum(sum_sq);
    if (lane == 0) sg_sums[sgit] = sum_sq;
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sgit == 0) {
        float val = (lane < 8) ? sg_sums[lane] : 0.0f;
        float total_sq = simd_sum(val);
        if (lane == 0) sg_sums[0] = rsqrt(total_sq / float(p.dim) + p.eps);
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    float inv_rms = sg_sums[0];
    for (uint i = tid; i < p.dim; i += 256) {
        x_norm_out[base + i] = (x_inout[base + i] * inv_rms) * norm_weight[i];
    }
}

kernel void mtp_dual_rmsnorm_concat_f32(
    device const float* emb_in       [[buffer(0)]],
    device const float* hid_in       [[buffer(1)]],
    device const float* w_norm_emb   [[buffer(2)]],
    device const float* w_norm_hid   [[buffer(3)]],
    device float* concat_out         [[buffer(4)]],
    constant MtpConcatParams& p      [[buffer(5)]],
    uint tid                         [[thread_index_in_threadgroup]],
    uint sgit                        [[simdgroup_index_in_threadgroup]],
    uint lane                        [[thread_index_in_simdgroup]],
    uint tg_m                        [[threadgroup_position_in_grid]]
) {
    if (tg_m >= p.num_tokens) return;
    threadgroup float sg_emb[8];
    threadgroup float sg_hid[8];

    const uint in_base = tg_m * p.dim;
    const uint out_base = tg_m * (p.dim * 2);

    float sq_e = 0.0f;
    float sq_h = 0.0f;
    for (uint i = tid; i < p.dim; i += 256) {
        float ve = emb_in[in_base + i];
        float vh = hid_in[in_base + i];
        sq_e = fma(ve, ve, sq_e);
        sq_h = fma(vh, vh, sq_h);
    }
    sq_e = simd_sum(sq_e);
    sq_h = simd_sum(sq_h);
    if (lane == 0) {
        sg_emb[sgit] = sq_e;
        sg_hid[sgit] = sq_h;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sgit == 0) {
        float te = simd_sum((lane < 8) ? sg_emb[lane] : 0.0f);
        float th = simd_sum((lane < 8) ? sg_hid[lane] : 0.0f);
        if (lane == 0) {
            sg_emb[0] = rsqrt(te / float(p.dim) + p.eps);
            sg_hid[0] = rsqrt(th / float(p.dim) + p.eps);
        }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    float inv_e = sg_emb[0];
    float inv_h = sg_hid[0];
    for (uint i = tid; i < p.dim; i += 256) {
        concat_out[out_base + i]         = (emb_in[in_base + i] * inv_e) * w_norm_emb[i];
        concat_out[out_base + p.dim + i] = (hid_in[in_base + i] * inv_h) * w_norm_hid[i];
    }
}

// ============================================================================
// 2. Barrier-Free Pre-Scaled Shift-Free `M = 1` Kernels (`qmv_fast`)
//    64 threads/TG (2 simdgroups, 8 rows/TG).
// ============================================================================

inline float load_x16_prescaled(device const float* x, thread float (&xt)[16]) {
    float sum = 0.0f;
    #pragma clang loop unroll(full)
    for (int i = 0; i < 16; i += 4) {
        float4 v = *reinterpret_cast<device const float4*>(x + i);
        sum += (v.x + v.y) + (v.z + v.w);
        xt[i + 0] = v.x;
        xt[i + 1] = v.y * (1.0f / 16.0f);
        xt[i + 2] = v.z * (1.0f / 256.0f);
        xt[i + 3] = v.w * (1.0f / 4096.0f);
    }
    return sum;
}

inline float qdot16_u16_mask(
    device const ushort* ws,
    thread const float (&xt)[16],
    float scale,
    float bias,
    float x_sum
) {
    ushort4 u = *reinterpret_cast<device const ushort4*>(ws);
    float acc = 0.0f;
    acc = fma(xt[0],  float(u.x & 0x000fu), acc);
    acc = fma(xt[1],  float(u.x & 0x00f0u), acc);
    acc = fma(xt[2],  float(u.x & 0x0f00u), acc);
    acc = fma(xt[3],  float(u.x & 0xf000u), acc);

    acc = fma(xt[4],  float(u.y & 0x000fu), acc);
    acc = fma(xt[5],  float(u.y & 0x00f0u), acc);
    acc = fma(xt[6],  float(u.y & 0x0f00u), acc);
    acc = fma(xt[7],  float(u.y & 0xf000u), acc);

    acc = fma(xt[8],  float(u.z & 0x000fu), acc);
    acc = fma(xt[9],  float(u.z & 0x00f0u), acc);
    acc = fma(xt[10], float(u.z & 0x0f00u), acc);
    acc = fma(xt[11], float(u.z & 0xf000u), acc);

    acc = fma(xt[12], float(u.w & 0x000fu), acc);
    acc = fma(xt[13], float(u.w & 0x00f0u), acc);
    acc = fma(xt[14], float(u.w & 0x0f00u), acc);
    acc = fma(xt[15], float(u.w & 0xf000u), acc);

    return fma(scale, acc, bias * x_sum);
}

kernel void q4g64_mv_m1(
    device const float* x_in        [[buffer(0)]],
    device const uint* weights      [[buffer(1)]],
    device const half2* scales_bias [[buffer(2)]],
    device float* y_out             [[buffer(3)]],
    constant Q4GemmParams& p        [[buffer(4)]],
    uint sgit                       [[simdgroup_index_in_threadgroup]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint tg_idx                     [[threadgroup_position_in_grid]]
) {
    const uint out_row = tg_idx * 8u + sgit * 4u;
    if (out_row >= p.rows) return;

    const uint last_r = min(3u, p.rows - 1u - out_row);
    const uint u16_per_row = p.cols >> 2;
    const uint groups_per_row = p.cols >> 6;

    device const ushort* ws = reinterpret_cast<device const ushort*>(weights)
        + out_row * u16_per_row + lane * 4u;
    device const half2* sb = scales_bias + out_row * groups_per_row + (lane >> 2);
    device const float* xp = x_in + lane * 16u;

    float xt[16];
    float res[4] = {0.0f, 0.0f, 0.0f, 0.0f};

    for (uint k = 0; k < p.cols; k += 512u) {
        float x_sum = load_x16_prescaled(xp, xt);
        #pragma clang loop unroll(full)
        for (uint r = 0; r < 4u; ++r) {
            uint sr = min(r, last_r);
            half2 s_b = sb[sr * groups_per_row];
            res[r] += qdot16_u16_mask(ws + sr * u16_per_row, xt, float(s_b.x), float(s_b.y), x_sum);
        }
        ws += 128u;
        sb += 8u;
        xp += 512u;
    }

    #pragma clang loop unroll(full)
    for (uint r = 0; r < 4u; ++r) {
        float s = simd_sum(res[r]);
        if (lane == 0u && r <= last_r) {
            if (p.add_to_out != 0u) y_out[out_row + r] += s;
            else                    y_out[out_row + r]  = s;
        }
    }
}

kernel void q4g64_swiglu_m1(
    device const float* x_in        [[buffer(0)]],
    device const uint* weights      [[buffer(1)]],
    device const half2* scales_bias [[buffer(2)]],
    device float* y_out             [[buffer(3)]],
    constant Q4GemmParams& p        [[buffer(4)]],
    uint sgit                       [[simdgroup_index_in_threadgroup]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint tg_idx                     [[threadgroup_position_in_grid]]
) {
    const uint out_pair = tg_idx * 4u + sgit * 2u;
    const uint out_dim = p.rows >> 1;
    if (out_pair >= out_dim) return;

    const uint mat_row = out_pair << 1;
    const uint u16_per_row = p.cols >> 2;
    const uint groups_per_row = p.cols >> 6;

    device const ushort* ws = reinterpret_cast<device const ushort*>(weights)
        + mat_row * u16_per_row + lane * 4u;
    device const half2* sb = scales_bias + mat_row * groups_per_row + (lane >> 2);
    device const float* xp = x_in + lane * 16u;

    float xt[16];
    float res[4] = {0.0f, 0.0f, 0.0f, 0.0f};

    for (uint k = 0; k < p.cols; k += 512u) {
        float x_sum = load_x16_prescaled(xp, xt);
        #pragma clang loop unroll(full)
        for (uint r = 0; r < 4u; ++r) {
            half2 s_b = sb[r * groups_per_row];
            res[r] += qdot16_u16_mask(ws + r * u16_per_row, xt, float(s_b.x), float(s_b.y), x_sum);
        }
        ws += 128u;
        sb += 8u;
        xp += 512u;
    }

    float g0 = simd_sum(res[0]);
    float u0 = simd_sum(res[1]);
    float g1 = simd_sum(res[2]);
    float u1 = simd_sum(res[3]);
    if (lane == 0u) {
        y_out[out_pair] = precise_silu(g0) * u0;
        if (out_pair + 1u < out_dim) {
            y_out[out_pair + 1u] = precise_silu(g1) * u1;
        }
    }
}

inline float apply_token_penalties(
    float logit,
    uint tok_id,
    device const ushort* seen_counts,
    constant LmHeadParams& p
) {
    if (p.has_penalties == 0u) return logit;
    uint cnt = uint(seen_counts[tok_id]);
    if (cnt == 0u) return logit;
    float s = logit;
    if (p.rep_penalty != 1.0f) {
        s = (s > 0.0f) ? (s / p.rep_penalty) : (s * p.rep_penalty);
    }
    s -= (p.presence_penalty + float(cnt) * p.freq_penalty);
    return s;
}

kernel void active_lm_head_s1_m1(
    device const float* x_norm          [[buffer(0)]],
    device const uint* weights          [[buffer(1)]],
    device const half2* scales_bias     [[buffer(2)]],
    device const uint* active_token_ids [[buffer(3)]],
    device float* block_max_vals        [[buffer(4)]],
    device uint* block_max_toks         [[buffer(5)]],
    device const ushort* seen_counts    [[buffer(6)]],
    constant LmHeadParams& p            [[buffer(7)]],
    uint sgit                           [[simdgroup_index_in_threadgroup]],
    uint lane                           [[thread_index_in_simdgroup]],
    uint tg_idx                         [[threadgroup_position_in_grid]]
) {
    const uint out_row = tg_idx * 8u + sgit * 4u;
    const uint u16_per_row = p.cols >> 2;
    const uint groups_per_row = p.cols >> 6;

    float res[4] = {0.0f, 0.0f, 0.0f, 0.0f};
    if (out_row < p.active_vocab_size) {
        const uint last_r = min(3u, p.active_vocab_size - 1u - out_row);
        device const ushort* ws = reinterpret_cast<device const ushort*>(weights)
            + out_row * u16_per_row + lane * 4u;
        device const half2* sb = scales_bias + out_row * groups_per_row + (lane >> 2);
        device const float* xp = x_norm + lane * 16u;
        float xt[16];

        for (uint k = 0; k < p.cols; k += 512u) {
            float x_sum = load_x16_prescaled(xp, xt);
            #pragma clang loop unroll(full)
            for (uint r = 0; r < 4u; ++r) {
                uint sr = min(r, last_r);
                half2 s_b = sb[sr * groups_per_row];
                res[r] += qdot16_u16_mask(ws + sr * u16_per_row, xt, float(s_b.x), float(s_b.y), x_sum);
            }
            ws += 128u;
            sb += 8u;
            xp += 512u;
        }
    }

    threadgroup float tg_v[8];
    threadgroup uint  tg_t[8];
    #pragma clang loop unroll(full)
    for (uint r = 0; r < 4u; ++r) {
        uint row = out_row + r;
        bool valid = (row < p.active_vocab_size);
        float s = valid ? simd_sum(res[r]) : -1e30f;
        if (lane == 0u) {
            uint tok_id = valid ? ((p.identity_vocab != 0u) ? row : active_token_ids[row]) : 0u;
            if (valid) {
                s = apply_token_penalties(s, tok_id, seen_counts, p);
            }
            tg_v[sgit * 4u + r] = s;
            tg_t[sgit * 4u + r] = tok_id;
        }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sgit == 0u && lane < 8u) {
        float v1 = tg_v[lane], v2 = -1e30f;
        uint  t1 = tg_t[lane], t2 = 0u;
        for (ushort offset = 4; offset > 0; offset >>= 1) {
            float ov1 = simd_shuffle_down(v1, offset);
            uint  ot1 = simd_shuffle_down(t1, offset);
            float ov2 = simd_shuffle_down(v2, offset);
            uint  ot2 = simd_shuffle_down(t2, offset);
            if (ov1 > v1 || (ov1 == v1 && ot1 < t1)) {
                if (ot1 != t1 && (v1 > v2 || (v1 == v2 && t1 < t2))) {
                    v2 = v1; t2 = t1;
                }
                v1 = ov1; t1 = ot1;
            } else if (ot1 != t1 && (ov1 > v2 || (ov1 == v2 && ot1 < t2))) {
                v2 = ov1; t2 = ot1;
            }
            if (ot2 != t1 && (ov2 > v2 || (ov2 == v2 && ot2 < t2))) {
                v2 = ov2; t2 = ot2;
            }
        }
        if (lane == 0u) {
            block_max_vals[tg_idx] = v1;
            block_max_toks[tg_idx] = t1;
            block_max_vals[p.num_tgs + tg_idx] = v2;
            block_max_toks[p.num_tgs + tg_idx] = t2;
        }
    }
}

// ============================================================================
// 3. Register-Direct `thread_elements()` Hardware MMA Kernels for `M = 2..16`!
//
//    Zero `threadgroup` memory & zero `threadgroup_barrier`s inside the K-loop!
//    - Direct register `simdgroup_float8x8` fragment assembly (`thread_elements()`).
//    - IEEE-754 FP16 magic `as_type<half2>(p | 0x64006400) - 1024.0h` nibble unpack
//      (0 integer-to-float `ucvtf` instructions!).
//    - `WK = 2` simdgroups (64 threads/TG), `BK = 128`, `BN = 32` (`TN = 4`).
//    - Fused SwiGLU pairs `(gate, up)` directly in registers via `simd_shuffle_xor(val, 2)`!
// ============================================================================

inline void reg_mma_f32(thread float2& D, float2 A, float2 B) {
    simdgroup_float8x8 D_mat, A_mat, B_mat;
    reinterpret_cast<thread float2&>(A_mat.thread_elements()) = A;
    reinterpret_cast<thread float2&>(B_mat.thread_elements()) = B;
    reinterpret_cast<thread float2&>(D_mat.thread_elements()) = D;
    simdgroup_multiply_accumulate(D_mat, A_mat, B_mat, D_mat);
    D = reinterpret_cast<thread float2&>(D_mat.thread_elements());
}

inline void reg_mma_f16_f32(thread float2& D, half2 A, half2 B) {
    simdgroup_float8x8 D_mat;
    simdgroup_half8x8 A_mat, B_mat;
    reinterpret_cast<thread half2&>(A_mat.thread_elements()) = A;
    reinterpret_cast<thread half2&>(B_mat.thread_elements()) = B;
    reinterpret_cast<thread float2&>(D_mat.thread_elements()) = D;
    simdgroup_multiply_accumulate(D_mat, A_mat, B_mat, D_mat);
    D = reinterpret_cast<thread float2&>(D_mat.thread_elements());
}

template <uint WK, uint TN, uint TM>
inline void q4g64_reg_mma_loop(
    device const float* x_in,
    device const uint* weights,
    device const half2* scales_bias,
    uint rows,
    uint cols,
    uint num_tokens,
    uint y_col,
    uint sgit,
    uint lane,
    thread float2 (&C)[TN][TM],
    thread bool (&x_rows)[TM][2],
    threadgroup float* Ps // [(WK - 1) * TN * TM * 2 * 32]
) {
    constexpr uint BK = 128u;
    const uint qid = lane >> 2;
    const uint fm  = (qid & 4u) + ((lane >> 1) & 3u); // 0..7 (weight row in 8x8 tile)
    const uint fn  = (qid & 2u) * 2u + (lane & 1u) * 2u; // 0, 2, 4, 6 (token / K pair)

    const uint row_bytes = cols >> 1;   // 4-bit = 0.5 bytes/col
    const uint row_scales = cols >> 6;  // cols / 64

    device const uchar* wl_base = reinterpret_cast<device const uchar*>(weights) + (fn << 3);
    device const float* x_base = x_in + fn * cols + (fm << 4);

    #pragma clang loop unroll(full)
    for (uint mt = 0; mt < TM; ++mt) {
        x_rows[mt][0] = (8u * mt + fn + 0u) < num_tokens;
        x_rows[mt][1] = (8u * mt + fn + 1u) < num_tokens;
        #pragma clang loop unroll(full)
        for (uint t = 0; t < TN; ++t) {
            C[t][mt] = float2(0.0f);
        }
    }

    bool valid_n[TN];
    #pragma clang loop unroll(full)
    for (uint t = 0; t < TN; ++t) {
        valid_n[t] = (y_col + 8u * t + fm) < rows;
    }

    for (uint k = sgit * BK; k < cols; k += WK * BK) {
        uint4 ws[TN];
        half2 sb_arr[TN];
        #pragma clang loop unroll(full)
        for (uint t = 0; t < TN; ++t) {
            if (valid_n[t]) {
                uint r_abs = y_col + 8u * t + fm;
                device const uchar* wt = wl_base + r_abs * row_bytes + (k >> 1);
                ws[t] = *reinterpret_cast<device const uint4*>(wt);
                sb_arr[t] = scales_bias[r_abs * row_scales + (k >> 6) + (fn >> 2)];
            } else {
                ws[t] = uint4(0u);
                sb_arr[t] = half2(0.0h);
            }
        }

        // Stream 1 `g` slice (`x0, x1` in FP16 = 4 regs/TM) -> 2x Apple M3 FP16->FP32 hardware MMA throughput!
        #pragma clang loop unroll(full)
        for (uint g = 0; g < 4u; ++g) {
            half4 x0_arr[TM];
            half4 x1_arr[TM];
            #pragma clang loop unroll(full)
            for (uint mt = 0; mt < TM; ++mt) {
                device const float* xr0 = x_base + (8u * mt + 0u) * cols + k + g * 4u;
                device const float* xr1 = x_base + (8u * mt + 1u) * cols + k + g * 4u;
                x0_arr[mt] = x_rows[mt][0]
                    ? half4(clamp(*reinterpret_cast<device const float4*>(xr0), float4(-65504.0f), float4(65504.0f)))
                    : half4(0.0h);
                x1_arr[mt] = x_rows[mt][1]
                    ? half4(clamp(*reinterpret_cast<device const float4*>(xr1), float4(-65504.0f), float4(65504.0f)))
                    : half4(0.0h);
            }

            #pragma clang loop unroll(full)
            for (uint t = 0; t < TN; ++t) {
                uint lo = (g < 2u) ? ws[t].x : ws[t].y;
                uint hi = (g < 2u) ? ws[t].z : ws[t].w;
                uint q = ((g & 1u) == 0u) ? ((lo & 0xffffu) | (hi << 16))
                                          : ((lo >> 16) | (hi & 0xffff0000u));
                half2 sc2(sb_arr[t].x);
                half2 bs2(sb_arr[t].y);

                #pragma clang loop unroll(full)
                for (uint i = 0; i < 4u; ++i) {
                    uint p_nib = (q >> (4u * i)) & 0x000f000fu;
                    half2 v = as_type<half2>(p_nib | 0x64006400u) - half2(1024.0h);
                    half2 a_frag = fma(v, sc2, bs2);
                    #pragma clang loop unroll(full)
                    for (uint mt = 0; mt < TM; ++mt) {
                        half bx = (i == 0u) ? x0_arr[mt].x : ((i == 1u) ? x0_arr[mt].y : ((i == 2u) ? x0_arr[mt].z : x0_arr[mt].w));
                        half by = (i == 0u) ? x1_arr[mt].x : ((i == 1u) ? x1_arr[mt].y : ((i == 2u) ? x1_arr[mt].z : x1_arr[mt].w));
                        reg_mma_f16_f32(C[t][mt], a_frag, half2(bx, by));
                    }
                }
            }
        }
    }

    constexpr uint TILE_ELEMS = TN * TM * 2u;
    if (sgit > 0u) {
        threadgroup float* p = Ps + (sgit - 1u) * TILE_ELEMS * 32u + lane;
        #pragma clang loop unroll(full)
        for (uint t = 0; t < TN; ++t) {
            #pragma clang loop unroll(full)
            for (uint mt = 0; mt < TM; ++mt) {
                p[((t * TM + mt) * 2u + 0u) * 32u] = C[t][mt].x;
                p[((t * TM + mt) * 2u + 1u) * 32u] = C[t][mt].y;
            }
        }
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sgit == 0u) {
        #pragma clang loop unroll(full)
        for (uint s = 0; s < WK - 1u; ++s) {
            threadgroup const float* p = Ps + s * TILE_ELEMS * 32u + lane;
            #pragma clang loop unroll(full)
            for (uint t = 0; t < TN; ++t) {
                #pragma clang loop unroll(full)
                for (uint mt = 0; mt < TM; ++mt) {
                    C[t][mt].x += p[((t * TM + mt) * 2u + 0u) * 32u];
                    C[t][mt].y += p[((t * TM + mt) * 2u + 1u) * 32u];
                }
            }
        }
    }
}

// Grid: `(ceil(rows / BN), 1, 1)`, ThreadsPerTG: `WK * 32` (`64` for WK=2)
#define DEFINE_REG_QMV_MMA(NAME, WK_VAL, TN_VAL, TM_VAL) \
kernel void NAME( \
    device const float* x_in        [[buffer(0)]], \
    device const uint* weights      [[buffer(1)]], \
    device const half2* scales_bias [[buffer(2)]], \
    device float* y_out             [[buffer(3)]], \
    constant Q4GemmParams& p        [[buffer(4)]], \
    uint sgit                       [[simdgroup_index_in_threadgroup]], \
    uint lane                       [[thread_index_in_simdgroup]], \
    uint2 tg_pos                    [[threadgroup_position_in_grid]] \
) { \
    constexpr uint BN_VAL = TN_VAL * 8u; \
    const uint y_col = tg_pos.x * BN_VAL; \
    if (y_col >= p.rows) return; \
    float2 C[TN_VAL][TM_VAL]; \
    bool x_rows[TM_VAL][2]; \
    threadgroup float Ps[(WK_VAL - 1u) * TN_VAL * TM_VAL * 2u * 32u]; \
    q4g64_reg_mma_loop<WK_VAL, TN_VAL, TM_VAL>( \
        x_in, weights, scales_bias, p.rows, p.cols, p.num_tokens, \
        y_col, sgit, lane, C, x_rows, Ps \
    ); \
    if (sgit == 0u) { \
        const uint qid = lane >> 2; \
        const uint fm  = (qid & 4u) + ((lane >> 1) & 3u); \
        const uint fn  = (qid & 2u) * 2u + (lane & 1u) * 2u; \
        for (uint mt = 0; mt < TM_VAL; ++mt) { \
            if (x_rows[mt][0]) { \
                uint m0 = 8u * mt + fn; \
                for (uint t = 0; t < TN_VAL; ++t) { \
                    uint col = y_col + 8u * t + fm; \
                    if (col < p.rows) { \
                        if (p.add_to_out != 0u) y_out[m0 * p.rows + col] += C[t][mt].x; \
                        else                    y_out[m0 * p.rows + col]  = C[t][mt].x; \
                    } \
                } \
            } \
            if (x_rows[mt][1]) { \
                uint m1 = 8u * mt + fn + 1u; \
                for (uint t = 0; t < TN_VAL; ++t) { \
                    uint col = y_col + 8u * t + fm; \
                    if (col < p.rows) { \
                        if (p.add_to_out != 0u) y_out[m1 * p.rows + col] += C[t][mt].y; \
                        else                    y_out[m1 * p.rows + col]  = C[t][mt].y; \
                    } \
                } \
            } \
        } \
    } \
}

inline float4 unpack_u16_nibbles_magic(ushort q) {
    uint p01 = (uint(q) & 0x000fu) | ((uint(q) & 0x00f0u) << 12);
    uint p23 = ((uint(q) >> 8) & 0x000fu) | ((uint(q) & 0xf000u) << 4);
    half2 h01 = as_type<half2>(p01 | 0x64006400u) - half2(1024.0h);
    half2 h23 = as_type<half2>(p23 | 0x64006400u) - half2(1024.0h);
    return float4(float(h01.x), float(h01.y), float(h23.x), float(h23.y));
}

// Coalesced 256-byte Barrier-Free `M = 2..4` Kernels (`qmv_fast_m4`):
// All 32 lanes in a simdgroup read 256 contiguous bytes per row (`ushort4` per lane),
// reusing each dequantized weight across `M = 2..4` tokens with zero shared-memory barriers!
kernel void q4g64_mv_m4(
    device const float* x_in        [[buffer(0)]],
    device const uint* weights      [[buffer(1)]],
    device const half2* scales_bias [[buffer(2)]],
    device float* y_out             [[buffer(3)]],
    constant Q4GemmParams& p        [[buffer(4)]],
    uint sgit                       [[simdgroup_index_in_threadgroup]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint tg_idx                     [[threadgroup_position_in_grid]]
) {
    const uint out_row = tg_idx * 8u + sgit * 4u;
    if (out_row >= p.rows) return;

    const uint last_r = min(3u, p.rows - 1u - out_row);
    const uint last_m = p.num_tokens - 1u;
    const uint u16_per_row = p.cols >> 2;
    const uint groups_per_row = p.cols >> 6;

    device const ushort* ws = reinterpret_cast<device const ushort*>(weights)
        + out_row * u16_per_row + lane * 4u;
    device const half2* sb = scales_bias + out_row * groups_per_row + (lane >> 2);
    device const float* xp0 = x_in + min(0u, last_m) * p.cols + lane * 16u;
    device const float* xp1 = x_in + min(1u, last_m) * p.cols + lane * 16u;
    device const float* xp2 = x_in + min(2u, last_m) * p.cols + lane * 16u;
    device const float* xp3 = x_in + min(3u, last_m) * p.cols + lane * 16u;

    float res[4][4] = {
        {0.0f, 0.0f, 0.0f, 0.0f},
        {0.0f, 0.0f, 0.0f, 0.0f},
        {0.0f, 0.0f, 0.0f, 0.0f},
        {0.0f, 0.0f, 0.0f, 0.0f}
    };

    for (uint k = 0; k < p.cols; k += 512u) {
        ushort4 u[4];
        #pragma clang loop unroll(full)
        for (uint r = 0; r < 4u; ++r) {
            u[r] = *reinterpret_cast<device const ushort4*>(ws + min(r, last_r) * u16_per_row);
        }
        float raw[4][4] = {
            {0.0f, 0.0f, 0.0f, 0.0f},
            {0.0f, 0.0f, 0.0f, 0.0f},
            {0.0f, 0.0f, 0.0f, 0.0f},
            {0.0f, 0.0f, 0.0f, 0.0f}
        };
        float x_sum0 = 0.0f, x_sum1 = 0.0f, x_sum2 = 0.0f, x_sum3 = 0.0f;

        #pragma clang loop unroll(full)
        for (uint g = 0; g < 4u; ++g) {
            float4 x0 = *reinterpret_cast<device const float4*>(xp0 + g * 4u);
            float4 x1 = *reinterpret_cast<device const float4*>(xp1 + g * 4u);
            float4 x2 = *reinterpret_cast<device const float4*>(xp2 + g * 4u);
            float4 x3 = *reinterpret_cast<device const float4*>(xp3 + g * 4u);
            x_sum0 += (x0.x + x0.y) + (x0.z + x0.w);
            x_sum1 += (x1.x + x1.y) + (x1.z + x1.w);
            x_sum2 += (x2.x + x2.y) + (x2.z + x2.w);
            x_sum3 += (x3.x + x3.y) + (x3.z + x3.w);

            #pragma clang loop unroll(full)
            for (uint r = 0; r < 4u; ++r) {
                ushort q = (g == 0u) ? u[r].x : ((g == 1u) ? u[r].y : ((g == 2u) ? u[r].z : u[r].w));
                float4 wf = unpack_u16_nibbles_magic(q);
                raw[r][0] += dot(wf, x0);
                raw[r][1] += dot(wf, x1);
                raw[r][2] += dot(wf, x2);
                raw[r][3] += dot(wf, x3);
            }
        }

        #pragma clang loop unroll(full)
        for (uint r = 0; r < 4u; ++r) {
            half2 s_b = sb[min(r, last_r) * groups_per_row];
            float sc = float(s_b.x), bs = float(s_b.y);
            res[r][0] += fma(sc, raw[r][0], bs * x_sum0);
            res[r][1] += fma(sc, raw[r][1], bs * x_sum1);
            res[r][2] += fma(sc, raw[r][2], bs * x_sum2);
            res[r][3] += fma(sc, raw[r][3], bs * x_sum3);
        }

        ws += 128u;
        sb += 8u;
        xp0 += 512u;
        xp1 += 512u;
        xp2 += 512u;
        xp3 += 512u;
    }

    for (uint m = 0; m < p.num_tokens; ++m) {
        #pragma clang loop unroll(full)
        for (uint r = 0; r < 4u; ++r) {
            float s = simd_sum(res[r][m]);
            uint row = out_row + r;
            if (lane == 0u && row < p.rows) {
                if (p.add_to_out != 0u) y_out[m * p.rows + row] += s;
                else                    y_out[m * p.rows + row]  = s;
            }
        }
    }
}

kernel void q4g64_swiglu_m4(
    device const float* x_in        [[buffer(0)]],
    device const uint* weights      [[buffer(1)]],
    device const half2* scales_bias [[buffer(2)]],
    device float* y_out             [[buffer(3)]],
    constant Q4GemmParams& p        [[buffer(4)]],
    uint sgit                       [[simdgroup_index_in_threadgroup]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint tg_idx                     [[threadgroup_position_in_grid]]
) {
    const uint out_dim = p.rows >> 1;
    const uint out_pair = tg_idx * 4u + sgit * 2u;
    const uint mat_row = out_pair * 2u;
    if (mat_row >= p.rows) return;

    const uint last_m = p.num_tokens - 1u;
    const uint u16_per_row = p.cols >> 2;
    const uint groups_per_row = p.cols >> 6;

    device const ushort* ws = reinterpret_cast<device const ushort*>(weights)
        + mat_row * u16_per_row + lane * 4u;
    device const half2* sb = scales_bias + mat_row * groups_per_row + (lane >> 2);
    device const float* xp0 = x_in + min(0u, last_m) * p.cols + lane * 16u;
    device const float* xp1 = x_in + min(1u, last_m) * p.cols + lane * 16u;
    device const float* xp2 = x_in + min(2u, last_m) * p.cols + lane * 16u;
    device const float* xp3 = x_in + min(3u, last_m) * p.cols + lane * 16u;

    float res[4][4] = {
        {0.0f, 0.0f, 0.0f, 0.0f},
        {0.0f, 0.0f, 0.0f, 0.0f},
        {0.0f, 0.0f, 0.0f, 0.0f},
        {0.0f, 0.0f, 0.0f, 0.0f}
    };

    for (uint k = 0; k < p.cols; k += 512u) {
        ushort4 u[4];
        #pragma clang loop unroll(full)
        for (uint r = 0; r < 4u; ++r) {
            u[r] = *reinterpret_cast<device const ushort4*>(ws + r * u16_per_row);
        }
        float raw[4][4] = {
            {0.0f, 0.0f, 0.0f, 0.0f},
            {0.0f, 0.0f, 0.0f, 0.0f},
            {0.0f, 0.0f, 0.0f, 0.0f},
            {0.0f, 0.0f, 0.0f, 0.0f}
        };
        float x_sum0 = 0.0f, x_sum1 = 0.0f, x_sum2 = 0.0f, x_sum3 = 0.0f;

        #pragma clang loop unroll(full)
        for (uint g = 0; g < 4u; ++g) {
            float4 x0 = *reinterpret_cast<device const float4*>(xp0 + g * 4u);
            float4 x1 = *reinterpret_cast<device const float4*>(xp1 + g * 4u);
            float4 x2 = *reinterpret_cast<device const float4*>(xp2 + g * 4u);
            float4 x3 = *reinterpret_cast<device const float4*>(xp3 + g * 4u);
            x_sum0 += (x0.x + x0.y) + (x0.z + x0.w);
            x_sum1 += (x1.x + x1.y) + (x1.z + x1.w);
            x_sum2 += (x2.x + x2.y) + (x2.z + x2.w);
            x_sum3 += (x3.x + x3.y) + (x3.z + x3.w);

            #pragma clang loop unroll(full)
            for (uint r = 0; r < 4u; ++r) {
                ushort q = (g == 0u) ? u[r].x : ((g == 1u) ? u[r].y : ((g == 2u) ? u[r].z : u[r].w));
                float4 wf = unpack_u16_nibbles_magic(q);
                raw[r][0] += dot(wf, x0);
                raw[r][1] += dot(wf, x1);
                raw[r][2] += dot(wf, x2);
                raw[r][3] += dot(wf, x3);
            }
        }

        #pragma clang loop unroll(full)
        for (uint r = 0; r < 4u; ++r) {
            half2 s_b = sb[r * groups_per_row];
            float sc = float(s_b.x), bs = float(s_b.y);
            res[r][0] += fma(sc, raw[r][0], bs * x_sum0);
            res[r][1] += fma(sc, raw[r][1], bs * x_sum1);
            res[r][2] += fma(sc, raw[r][2], bs * x_sum2);
            res[r][3] += fma(sc, raw[r][3], bs * x_sum3);
        }

        ws += 128u;
        sb += 8u;
        xp0 += 512u;
        xp1 += 512u;
        xp2 += 512u;
        xp3 += 512u;
    }

    for (uint m = 0; m < p.num_tokens; ++m) {
        float g0 = simd_sum(res[0][m]);
        float u0 = simd_sum(res[1][m]);
        float g1 = simd_sum(res[2][m]);
        float u1 = simd_sum(res[3][m]);
        if (lane == 0u) {
            y_out[m * out_dim + out_pair] = precise_silu(g0) * u0;
            if (out_pair + 1u < out_dim) {
                y_out[m * out_dim + out_pair + 1u] = precise_silu(g1) * u1;
            }
        }
    }
}

DEFINE_REG_QMV_MMA(q4g64_mma_m8,  2, 2, 1) // WK=2 (64 threads/TG), BN=16 (L1 sweet spot!), M=5..8
DEFINE_REG_QMV_MMA(q4g64_mma_m16, 2, 2, 2) // WK=2 (64 threads/TG), BN=16, M=9..16

// Register-Direct Interleaved SwiGLU (`lane ^ 2` pairs `gate` & `up` in registers with 0 shared memory!)
// Grid: `(ceil(9216 / (BN / 2)), 1, 1)`, ThreadsPerTG: `64`
#define DEFINE_REG_SWIGLU_MMA(NAME, WK_VAL, TN_VAL, TM_VAL) \
kernel void NAME( \
    device const float* x_in        [[buffer(0)]], \
    device const uint* weights      [[buffer(1)]], \
    device const half2* scales_bias [[buffer(2)]], \
    device float* y_out             [[buffer(3)]], \
    constant Q4GemmParams& p        [[buffer(4)]], \
    uint sgit                       [[simdgroup_index_in_threadgroup]], \
    uint lane                       [[thread_index_in_simdgroup]], \
    uint2 tg_pos                    [[threadgroup_position_in_grid]] \
) { \
    constexpr uint BN_VAL = TN_VAL * 8u; \
    const uint y_col = tg_pos.x * BN_VAL; \
    const uint out_dim = p.rows >> 1; \
    if (y_col >= p.rows) return; \
    float2 C[TN_VAL][TM_VAL]; \
    bool x_rows[TM_VAL][2]; \
    threadgroup float Ps[(WK_VAL - 1u) * TN_VAL * TM_VAL * 2u * 32u]; \
    q4g64_reg_mma_loop<WK_VAL, TN_VAL, TM_VAL>( \
        x_in, weights, scales_bias, p.rows, p.cols, p.num_tokens, \
        y_col, sgit, lane, C, x_rows, Ps \
    ); \
    if (sgit == 0u) { \
        const uint qid = lane >> 2; \
        const uint fm  = (qid & 4u) + ((lane >> 1) & 3u); \
        const uint fn  = (qid & 2u) * 2u + (lane & 1u) * 2u; \
        const bool is_gate = ((fm & 1u) == 0u); \
        for (uint mt = 0; mt < TM_VAL; ++mt) { \
            for (uint t = 0; t < TN_VAL; ++t) { \
                float up0 = simd_shuffle_xor(C[t][mt].x, 2); \
                float up1 = simd_shuffle_xor(C[t][mt].y, 2); \
                uint out_col = (y_col + 8u * t + fm) >> 1; \
                if (is_gate && out_col < out_dim) { \
                    if (x_rows[mt][0]) { \
                        y_out[(8u * mt + fn) * out_dim + out_col] = precise_silu(C[t][mt].x) * up0; \
                    } \
                    if (x_rows[mt][1]) { \
                        y_out[(8u * mt + fn + 1u) * out_dim + out_col] = precise_silu(C[t][mt].y) * up1; \
                    } \
                } \
            } \
        } \
    } \
}

DEFINE_REG_SWIGLU_MMA(q4g64_swiglu_mma_m8,  2, 2, 1) // WK=2 (64 threads/TG), BN=16 -> 8 SwiGLU cols/TG
DEFINE_REG_SWIGLU_MMA(q4g64_swiglu_mma_m16, 2, 2, 2) // WK=2 (64 threads/TG), BN=16 -> 8 SwiGLU cols/TG

// Register-Direct Active-Vocab / Full-248K LM Head Stage-1 (`M = 2..16`)
// Grid: `(ceil(active_vocab_size / BN), 1, 1)`, ThreadsPerTG: `64`
#define DEFINE_REG_LM_HEAD_MMA(NAME, WK_VAL, TN_VAL, TM_VAL) \
kernel void NAME( \
    device const float* x_norm          [[buffer(0)]], \
    device const uint* weights          [[buffer(1)]], \
    device const half2* scales_bias     [[buffer(2)]], \
    device const uint* active_token_ids [[buffer(3)]], \
    device float* block_max_vals        [[buffer(4)]], \
    device uint* block_max_toks         [[buffer(5)]], \
    device const ushort* seen_counts    [[buffer(6)]], \
    constant LmHeadParams& p            [[buffer(7)]], \
    uint sgit                           [[simdgroup_index_in_threadgroup]], \
    uint lane                           [[thread_index_in_simdgroup]], \
    uint tg_idx                         [[threadgroup_position_in_grid]] \
) { \
    constexpr uint BN_VAL = TN_VAL * 8u; \
    constexpr uint BM_VAL = TM_VAL * 8u; \
    const uint y_col = tg_idx * BN_VAL; \
    if (y_col >= p.active_vocab_size) return; \
    float2 C[TN_VAL][TM_VAL]; \
    bool x_rows[TM_VAL][2]; \
    threadgroup float Ps[(WK_VAL - 1u) * TN_VAL * TM_VAL * 2u * 32u]; \
    q4g64_reg_mma_loop<WK_VAL, TN_VAL, TM_VAL>( \
        x_norm, weights, scales_bias, p.active_vocab_size, p.cols, p.num_tokens, \
        y_col, sgit, lane, C, x_rows, Ps \
    ); \
    threadgroup float Out_lm[BM_VAL][BN_VAL]; \
    if (sgit == 0u) { \
        const uint qid = lane >> 2; \
        const uint fm  = (qid & 4u) + ((lane >> 1) & 3u); \
        const uint fn  = (qid & 2u) * 2u + (lane & 1u) * 2u; \
        for (uint mt = 0; mt < TM_VAL; ++mt) { \
            for (uint t = 0; t < TN_VAL; ++t) { \
                uint col_local = 8u * t + fm; \
                Out_lm[8u * mt + fn + 0u][col_local] = C[t][mt].x; \
                Out_lm[8u * mt + fn + 1u][col_local] = C[t][mt].y; \
            } \
        } \
    } \
    threadgroup_barrier(mem_flags::mem_threadgroup); \
    if (sgit == 0u && lane < BN_VAL) { \
        const uint row = y_col + lane; \
        const bool valid = (row < p.active_vocab_size); \
        const uint tok_id = valid ? ((p.identity_vocab != 0u) ? row : active_token_ids[row]) : 0u; \
        const uint M_lim = min(p.num_tokens, BM_VAL); \
        for (uint m = 0; m < M_lim; ++m) { \
            float v = valid ? apply_token_penalties(Out_lm[m][lane], tok_id, seen_counts, p) : -1e30f; \
            uint  t = tok_id; \
            for (ushort offset = (BN_VAL >> 1); offset > 0; offset >>= 1) { \
                float ov = simd_shuffle_down(v, offset); \
                uint  ot = simd_shuffle_down(t, offset); \
                if (ov > v || (ov == v && ot < t)) { v = ov; t = ot; } \
            } \
            if (lane == 0u) { \
                block_max_vals[m * p.num_tgs + tg_idx] = v; \
                block_max_toks[m * p.num_tgs + tg_idx] = t; \
            } \
        } \
    } \
}

DEFINE_REG_LM_HEAD_MMA(active_lm_head_mma_m8,  2, 2, 1) // WK=2 (64 threads/TG), BN=16, M=2..8
DEFINE_REG_LM_HEAD_MMA(active_lm_head_mma_m16, 2, 2, 2) // WK=2 (64 threads/TG), BN=16, M=9..16

// ============================================================================
// 4. Hybrid Coalesced-SRAM `X` + Register-Direct Weight Prefill MMA Kernels
//    (`BM = 32, BN = 64, BK = 128`, 2 independent simdgroups = 64 threads/TG, M > 16)
//    - All 64 threads load `X_sh[32][128]` via 100% coalesced `float4` row reads
//      into 8.5 KB SRAM (eliminating 8-row strided L1 cache thrashing at M=64..512!),
//      shared across BOTH simdgroups (`BN = 64` output rows per `X` load!).
//    - Each simdgroup (`sgit = 0, 1`) owns its own `32` output rows (`TN = 4`) across
//      the full K dimension: zero `W_sh` shared memory, zero split-K `Ps` merge!
// ============================================================================

inline void q4g64_hybrid_mma_prefill_tile32x64(
    device const float* x_in,
    device const uint* weights,
    device const half2* scales_bias,
    uint rows,
    uint cols,
    uint num_tokens,
    uint m_base,
    uint sg_y_col,
    uint tid,
    uint lane,
    thread float2 (&C)[4][4],
    thread bool (&x_rows)[4][2],
    threadgroup half* X_sh // [32 * 136] FP16 = 8,704 B (clamped to [-65504, 65504] for 2x FP16->FP32 hardware MMA!)
) {
    constexpr uint TN = 4u;
    constexpr uint TM = 4u;
    constexpr uint BK = 128u;
    constexpr uint X_STRIDE = 136u;

    const uint qid = lane >> 2;
    const uint fm  = (qid & 4u) + ((lane >> 1) & 3u);    // 0..7 (weight row in 8x8 tile)
    const uint fn  = (qid & 2u) * 2u + (lane & 1u) * 2u; // 0, 2, 4, 6 (token / K pair)

    const uint row_bytes  = cols >> 1;
    const uint row_scales = cols >> 6;

    device const uchar* wl_base = reinterpret_cast<device const uchar*>(weights) + (fn << 3);

    #pragma clang loop unroll(full)
    for (uint mt = 0; mt < TM; ++mt) {
        x_rows[mt][0] = (m_base + 8u * mt + fn + 0u) < num_tokens;
        x_rows[mt][1] = (m_base + 8u * mt + fn + 1u) < num_tokens;
        #pragma clang loop unroll(full)
        for (uint t = 0; t < TN; ++t) {
            C[t][mt] = float2(0.0f);
        }
    }

    bool valid_n[TN];
    #pragma clang loop unroll(full)
    for (uint t = 0; t < TN; ++t) {
        valid_n[t] = (sg_y_col + 8u * t + fm) < rows;
    }

    for (uint k = 0u; k < cols; k += BK) {
        // 64 threads cooperatively load 32 x 128 floats (`1,024` coalesced `float4` vectors!) into `X_sh`
        // Adjacent threads `tid & 31` read `32 * float4 = 512` contiguous bytes along the SAME token row!
        for (uint idx = tid; idx < 1024u; idx += 64u) {
            uint ml = idx >> 5;          // 0..31 token row
            uint kl = (idx & 31u) << 2;  // 0, 4, .., 124 contiguous K col
            uint gm = m_base + ml;
            float4 xv = (gm < num_tokens)
                ? clamp(*reinterpret_cast<device const float4*>(x_in + gm * cols + k + kl), float4(-65504.0f), float4(65504.0f))
                : float4(0.0f);
            *reinterpret_cast<threadgroup half4*>(X_sh + ml * X_STRIDE + kl) = half4(xv);
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        uint4 ws[TN];
        half2 sb[TN];
        #pragma clang loop unroll(full)
        for (uint t = 0; t < TN; ++t) {
            if (valid_n[t]) {
                uint r_abs = sg_y_col + 8u * t + fm;
                ws[t] = *reinterpret_cast<device const uint4*>(wl_base + r_abs * row_bytes + (k >> 1));
                sb[t] = scales_bias[r_abs * row_scales + (k >> 6) + (fn >> 2)];
            } else {
                ws[t] = uint4(0u);
                sb[t] = half2(0.0h);
            }
        }

        const uint x_col_base = (fm << 4);
        #pragma clang loop unroll(full)
        for (uint g = 0; g < 4u; ++g) {
            half2 a_h[TN][4];
            #pragma clang loop unroll(full)
            for (uint t = 0; t < TN; ++t) {
                uint lo = (g < 2u) ? ws[t].x : ws[t].y;
                uint hi = (g < 2u) ? ws[t].z : ws[t].w;
                uint q  = ((g & 1u) == 0u) ? ((lo & 0xffffu) | (hi << 16))
                                           : ((lo >> 16) | (hi & 0xffff0000u));
                half2 sc2(sb[t].x), bs2(sb[t].y);
                #pragma clang loop unroll(full)
                for (uint i = 0; i < 4u; ++i) {
                    uint p_nib = (q >> (4u * i)) & 0x000f000fu;
                    half2 v = as_type<half2>(p_nib | 0x64006400u) - half2(1024.0h);
                    a_h[t][i] = fma(v, sc2, bs2);
                }
            }

            const uint x_off = x_col_base + g * 4u;
            #pragma clang loop unroll(full)
            for (uint mt = 0; mt < TM; ++mt) {
                uint r0 = 8u * mt + fn + 0u;
                uint r1 = 8u * mt + fn + 1u;
                half4 x0 = *reinterpret_cast<threadgroup const half4*>(X_sh + r0 * X_STRIDE + x_off);
                half4 x1 = *reinterpret_cast<threadgroup const half4*>(X_sh + r1 * X_STRIDE + x_off);

                half2 b0(x0.x, x1.x);
                half2 b1(x0.y, x1.y);
                half2 b2(x0.z, x1.z);
                half2 b3(x0.w, x1.w);

                #pragma clang loop unroll(full)
                for (uint t = 0; t < TN; ++t) {
                    reg_mma_f16_f32(C[t][mt], a_h[t][0], b0);
                    reg_mma_f16_f32(C[t][mt], a_h[t][1], b1);
                    reg_mma_f16_f32(C[t][mt], a_h[t][2], b2);
                    reg_mma_f16_f32(C[t][mt], a_h[t][3], b3);
                }
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
}

// Grid: `(ceil(rows / 64), ceil(num_tokens / 32), 1)`, ThreadsPerTG: `64`
kernel void q4g64_gemm_simd_prefill(
    device const float* x_in        [[buffer(0)]],
    device const uint* weights      [[buffer(1)]],
    device const half2* scales_bias [[buffer(2)]],
    device float* y_out             [[buffer(3)]],
    constant Q4GemmParams& p        [[buffer(4)]],
    uint tid                        [[thread_index_in_threadgroup]],
    uint sgit                       [[simdgroup_index_in_threadgroup]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint2 tg_pos                    [[threadgroup_position_in_grid]]
) {
    const uint tg_y_col = tg_pos.x * 64u;
    const uint sg_y_col = tg_y_col + sgit * 32u;
    const uint m_base   = tg_pos.y * 32u;
    if (tg_y_col >= p.rows || m_base >= p.num_tokens) return;

    float2 C[4][4];
    bool x_rows[4][2];
    threadgroup half X_sh[32u * 136u];
    q4g64_hybrid_mma_prefill_tile32x64(
        x_in, weights, scales_bias, p.rows, p.cols, p.num_tokens,
        m_base, sg_y_col, tid, lane, C, x_rows, X_sh
    );

    if (sg_y_col >= p.rows) return;
    const uint qid = lane >> 2;
    const uint fm  = (qid & 4u) + ((lane >> 1) & 3u);
    const uint fn  = (qid & 2u) * 2u + (lane & 1u) * 2u;
    for (uint mt = 0; mt < 4u; ++mt) {
        if (x_rows[mt][0]) {
            uint m0 = m_base + 8u * mt + fn;
            for (uint t = 0; t < 4u; ++t) {
                uint col = sg_y_col + 8u * t + fm;
                if (col < p.rows) {
                    if (p.add_to_out != 0u) y_out[m0 * p.rows + col] += C[t][mt].x;
                    else                    y_out[m0 * p.rows + col]  = C[t][mt].x;
                }
            }
        }
        if (x_rows[mt][1]) {
            uint m1 = m_base + 8u * mt + fn + 1u;
            for (uint t = 0; t < 4u; ++t) {
                uint col = sg_y_col + 8u * t + fm;
                if (col < p.rows) {
                    if (p.add_to_out != 0u) y_out[m1 * p.rows + col] += C[t][mt].y;
                    else                    y_out[m1 * p.rows + col]  = C[t][mt].y;
                }
            }
        }
    }
}

// Grid: `(ceil(out_dim / 32), ceil(num_tokens / 32), 1)`, ThreadsPerTG: `64`
kernel void q4g64_swiglu_mma_m32(
    device const float* x_in        [[buffer(0)]],
    device const uint* weights      [[buffer(1)]],
    device const half2* scales_bias [[buffer(2)]],
    device float* y_out             [[buffer(3)]],
    constant Q4GemmParams& p        [[buffer(4)]],
    uint tid                        [[thread_index_in_threadgroup]],
    uint sgit                       [[simdgroup_index_in_threadgroup]],
    uint lane                       [[thread_index_in_simdgroup]],
    uint2 tg_pos                    [[threadgroup_position_in_grid]]
) {
    const uint tg_y_col = tg_pos.x * 64u;
    const uint sg_y_col = tg_y_col + sgit * 32u;
    const uint m_base   = tg_pos.y * 32u;
    const uint out_dim  = p.rows >> 1;
    if (tg_y_col >= p.rows || m_base >= p.num_tokens) return;

    float2 C[4][4];
    bool x_rows[4][2];
    threadgroup half X_sh[32u * 136u];
    q4g64_hybrid_mma_prefill_tile32x64(
        x_in, weights, scales_bias, p.rows, p.cols, p.num_tokens,
        m_base, sg_y_col, tid, lane, C, x_rows, X_sh
    );

    if (sg_y_col >= p.rows) return;
    const uint qid = lane >> 2;
    const uint fm  = (qid & 4u) + ((lane >> 1) & 3u);
    const uint fn  = (qid & 2u) * 2u + (lane & 1u) * 2u;
    const bool is_gate = ((fm & 1u) == 0u);
    for (uint mt = 0; mt < 4u; ++mt) {
        for (uint t = 0; t < 4u; ++t) {
            float up0 = simd_shuffle_xor(C[t][mt].x, 2);
            float up1 = simd_shuffle_xor(C[t][mt].y, 2);
            uint out_col = (sg_y_col + 8u * t + fm) >> 1;
            if (is_gate && out_col < out_dim) {
                if (x_rows[mt][0]) {
                    y_out[(m_base + 8u * mt + fn) * out_dim + out_col] = precise_silu(C[t][mt].x) * up0;
                }
                if (x_rows[mt][1]) {
                    y_out[(m_base + 8u * mt + fn + 1u) * out_dim + out_col] = precise_silu(C[t][mt].y) * up1;
                }
            }
        }
    }
}

kernel void active_lm_head_stage2(
    device float* block_max_vals       [[buffer(0)]],
    device const uint* block_max_toks  [[buffer(1)]],
    device uint* out_tokens            [[buffer(2)]], // Greedy: [0..15] Top-1, [16] Top-2; Sampling: [0..63] sorted Top-64!
    device float* out_logits           [[buffer(3)]],
    constant LmHeadParams& p           [[buffer(4)]],
    uint tid                           [[thread_index_in_threadgroup]],
    uint sgit                          [[simdgroup_index_in_threadgroup]],
    uint lane                          [[thread_index_in_simdgroup]],
    uint tg_m                          [[threadgroup_position_in_grid]]
) {
    if (tg_m >= p.num_tokens) return;
    const uint base = tg_m * p.num_tgs;
    const uint scan_tgs = (p.num_tokens == 1u) ? (p.num_tgs * 2u) : p.num_tgs;

    // Exact sorted Top-64 extraction path for Base-Model Sampling (`temperature > 0.0`, `num_tokens == 1`)!
    if (p.extract_topk64 != 0u && tg_m == 0u) {
        threadgroup float sg_v[8];
        threadgroup uint  sg_t[8];
        threadgroup uint  sg_i[8];
        const uint k_lim = min(64u, scan_tgs);

        for (uint it = 0u; it < k_lim; ++it) {
            float best_v = -1e30f;
            uint  best_t = 0u;
            uint  best_i = 0xFFFFFFFFu;

            for (uint i = tid; i < scan_tgs; i += 256u) {
                float v = block_max_vals[base + i];
                uint  t = block_max_toks[base + i];
                if (v > best_v || (v == best_v && t < best_t)) {
                    best_v = v;
                    best_t = t;
                    best_i = i;
                }
            }

            for (ushort offset = 16; offset > 0; offset >>= 1) {
                float ov = simd_shuffle_down(best_v, offset);
                uint  ot = simd_shuffle_down(best_t, offset);
                uint  oi = simd_shuffle_down(best_i, offset);
                if (ov > best_v || (ov == best_v && ot < best_t)) {
                    best_v = ov;
                    best_t = ot;
                    best_i = oi;
                }
            }

            if (lane == 0u) {
                sg_v[sgit] = best_v;
                sg_t[sgit] = best_t;
                sg_i[sgit] = best_i;
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);

            if (sgit == 0u && lane == 0u) {
                float wv = -1e30f;
                uint  wt = 0u;
                uint  wi = 0xFFFFFFFFu;
                for (uint s = 0u; s < 8u; ++s) {
                    float cv = sg_v[s];
                    uint  ct = sg_t[s];
                    uint  ci = sg_i[s];
                    if (cv > wv || (cv == wv && ct < wt)) {
                        wv = cv;
                        wt = ct;
                        wi = ci;
                    }
                }
                out_tokens[it] = wt;
                out_logits[it] = wv;
                if (wi != 0xFFFFFFFFu) {
                    block_max_vals[base + wi] = -1e30f;
                }
            }
            threadgroup_barrier(mem_flags::mem_device | mem_flags::mem_threadgroup);
        }
        return;
    }

    float best1_v = -1e30f, best2_v = -1e30f;
    uint  best1_t = 0u,     best2_t = 0u;

    for (uint i = tid; i < scan_tgs; i += 256) {
        float v = block_max_vals[base + i];
        uint  t = block_max_toks[base + i];
        if (v > best1_v || (v == best1_v && t < best1_t)) {
            if (t != best1_t) { best2_v = best1_v; best2_t = best1_t; }
            best1_v = v;
            best1_t = t;
        } else if (t != best1_t && (v > best2_v || (v == best2_v && t < best2_t))) {
            best2_v = v;
            best2_t = t;
        }
    }

    for (ushort offset = 16; offset > 0; offset >>= 1) {
        float ov1 = simd_shuffle_down(best1_v, offset);
        uint  ot1 = simd_shuffle_down(best1_t, offset);
        float ov2 = simd_shuffle_down(best2_v, offset);
        uint  ot2 = simd_shuffle_down(best2_t, offset);

        if (ov1 > best1_v || (ov1 == best1_v && ot1 < best1_t)) {
            if (ot1 != best1_t && (best1_v > best2_v || (best1_v == best2_v && best1_t < best2_t))) {
                best2_v = best1_v; best2_t = best1_t;
            }
            best1_v = ov1; best1_t = ot1;
        } else if (ot1 != best1_t && (ov1 > best2_v || (ov1 == best2_v && ot1 < best2_t))) {
            best2_v = ov1; best2_t = ot1;
        }
        if (ot2 != best1_t && (ov2 > best2_v || (ov2 == best2_v && ot2 < best2_t))) {
            best2_v = ov2; best2_t = ot2;
        }
    }

    threadgroup float sg_v1[8], sg_v2[8];
    threadgroup uint  sg_t1[8], sg_t2[8];
    if (lane == 0) {
        sg_v1[sgit] = best1_v; sg_t1[sgit] = best1_t;
        sg_v2[sgit] = best2_v; sg_t2[sgit] = best2_t;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sgit == 0 && lane == 0) {
        float v1 = -1e30f, v2 = -1e30f;
        uint  t1 = 0u,     t2 = 0u;
        for (uint s = 0; s < 8; ++s) {
            float ca = sg_v1[s]; uint ta = sg_t1[s];
            if (ca > v1 || (ca == v1 && ta < t1)) {
                if (ta != t1) { v2 = v1; t2 = t1; }
                v1 = ca; t1 = ta;
            } else if (ta != t1 && (ca > v2 || (ca == v2 && ta < t2))) {
                v2 = ca; t2 = ta;
            }
            float cb = sg_v2[s]; uint tb = sg_t2[s];
            if (tb != t1 && (cb > v2 || (cb == v2 && tb < t2))) {
                v2 = cb; t2 = tb;
            }
        }
        out_tokens[tg_m] = t1;
        out_logits[tg_m] = v1;
        if (tg_m == 0u) {
            out_tokens[16u] = t2;
            out_logits[16u] = v2;
        }
    }
}
