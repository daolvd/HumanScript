#include "common.h"

// ============================================================================
// Tiered SSD-Paged FlashAttention-4 + 8-Sub-Centroid Sparse Page Selector
// Parameterized via `num_q_heads`, `num_kv_heads`, `head_dim` (multiple of 32, <= 256),
// and `kv_page_bytes` / `kv_vq_off` / `kv_ks_off` / `kv_vs_off` from `ModelConfig`.
// ============================================================================

inline device uchar* resolve_kv_page_mut(
    device uchar* session_kv_buf,
    uint logical_page_id,
    uint base_frozen_pages,
    uint layer_slot,
    uint num_slots,
    uint kv_page_bytes
) {
    uint sess_page = logical_page_id - base_frozen_pages;
    return session_kv_buf + (ulong(sess_page) * ulong(num_slots) + ulong(layer_slot)) * ulong(kv_page_bytes);
}

inline device const uchar* resolve_kv_page_ro(
    device const uchar* base_kv_buf,
    device const uchar* session_kv_buf,
    uint logical_page_id,
    uint base_frozen_pages,
    uint layer_slot,
    uint num_slots,
    uint kv_page_bytes
) {
    if (logical_page_id < base_frozen_pages) {
        return base_kv_buf + (ulong(logical_page_id) * ulong(num_slots) + ulong(layer_slot)) * ulong(kv_page_bytes);
    } else {
        uint sess_page = logical_page_id - base_frozen_pages;
        return session_kv_buf + (ulong(sess_page) * ulong(num_slots) + ulong(layer_slot)) * ulong(kv_page_bytes);
    }
}

// ----------------------------------------------------------------------------
// 1. Fused Q/K RMSNorm + Split-Half RoPE + Gate Sigmoid + Paged Q8_0 KV Write
// Grid: (num_q_heads + num_kv_heads, M, 1), ThreadsPerTG: (32, 1, 1)
// ----------------------------------------------------------------------------
kernel void qkvg_norm_rope_paged_q8kv(
    device const float* qkvg_in          [[buffer(0)]], // [M, qkvg_stride]
    device const float* q_norm_w         [[buffer(1)]], // [head_dim]
    device const float* k_norm_w         [[buffer(2)]], // [head_dim]
    device const float* rope_inv_freq    [[buffer(3)]], // [rotary_half]
    device float* q_out                  [[buffer(4)]], // [M, num_q_heads, head_dim]
    device float* gate_sig_out           [[buffer(5)]], // [M, num_q_heads, head_dim]
    device uchar* session_kv_buf         [[buffer(6)]], // mutable sparse mmap session pool
    device uchar* branch_b_scratch_buf   [[buffer(7)]], // GPU-private [num_slots * kv_page_bytes]
    constant PagedQkvgPrepParams& p      [[buffer(8)]],
    device const uint4* rope_pos_3d      [[buffer(9)]], // [M] -> (t, h, w, 0) when p.use_mrope_3d != 0
    uint lane                            [[thread_index_in_simdgroup]],
    uint2 tg_pos                         [[threadgroup_position_in_grid]]
) {
    const uint head_slot = tg_pos.x;
    const uint m = tg_pos.y;
    const uint total_heads = p.num_q_heads + p.num_kv_heads;
    if (m >= p.num_tokens || head_slot >= total_heads) return;

    const uint D = p.head_dim;
    const uint num_groups = D >> 5; // D / 32 (<= 8 for D <= 256)
    const bool is_branch_b = (m >= p.branch_split);
    const int rope_pos_1d = (!is_branch_b)
        ? (int(p.start_pos + m) + p.rope_pos_delta)
        : (int(p.start_pos + p.branch_parent + 1u + (m - p.branch_split)) + p.rope_pos_delta);
    const uint4 pos3 = (p.use_mrope_3d != 0u) ? rope_pos_3d[m] : uint4(uint(rope_pos_1d));
    device const float* row = qkvg_in + m * p.qkvg_stride;

    if (head_slot < p.num_q_heads) {
        const uint hq = head_slot;
        device const float* q_raw = row + hq * (2u * D);
        device const float* g_raw = q_raw + D;

        float vals[8];
        float sum_sq = 0.0f;
        for (uint k = 0u; k < num_groups; ++k) {
            uint d = k * 32u + lane;
            float v = q_raw[d];
            vals[k] = v;
            sum_sq = fma(v, v, sum_sq);
            gate_sig_out[(m * p.num_q_heads + hq) * D + d] = 1.0f / (1.0f + precise::exp(-g_raw[d]));
        }
        float inv_rms = rsqrt(simd_sum(sum_sq) / float(D) + p.eps);
        for (uint k = 0u; k < num_groups; ++k) {
            uint d = k * 32u + lane;
            vals[k] = (vals[k] * inv_rms) * q_norm_w[d];
        }

        // Partial Split-Half RoPE over first `2 * rotary_half` dimensions
        const uint rot_groups = (p.rotary_half + 31u) >> 5;
        for (uint rg = 0u; rg < rot_groups; ++rg) {
            uint r_idx = rg * 32u + lane;
            if (r_idx < p.rotary_half) {
                uint d0 = r_idx;
                uint d1 = r_idx + p.rotary_half;
                uint k0 = d0 >> 5;
                uint k1 = d1 >> 5;
                float pos_f;
                if (p.use_mrope_3d != 0u) {
                    uint rem = r_idx % 3u;
                    if (rem == 1u && r_idx < p.mrope_h_limit) {
                        pos_f = float(pos3.y);
                    } else if (rem == 2u && r_idx < p.mrope_w_limit) {
                        pos_f = float(pos3.z);
                    } else {
                        pos_f = float(pos3.x);
                    }
                } else {
                    pos_f = float(rope_pos_1d);
                }
                float angle = pos_f * rope_inv_freq[r_idx];
                float c = precise::cos(angle);
                float s = precise::sin(angle);
                float x0 = vals[k0];
                float x1 = vals[k1];
                vals[k0] = x0 * c - x1 * s;
                vals[k1] = x1 * c + x0 * s;
            }
        }

        device float* dst_q = q_out + (m * p.num_q_heads + hq) * D;
        for (uint k = 0u; k < num_groups; ++k) {
            dst_q[k * 32u + lane] = vals[k];
        }
    } else {
        const uint hkv = head_slot - p.num_q_heads;
        const uint q_block_dim = p.num_q_heads * 2u * D;
        const uint kv_block_dim = p.num_kv_heads * D;
        device const float* k_raw = row + q_block_dim + hkv * D;
        device const float* v_raw = row + q_block_dim + kv_block_dim + hkv * D;

        float kv[8];
        float sum_sq = 0.0f;
        for (uint j = 0u; j < num_groups; ++j) {
            uint d = j * 32u + lane;
            float v = k_raw[d];
            kv[j] = v;
            sum_sq = fma(v, v, sum_sq);
        }
        float inv_rms = rsqrt(simd_sum(sum_sq) / float(D) + p.eps);
        for (uint j = 0u; j < num_groups; ++j) {
            uint d = j * 32u + lane;
            kv[j] = (kv[j] * inv_rms) * k_norm_w[d];
        }

        const uint rot_groups = (p.rotary_half + 31u) >> 5;
        for (uint rg = 0u; rg < rot_groups; ++rg) {
            uint r_idx = rg * 32u + lane;
            if (r_idx < p.rotary_half) {
                uint d0 = r_idx;
                uint d1 = r_idx + p.rotary_half;
                uint k0 = d0 >> 5;
                uint k1 = d1 >> 5;
                float pos_f;
                if (p.use_mrope_3d != 0u) {
                    uint rem = r_idx % 3u;
                    if (rem == 1u && r_idx < p.mrope_h_limit) {
                        pos_f = float(pos3.y);
                    } else if (rem == 2u && r_idx < p.mrope_w_limit) {
                        pos_f = float(pos3.z);
                    } else {
                        pos_f = float(pos3.x);
                    }
                } else {
                    pos_f = float(rope_pos_1d);
                }
                float angle = pos_f * rope_inv_freq[r_idx];
                float c = precise::cos(angle);
                float s = precise::sin(angle);
                float x0 = kv[k0];
                float x1 = kv[k1];
                kv[k0] = x0 * c - x1 * s;
                kv[k1] = x1 * c + x0 * s;
            }
        }

        device uchar* page_ptr;
        uint tok_in_page;
        if (!is_branch_b) {
            uint logical_pos = p.start_pos + m;
            uint logical_page = logical_pos >> 6;
            tok_in_page = logical_pos & 63u;
            page_ptr = resolve_kv_page_mut(
                session_kv_buf,
                logical_page,
                p.base_frozen_pages,
                p.layer_slot,
                p.num_slots,
                p.kv_page_bytes
            );
        } else {
            tok_in_page = m - p.branch_split;
            page_ptr = branch_b_scratch_buf + ulong(p.layer_slot) * ulong(p.kv_page_bytes);
        }

        const uint head_tok_idx = tok_in_page * p.num_kv_heads + hkv;
        device char* dst_kq  = (device char*)(page_ptr) + head_tok_idx * D;
        device char* dst_vq  = (device char*)(page_ptr + ulong(p.kv_vq_off)) + head_tok_idx * D;
        device float* dst_ks = (device float*)(page_ptr + ulong(p.kv_ks_off)) + head_tok_idx * num_groups;
        device float* dst_vs = (device float*)(page_ptr + ulong(p.kv_vs_off)) + head_tok_idx * num_groups;

        for (uint j = 0u; j < num_groups; ++j) {
            uint d = j * 32u + lane;
            float kval = kv[j];
            float kmax = simd_max(fabs(kval));
            float kscale = (kmax > 1e-12f) ? (kmax / 127.0f) : 0.0f;
            float kinv = (kmax > 1e-12f) ? (127.0f / kmax) : 0.0f;
            dst_kq[d] = char(clamp(rint(kval * kinv), -127.0f, 127.0f));
            if (lane == 0u) dst_ks[j] = kscale;

            float vval = v_raw[d];
            float vmax = simd_max(fabs(vval));
            float vscale = (vmax > 1e-12f) ? (vmax / 127.0f) : 0.0f;
            float vinv = (vmax > 1e-12f) ? (127.0f / vmax) : 0.0f;
            dst_vq[d] = char(clamp(rint(vval * vinv), -127.0f, 127.0f));
            if (lane == 0u) dst_vs[j] = vscale;
        }
    }
}

// ----------------------------------------------------------------------------
// 2. Commits `count` (`1..3`) winning Branch-B KV entries across all main GQA
// layers in a SINGLE dispatch.
// Grid: (num_kv_heads, count, num_gqa_layers), ThreadsPerTG: (head_dim, 1, 1)
// ----------------------------------------------------------------------------
kernel void fa4_commit_branch_b_paged_kv(
    device uchar* session_kv_buf            [[buffer(0)]],
    device const uchar* branch_b_scratch    [[buffer(1)]],
    device half* page_centroids             [[buffer(2)]],
    constant PagedBranchKvCopyParams& p     [[buffer(3)]],
    uint tid                                [[thread_index_in_threadgroup]], // d = 0..head_dim-1
    uint3 tg_pos                            [[threadgroup_position_in_grid]]
) {
    const uint hkv = tg_pos.x;
    const uint u = tg_pos.y;
    const uint layer_slot = tg_pos.z;
    const uint D = p.head_dim;
    const uint num_groups = D >> 5;
    if (hkv >= p.num_kv_heads || u >= p.count || layer_slot >= p.num_gqa_layers || tid >= D) return;

    const uint dst_pos = p.dst_start_pos + u;
    const uint dst_page = dst_pos >> 6;
    const uint dst_tok = dst_pos & 63u;

    device const uchar* src_page = branch_b_scratch + ulong(layer_slot) * ulong(p.kv_page_bytes);
    device uchar* dst_page_ptr = resolve_kv_page_mut(
        session_kv_buf,
        dst_page,
        p.base_frozen_pages,
        layer_slot,
        p.num_slots,
        p.kv_page_bytes
    );

    const uint src_ht = u * p.num_kv_heads + hkv;
    const uint dst_ht = dst_tok * p.num_kv_heads + hkv;

    device const char* src_kq  = (device const char*)(src_page) + src_ht * D;
    device const char* src_vq  = (device const char*)(src_page + ulong(p.kv_vq_off)) + src_ht * D;
    device const float* src_ks = (device const float*)(src_page + ulong(p.kv_ks_off)) + src_ht * num_groups;
    device const float* src_vs = (device const float*)(src_page + ulong(p.kv_vs_off)) + src_ht * num_groups;

    device char* dst_kq  = (device char*)(dst_page_ptr) + dst_ht * D;
    device char* dst_vq  = (device char*)(dst_page_ptr + ulong(p.kv_vq_off)) + dst_ht * D;
    device float* dst_ks = (device float*)(dst_page_ptr + ulong(p.kv_ks_off)) + dst_ht * num_groups;
    device float* dst_vs = (device float*)(dst_page_ptr + ulong(p.kv_vs_off)) + dst_ht * num_groups;

    dst_kq[tid] = src_kq[tid];
    dst_vq[tid] = src_vq[tid];
    if (tid < num_groups) {
        dst_ks[tid] = src_ks[tid];
        dst_vs[tid] = src_vs[tid];
    }

    // Recompute exact 8-token sub-centroid `sub = dst_tok >> 3` (`0..7`) when `u == p.count - 1`
    if (u + 1u == p.count) {
        uint sub = dst_tok >> 3;
        uint sub_start = sub * 8u;
        uint sub_end = min(sub_start + 8u, dst_tok + 1u);
        float c_sum = 0.0f;
        uint g_sc = tid >> 5;
        device const char* pkq = (device const char*)(dst_page_ptr);
        device const float* pks = (device const float*)(dst_page_ptr + ulong(p.kv_ks_off));
        for (uint tok = sub_start; tok < sub_end; ++tok) {
            uint ht = tok * p.num_kv_heads + hkv;
            c_sum += float(pkq[ht * D + tid]) * pks[ht * num_groups + g_sc];
        }
        float inv_cnt = 1.0f / float(max(sub_end - sub_start, 1u));
        ulong c_idx = (((ulong(dst_page) * ulong(p.num_slots) + ulong(layer_slot)) * 8ul + ulong(sub)) * ulong(p.num_kv_heads) + ulong(hkv)) * ulong(D) + ulong(tid);
        page_centroids[c_idx] = half(c_sum * inv_cnt);
    }
}

// ----------------------------------------------------------------------------
// 3. Builds 8 variance-free 8-token sub-centroids `half[8_sub, num_kv_heads, head_dim]`
// per 64-token `KvPage64` SSD page.
// Grid: (num_kv_heads, num_pages_touched, 1), ThreadsPerTG: (head_dim, 1, 1)
// ----------------------------------------------------------------------------
kernel void kv_build_page_minmax(
    device const uchar* base_kv_buf     [[buffer(0)]],
    device const uchar* session_kv_buf  [[buffer(1)]],
    device half* page_centroids         [[buffer(2)]],
    constant KvBoundBuildParams& p      [[buffer(3)]],
    uint d                              [[thread_index_in_threadgroup]], // 0..head_dim-1
    uint2 tg_pos                        [[threadgroup_position_in_grid]]
) {
    const uint hkv = tg_pos.x;
    const uint page_id = p.first_page + tg_pos.y;
    const uint D = p.head_dim;
    const uint num_groups = D >> 5;
    if (hkv >= p.num_kv_heads || tg_pos.y >= p.num_pages_touched || p.layer_slot >= p.num_slots || d >= D) return;

    const uint page_tok_start = page_id * 64u;
    if (page_tok_start >= p.valid_tokens_end) return;
    const uint tok_count = min(64u, p.valid_tokens_end - page_tok_start);

    device const uchar* page_ptr = resolve_kv_page_ro(
        base_kv_buf,
        session_kv_buf,
        page_id,
        p.base_frozen_pages,
        p.layer_slot,
        p.num_slots,
        p.kv_page_bytes
    );
    device const char* page_kq  = (device const char*)(page_ptr);
    device const float* page_ks = (device const float*)(page_ptr + ulong(p.kv_ks_off));
    const uint g = d >> 5;

    for (uint sub = 0u; sub < 8u; ++sub) {
        uint sub_start = sub * 8u;
        ulong c_idx = (((ulong(page_id) * ulong(p.num_slots) + ulong(p.layer_slot)) * 8ul + ulong(sub)) * ulong(p.num_kv_heads) + ulong(hkv)) * ulong(D) + ulong(d);
        if (sub_start >= tok_count) {
            page_centroids[c_idx] = half(0.0f);
            continue;
        }
        uint sub_end = min(sub_start + 8u, tok_count);
        float c_sum = 0.0f;
        for (uint tok = sub_start; tok < sub_end; ++tok) {
            uint ht = tok * p.num_kv_heads + hkv;
            c_sum += float(page_kq[ht * D + d]) * page_ks[ht * num_groups + g];
        }
        float inv_cnt = 1.0f / float(sub_end - sub_start);
        page_centroids[c_idx] = half(c_sum * inv_cnt);
    }
}

// ----------------------------------------------------------------------------
// 4A. Scores every cold page `page_id in [cold_start_page .. hot_start_page)`
// Grid: (num_cold_pages, 1, 1), ThreadsPerTG: (num_kv_heads * 32, 1, 1)
// ----------------------------------------------------------------------------
kernel void fa4_score_cold_pages(
    device const float* q_in            [[buffer(0)]], // [M, num_q_heads, head_dim]
    device const half* page_centroids   [[buffer(1)]],
    device float* page_scores           [[buffer(2)]], // [max_pages]
    constant KvPageScoreParams& p       [[buffer(3)]],
    uint sgit                           [[simdgroup_index_in_threadgroup]], // hkv
    uint lane                           [[thread_index_in_simdgroup]],      // 0..31
    uint tg_idx                         [[threadgroup_position_in_grid]]
) {
    const uint page_id = p.cold_start_page + tg_idx;
    if (page_id >= p.hot_start_page || sgit >= p.num_kv_heads) return;

    const uint hkv = sgit;
    const uint D = p.head_dim;
    const uint d_per_lane = D >> 5;
    const uint d_base = lane * d_per_lane;
    const uint gqa_ratio = max(p.num_q_heads / p.num_kv_heads, 1u);
    const uint b_len = max(p.branch_split, 1u);
    const uint num_probes = min(b_len, 16u);
    const float dim_w = (lane >= p.rotary_lanes) ? 1.0f : 0.25f;

    float kc[8][8];
    for (uint sub = 0u; sub < 8u; ++sub) {
        device const half* c_ptr =
            page_centroids + (((ulong(page_id) * ulong(p.num_slots) + ulong(p.layer_slot)) * 8ul + ulong(sub)) * ulong(p.num_kv_heads) + ulong(hkv)) * ulong(D) + ulong(d_base);
        for (uint i = 0u; i < d_per_lane; ++i) {
            kc[sub][i] = float(c_ptr[i]) * dim_w;
        }
    }

    float best_hkv = -1e30f;
    for (uint pr = 0u; pr < num_probes; ++pr) {
        uint m_tok = (b_len <= 16u)
            ? pr
            : ((pr * (b_len - 1u)) / (num_probes - 1u));
        for (uint g = 0u; g < gqa_ratio; ++g) {
            uint hq = hkv * gqa_ratio + g;
            device const float* q_ptr = q_in + (m_tok * p.num_q_heads + hq) * D + d_base;
            float qv[8];
            float q_sq = 0.0f;
            for (uint i = 0u; i < d_per_lane; ++i) {
                float v = q_ptr[i];
                qv[i] = v;
                q_sq = fma(v, v, q_sq);
            }
            float q_inv = rsqrt(simd_sum(q_sq) / float(D) + 1e-6f);
            for (uint sub = 0u; sub < 8u; ++sub) {
                float dot = 0.0f;
                for (uint i = 0u; i < d_per_lane; ++i) {
                    dot = fma(qv[i] * q_inv, kc[sub][i], dot);
                }
                float score = simd_sum(dot);
                best_hkv = max(best_hkv, score);
            }
        }
    }

    threadgroup float sg_best[16];
    if (lane == 0u) {
        sg_best[hkv] = best_hkv;
    }
    threadgroup_barrier(mem_flags::mem_threadgroup);

    if (sgit == 0u && lane == 0u) {
        float best_all = sg_best[0];
        for (uint k = 1u; k < p.num_kv_heads; ++k) {
            best_all = max(best_all, sg_best[k]);
        }
        page_scores[page_id] = best_all;
    }
}

// ----------------------------------------------------------------------------
// 4B. Selects `[Sink Pages + Top-K Cold Pages (sorted ascending) + Hot Window]`
// Grid: (1, 1, 1), ThreadsPerTG: (256, 1, 1)
// ----------------------------------------------------------------------------
kernel void fa4_select_topk_pages(
    device float* page_scores           [[buffer(0)]],
    device uint* active_pages_out       [[buffer(1)]],
    constant KvPageScoreParams& p       [[buffer(2)]],
    uint tid                            [[thread_index_in_threadgroup]],
    uint sgit                           [[simdgroup_index_in_threadgroup]],
    uint lane                           [[thread_index_in_simdgroup]]
) {
    const uint num_cold = (p.hot_start_page > p.cold_start_page)
        ? (p.hot_start_page - p.cold_start_page)
        : 0u;
    const uint k_sel = min(p.top_k, min(num_cold, 64u));
    const bool use_reg_cache = (num_cold <= 4096u);

    float loc_val[16];
    uint  loc_pid[16];
    uint  loc_cnt = 0u;
    if (use_reg_cache) {
        for (uint idx = tid; idx < num_cold; idx += 256u) {
            uint pid = p.cold_start_page + idx;
            loc_val[loc_cnt] = page_scores[pid];
            loc_pid[loc_cnt] = pid;
            loc_cnt += 1u;
        }
    }

    threadgroup float sg_val[8];
    threadgroup uint  sg_pid[8];
    threadgroup uint  picked[64];
    threadgroup uint  win_pid_sh;

    for (uint it = 0u; it < k_sel; ++it) {
        float my_best = -1e30f;
        uint  my_pid = 0xFFFFFFFFu;
        if (use_reg_cache) {
            for (uint c = 0u; c < loc_cnt; ++c) {
                if (loc_val[c] > my_best) {
                    my_best = loc_val[c];
                    my_pid = loc_pid[c];
                }
            }
        } else {
            for (uint idx = tid; idx < num_cold; idx += 256u) {
                uint pid = p.cold_start_page + idx;
                float v = page_scores[pid];
                if (v > my_best) {
                    my_best = v;
                    my_pid = pid;
                }
            }
        }

        for (ushort off = 16; off > 0; off >>= 1) {
            float ov = simd_shuffle_xor(my_best, off);
            uint  op = simd_shuffle_xor(my_pid, off);
            if (ov > my_best || (ov == my_best && op < my_pid)) {
                my_best = ov;
                my_pid = op;
            }
        }
        if (lane == 0u) {
            sg_val[sgit] = my_best;
            sg_pid[sgit] = my_pid;
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        if (tid == 0u) {
            float g_best = -1e30f;
            uint  g_pid = 0xFFFFFFFFu;
            for (uint w = 0u; w < 8u; ++w) {
                float v = sg_val[w];
                uint  id = sg_pid[w];
                if (v > g_best || (v == g_best && id < g_pid)) {
                    g_best = v;
                    g_pid = id;
                }
            }
            picked[it] = g_pid;
            win_pid_sh = g_pid;
            if (!use_reg_cache && g_pid != 0xFFFFFFFFu) {
                page_scores[g_pid] = -1e31f;
            }
        }
        threadgroup_barrier(mem_flags::mem_threadgroup);

        if (use_reg_cache) {
            uint winner = win_pid_sh;
            for (uint c = 0u; c < loc_cnt; ++c) {
                if (loc_pid[c] == winner) {
                    loc_val[c] = -1e31f;
                }
            }
        }
    }

    if (tid == 0u) {
        for (uint i = 1u; i < k_sel; ++i) {
            uint key = picked[i];
            int j = int(i) - 1;
            while (j >= 0 && picked[j] > key) {
                picked[j + 1] = picked[j];
                j -= 1;
            }
            picked[j + 1] = key;
        }

        uint out_i = 0u;
        uint sink_end = min(p.cold_start_page, p.total_pages);
        for (uint sp = 0u; sp < sink_end; ++sp) {
            active_pages_out[out_i++] = sp;
        }
        for (uint kp = 0u; kp < k_sel; ++kp) {
            if (picked[kp] != 0xFFFFFFFFu) {
                active_pages_out[out_i++] = picked[kp];
            }
        }
        uint hot_begin = max(p.hot_start_page, sink_end);
        for (uint hp = hot_begin; hp < p.total_pages; ++hp) {
            active_pages_out[out_i++] = hp;
        }
    }
}

// ----------------------------------------------------------------------------
// 5. Tiered Paged FlashAttention-4 Split-KV Kernel
// Grid: (num_kv_heads, M tokens, num_splits), ThreadsPerTG: (gqa_ratio * 32, 1, 1)
// ----------------------------------------------------------------------------
kernel void fa4_gqa_paged_kv(
    device const float* q_in                [[buffer(0)]], // [M, num_q_heads, head_dim]
    device const float* gate_sig_in         [[buffer(1)]], // [M, num_q_heads, head_dim]
    device const uchar* base_kv_buf         [[buffer(2)]],
    device const uchar* session_kv_buf      [[buffer(3)]],
    device const uchar* branch_b_scratch    [[buffer(4)]],
    device const uint* active_pages         [[buffer(5)]],
    device float* partial_o                 [[buffer(6)]], // [num_splits, M, num_q_heads, head_dim]
    device float2* partial_ml               [[buffer(7)]], // [num_splits, M, num_q_heads]
    device float* attn_out                  [[buffer(8)]], // [M, num_q_heads * head_dim]
    constant Fa4PagedParams& p              [[buffer(9)]],
    uint tid                                [[thread_index_in_threadgroup]],
    uint sgit                               [[simdgroup_index_in_threadgroup]],
    uint lane                               [[thread_index_in_simdgroup]],
    uint3 tg_pos                            [[threadgroup_position_in_grid]]
) {
    const uint hkv = tg_pos.x;
    const uint m = tg_pos.y;
    const uint split_idx = tg_pos.z;
    const uint gqa_ratio = max(p.num_q_heads / p.num_kv_heads, 1u);
    if (hkv >= p.num_kv_heads || m >= p.num_tokens || split_idx >= p.num_splits || sgit >= gqa_ratio) return;

    const uint D = p.head_dim;
    const uint num_groups = D >> 5;
    const uint d_per_lane = num_groups; // D / 32
    const uint tg_threads = gqa_ratio * 32u;
    const uint hq = hkv * gqa_ratio + sgit;
    const bool is_branch_b = (m >= p.branch_split);
    const uint prefix_len = is_branch_b
        ? (p.start_pos + p.branch_parent + 1u)
        : (p.start_pos + m + 1u);

    const uint page_chunk = (p.num_active_pages + p.num_splits - 1u) / p.num_splits;
    const uint ap_start = split_idx * page_chunk;
    const uint ap_end = min(ap_start + page_chunk, p.num_active_pages);

    const uint d_base = lane * d_per_lane;
    device const float* q_ptr = q_in + (m * p.num_q_heads + hq) * D + d_base;

    float q_reg[8];
    float o_acc[8];
    for (uint i = 0u; i < d_per_lane; ++i) {
        q_reg[i] = q_ptr[i] * p.scale_log2;
        o_acc[i] = 0.0f;
    }
    float m_anchor = -1e30f;
    float l_acc = 0.0f;

    threadgroup float k_sh[256];
    threadgroup float v_sh[256];

    for (uint ap = ap_start; ap < ap_end; ++ap) {
        const uint logical_page = active_pages[ap];
        const uint page_tok_base = logical_page * 64u;
        if (page_tok_base >= prefix_len) break;
        const uint tok_limit = min(64u, prefix_len - page_tok_base);

        device const uchar* page_ptr = resolve_kv_page_ro(
            base_kv_buf,
            session_kv_buf,
            logical_page,
            p.base_frozen_pages,
            p.layer_slot,
            p.num_slots,
            p.kv_page_bytes
        );
        device const char* page_kq  = (device const char*)(page_ptr);
        device const char* page_vq  = (device const char*)(page_ptr + ulong(p.kv_vq_off));
        device const float* page_ks = (device const float*)(page_ptr + ulong(p.kv_ks_off));
        device const float* page_vs = (device const float*)(page_ptr + ulong(p.kv_vs_off));

        for (uint tok = 0u; tok < tok_limit; ++tok) {
            const uint ht = tok * p.num_kv_heads + hkv;
            device const char* kq = page_kq + ht * D;
            device const char* vq = page_vq + ht * D;

            for (uint d = tid; d < D; d += tg_threads) {
                uint g_sc = d >> 5;
                k_sh[d] = float(kq[d]) * page_ks[ht * num_groups + g_sc];
                v_sh[d] = float(vq[d]) * page_vs[ht * num_groups + g_sc];
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);

            float dot = 0.0f;
            for (uint i = 0u; i < d_per_lane; ++i) {
                dot = fma(q_reg[i], k_sh[d_base + i], dot);
            }
            float score_log2 = simd_sum(dot);

            if (score_log2 > m_anchor + FA4_TAU_LOG2) {
                float alpha = (l_acc == 0.0f) ? 0.0f : fast_exp2_fma(m_anchor - score_log2);
                l_acc = l_acc * alpha + 1.0f;
                for (uint i = 0u; i < d_per_lane; ++i) {
                    o_acc[i] = fma(o_acc[i], alpha, v_sh[d_base + i]);
                }
                m_anchor = score_log2;
            } else {
                float p_weight = fast_exp2_fma(score_log2 - m_anchor);
                l_acc += p_weight;
                for (uint i = 0u; i < d_per_lane; ++i) {
                    o_acc[i] = fma(p_weight, v_sh[d_base + i], o_acc[i]);
                }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
        }
    }

    if (is_branch_b && split_idx == 0u) {
        const uint b_len = (m - p.branch_split) + 1u;
        device const uchar* b_page = branch_b_scratch + ulong(p.layer_slot) * ulong(p.kv_page_bytes);
        device const char* b_kq  = (device const char*)(b_page);
        device const char* b_vq  = (device const char*)(b_page + ulong(p.kv_vq_off));
        device const float* b_ks = (device const float*)(b_page + ulong(p.kv_ks_off));
        device const float* b_vs = (device const float*)(b_page + ulong(p.kv_vs_off));

        for (uint bu = 0u; bu < b_len; ++bu) {
            const uint ht = bu * p.num_kv_heads + hkv;
            device const char* kq = b_kq + ht * D;
            device const char* vq = b_vq + ht * D;

            for (uint d = tid; d < D; d += tg_threads) {
                uint g_sc = d >> 5;
                k_sh[d] = float(kq[d]) * b_ks[ht * num_groups + g_sc];
                v_sh[d] = float(vq[d]) * b_vs[ht * num_groups + g_sc];
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);

            float dot = 0.0f;
            for (uint i = 0u; i < d_per_lane; ++i) {
                dot = fma(q_reg[i], k_sh[d_base + i], dot);
            }
            float score_log2 = simd_sum(dot);

            if (score_log2 > m_anchor + FA4_TAU_LOG2) {
                float alpha = (l_acc == 0.0f) ? 0.0f : fast_exp2_fma(m_anchor - score_log2);
                l_acc = l_acc * alpha + 1.0f;
                for (uint i = 0u; i < d_per_lane; ++i) {
                    o_acc[i] = fma(o_acc[i], alpha, v_sh[d_base + i]);
                }
                m_anchor = score_log2;
            } else {
                float p_weight = fast_exp2_fma(score_log2 - m_anchor);
                l_acc += p_weight;
                for (uint i = 0u; i < d_per_lane; ++i) {
                    o_acc[i] = fma(p_weight, v_sh[d_base + i], o_acc[i]);
                }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
        }
    }

    if (p.num_splits == 1u) {
        float inv_l = (l_acc > 0.0f) ? (1.0f / l_acc) : 0.0f;
        device const float* g_ptr = gate_sig_in + (m * p.num_q_heads + hq) * D + d_base;
        device float* out_ptr = attn_out + (m * p.num_q_heads + hq) * D + d_base;
        for (uint i = 0u; i < d_per_lane; ++i) {
            out_ptr[i] = (o_acc[i] * inv_l) * g_ptr[i];
        }
    } else {
        const uint slot = (split_idx * p.num_tokens + m) * p.num_q_heads + hq;
        device float* po = partial_o + slot * D + d_base;
        for (uint i = 0u; i < d_per_lane; ++i) {
            po[i] = o_acc[i];
        }
        if (lane == 0u) {
            partial_ml[slot] = float2(m_anchor, l_acc);
        }
    }
}

// ----------------------------------------------------------------------------
// 5B. Combines `num_splits` partial FA4 accumulators & fuses `* sigmoid(gate)`
// Grid: (num_q_heads, M tokens, 1), ThreadsPerTG: (32, 1, 1)
// ----------------------------------------------------------------------------
kernel void fa4_gqa_reduce_splits(
    device const float* partial_o    [[buffer(0)]],
    device const float2* partial_ml  [[buffer(1)]],
    device const float* gate_sig_in  [[buffer(2)]],
    device float* attn_out           [[buffer(3)]],
    constant Fa4PagedParams& p       [[buffer(4)]],
    uint lane                        [[thread_index_in_simdgroup]],
    uint2 tg_pos                     [[threadgroup_position_in_grid]]
) {
    const uint hq = tg_pos.x;
    const uint m = tg_pos.y;
    if (hq >= p.num_q_heads || m >= p.num_tokens) return;

    const uint D = p.head_dim;
    const uint d_per_lane = D >> 5;
    const uint d_base = lane * d_per_lane;

    float m_max = -1e30f;
    for (uint s = 0u; s < p.num_splits; ++s) {
        float2 ml = partial_ml[(s * p.num_tokens + m) * p.num_q_heads + hq];
        if (ml.y > 0.0f) {
            m_max = max(m_max, ml.x);
        }
    }

    float o_sum[8] = {0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f};
    float l_sum = 0.0f;

    for (uint s = 0u; s < p.num_splits; ++s) {
        uint slot = (s * p.num_tokens + m) * p.num_q_heads + hq;
        float2 ml = partial_ml[slot];
        if (ml.y <= 0.0f) continue;
        float w = fast_exp2_fma(ml.x - m_max);
        l_sum += ml.y * w;
        device const float* po = partial_o + slot * D + d_base;
        for (uint i = 0u; i < d_per_lane; ++i) {
            o_sum[i] = fma(po[i], w, o_sum[i]);
        }
    }

    float inv_l = (l_sum > 0.0f) ? (1.0f / l_sum) : 0.0f;
    device const float* g_ptr = gate_sig_in + (m * p.num_q_heads + hq) * D + d_base;
    device float* out_ptr = attn_out + (m * p.num_q_heads + hq) * D + d_base;
    for (uint i = 0u; i < d_per_lane; ++i) {
        out_ptr[i] = (o_sum[i] * inv_l) * g_ptr[i];
    }
}

// ----------------------------------------------------------------------------
// 6. Q-Tiled Long-Context Prefill FlashAttention-4 (`BQ = 8` queries x `gqa_ratio` heads)
// Grid: (num_kv_heads, ceil(M / 8), 1), ThreadsPerTG: (gqa_ratio * 2 * 32, 1, 1)
// ----------------------------------------------------------------------------
kernel void fa4_gqa_paged_prefill_bq8(
    device const float* q_in                [[buffer(0)]],
    device const float* gate_sig_in         [[buffer(1)]],
    device const uchar* base_kv_buf         [[buffer(2)]],
    device const uchar* session_kv_buf      [[buffer(3)]],
    device const uint* active_pages         [[buffer(4)]],
    device float* attn_out                  [[buffer(5)]],
    constant Fa4PagedParams& p              [[buffer(6)]],
    uint tid                                [[thread_index_in_threadgroup]],
    uint sgit                               [[simdgroup_index_in_threadgroup]],
    uint lane                               [[thread_index_in_simdgroup]],
    uint2 tg_pos                            [[threadgroup_position_in_grid]]
) {
    const uint hkv = tg_pos.x;
    const uint m_blk_base = tg_pos.y * 8u;
    const uint gqa_ratio = max(p.num_q_heads / p.num_kv_heads, 1u);
    const uint total_sgs = gqa_ratio * 2u;
    if (hkv >= p.num_kv_heads || m_blk_base >= p.num_tokens || sgit >= total_sgs) return;

    const uint D = p.head_dim;
    const uint num_groups = D >> 5;
    const uint d_per_lane = num_groups;
    const uint tg_threads = total_sgs * 32u;
    const uint gqa_g = sgit % gqa_ratio;
    const uint q_half = sgit / gqa_ratio;
    const uint hq = hkv * gqa_ratio + gqa_g;
    const uint m_sub_base = m_blk_base + q_half * 4u;
    const uint d_base = lane * d_per_lane;

    const uint blk_max_m = min(p.num_tokens, m_blk_base + 8u) - 1u;
    const uint max_prefix_len = p.start_pos + blk_max_m + 1u;

    float q_reg[4][8];
    float o_acc[4][8];
    float m_anchor[4];
    float l_acc[4];
    uint  q_pos[4];
    bool  q_valid[4];

    for (uint q = 0u; q < 4u; ++q) {
        uint m_idx = m_sub_base + q;
        q_valid[q] = (m_idx < p.num_tokens);
        q_pos[q] = p.start_pos + m_idx;
        m_anchor[q] = -1e30f;
        l_acc[q] = 0.0f;
        for (uint i = 0u; i < d_per_lane; ++i) {
            o_acc[q][i] = 0.0f;
            q_reg[q][i] = q_valid[q]
                ? (q_in[(m_idx * p.num_q_heads + hq) * D + d_base + i] * p.scale_log2)
                : 0.0f;
        }
    }

    threadgroup float k_sh[256];
    threadgroup float v_sh[256];

    for (uint ap = 0u; ap < p.num_active_pages; ++ap) {
        const uint logical_page = active_pages[ap];
        const uint page_tok_base = logical_page * 64u;
        if (page_tok_base >= max_prefix_len) break;
        const uint tok_limit = min(64u, max_prefix_len - page_tok_base);

        device const uchar* page_ptr = resolve_kv_page_ro(
            base_kv_buf,
            session_kv_buf,
            logical_page,
            p.base_frozen_pages,
            p.layer_slot,
            p.num_slots,
            p.kv_page_bytes
        );
        device const char* page_kq  = (device const char*)(page_ptr);
        device const char* page_vq  = (device const char*)(page_ptr + ulong(p.kv_vq_off));
        device const float* page_ks = (device const float*)(page_ptr + ulong(p.kv_ks_off));
        device const float* page_vs = (device const float*)(page_ptr + ulong(p.kv_vs_off));

        for (uint tok = 0u; tok < tok_limit; ++tok) {
            const uint abs_t = page_tok_base + tok;
            const uint ht = tok * p.num_kv_heads + hkv;

            for (uint d = tid; d < D; d += tg_threads) {
                uint g_sc = d >> 5;
                k_sh[d] = float(page_kq[ht * D + d]) * page_ks[ht * num_groups + g_sc];
                v_sh[d] = float(page_vq[ht * D + d]) * page_vs[ht * num_groups + g_sc];
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);

            float kv_loc[8];
            float vv_loc[8];
            for (uint i = 0u; i < d_per_lane; ++i) {
                kv_loc[i] = k_sh[d_base + i];
                vv_loc[i] = v_sh[d_base + i];
            }

            for (uint q = 0u; q < 4u; ++q) {
                if (q_valid[q] && abs_t <= q_pos[q]) {
                    float dot = 0.0f;
                    for (uint i = 0u; i < d_per_lane; ++i) {
                        dot = fma(q_reg[q][i], kv_loc[i], dot);
                    }
                    float score_log2 = simd_sum(dot);
                    if (score_log2 > m_anchor[q] + FA4_TAU_LOG2) {
                        float alpha = (l_acc[q] == 0.0f) ? 0.0f : fast_exp2_fma(m_anchor[q] - score_log2);
                        l_acc[q] = l_acc[q] * alpha + 1.0f;
                        for (uint i = 0u; i < d_per_lane; ++i) {
                            o_acc[q][i] = fma(o_acc[q][i], alpha, vv_loc[i]);
                        }
                        m_anchor[q] = score_log2;
                    } else {
                        float p_weight = fast_exp2_fma(score_log2 - m_anchor[q]);
                        l_acc[q] += p_weight;
                        for (uint i = 0u; i < d_per_lane; ++i) {
                            o_acc[q][i] = fma(p_weight, vv_loc[i], o_acc[q][i]);
                        }
                    }
                }
            }
            threadgroup_barrier(mem_flags::mem_threadgroup);
        }
    }

    for (uint q = 0u; q < 4u; ++q) {
        if (!q_valid[q]) continue;
        uint m_idx = m_sub_base + q;
        float inv_l = (l_acc[q] > 0.0f) ? (1.0f / l_acc[q]) : 0.0f;
        device const float* g_ptr = gate_sig_in + (m_idx * p.num_q_heads + hq) * D + d_base;
        device float* out_ptr = attn_out + (m_idx * p.num_q_heads + hq) * D + d_base;
        for (uint i = 0u; i < d_per_lane; ++i) {
            out_ptr[i] = (o_acc[q][i] * inv_l) * g_ptr[i];
        }
    }
}
