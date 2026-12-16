//! ARM64 NEON (`core::arch::aarch64`) vector kernels for Apple Silicon CPU:
//! - Fast BF16 -> F32 and BF16 -> Interleaved F16x2 `(scale, bias)` packing
//! - Zero-GPU-RAM 4-bit Group-64 Input Embedding Row Dequantization (`dequant_q4g64_row_to_f32_neon`)
//! - Fast Affine 4-bit Group-64 Vector Quantizer (`quantize_f32_row_to_q4g64_neon`, used for MTP fc & LoRA fusion)
//! - Fast NEON FP32 Dot Product (`dot_f32_neon`)

use core::arch::aarch64::*;
use half::f16;

/// Converts `bf16` (`u16` bits) slice to `f32` using 8-wide ARM64 NEON vector shifts (`vshll_n_u16`).
pub fn bf16_to_f32_neon(src_bf16: &[u16], dst_f32: &mut [f32]) {
    assert_eq!(src_bf16.len(), dst_f32.len());
    let n = src_bf16.len();
    let mut i = 0;
    unsafe {
        let s_ptr = src_bf16.as_ptr();
        let d_ptr = dst_f32.as_mut_ptr();
        while i + 8 <= n {
            let b = vld1q_u16(s_ptr.add(i));
            let lo_u32 = vshll_n_u16(vget_low_u16(b), 16);
            let hi_u32 = vshll_h_u16(b);
            vst1q_f32(d_ptr.add(i), vreinterpretq_f32_u32(lo_u32));
            vst1q_f32(d_ptr.add(i + 4), vreinterpretq_f32_u32(hi_u32));
            i += 8;
        }
    }
    while i < n {
        dst_f32[i] = f32::from_bits((src_bf16[i] as u32) << 16);
        i += 1;
    }
}

#[inline(always)]
unsafe fn vshll_h_u16(v: uint16x8_t) -> uint32x4_t {
    unsafe { vshll_n_u16(vget_high_u16(v), 16) }
}

/// Converts `bf16` slice to `f32` while adding `offset` (e.g. `+1.0` for raw Qwen3.5 RMSNorm weights).
pub fn bf16_to_f32_offset_neon(src_bf16: &[u16], offset: f32, dst_f32: &mut [f32]) {
    bf16_to_f32_neon(src_bf16, dst_f32);
    if offset == 0.0 {
        return;
    }
    let n = dst_f32.len();
    let mut i = 0;
    unsafe {
        let off_v = vdupq_n_f32(offset);
        let ptr = dst_f32.as_mut_ptr();
        while i + 4 <= n {
            let v = vld1q_f32(ptr.add(i));
            vst1q_f32(ptr.add(i), vaddq_f32(v, off_v));
            i += 4;
        }
    }
    while i < n {
        dst_f32[i] += offset;
        i += 1;
    }
}

/// Interleaves `scales` (`bf16`) and `biases` (`bf16`) into `[f16; 2]` (`u16` pairs: `[scale_f16, bias_f16]`)
/// using ARM64 hardware FP32->FP16 conversion (`f16::from_f32` lowers to `fcvt h, s` on `aarch64`).
pub fn pack_bf16_scales_biases_to_f16x2_neon(
    scales_bf16: &[u16],
    biases_bf16: &[u16],
    dst_f16_pairs: &mut [u16],
) {
    assert_eq!(scales_bf16.len(), biases_bf16.len());
    assert_eq!(dst_f16_pairs.len(), scales_bf16.len() * 2);
    let n = scales_bf16.len();
    let mut s_f32 = [0.0f32; 64];
    let mut b_f32 = [0.0f32; 64];
    let mut base = 0;
    while base < n {
        let chunk = (n - base).min(64);
        bf16_to_f32_neon(&scales_bf16[base..base + chunk], &mut s_f32[..chunk]);
        bf16_to_f32_neon(&biases_bf16[base..base + chunk], &mut b_f32[..chunk]);
        for k in 0..chunk {
            dst_f16_pairs[(base + k) * 2] = f16::from_f32(s_f32[k]).to_bits();
            dst_f16_pairs[(base + k) * 2 + 1] = f16::from_f32(b_f32[k]).to_bits();
        }
        base += chunk;
    }
}

#[inline(always)]
unsafe fn unpack_u8x16_to_f32_neon(
    q16: uint8x16_t,
    v_scale: float32x4_t,
    v_bias: float32x4_t,
    out_ptr: *mut f32,
) {
    unsafe {
        let lo8 = vmovl_u8(vget_low_u8(q16));
        let hi8 = vmovl_u8(vget_high_u8(q16));

        let q0 = vcvtq_f32_u32(vmovl_u16(vget_low_u16(lo8)));
        let q1 = vcvtq_f32_u32(vmovl_u16(vget_high_u16(lo8)));
        let q2 = vcvtq_f32_u32(vmovl_u16(vget_low_u16(hi8)));
        let q3 = vcvtq_f32_u32(vmovl_u16(vget_high_u16(hi8)));

        vst1q_f32(out_ptr, vfmaq_f32(v_bias, q0, v_scale));
        vst1q_f32(out_ptr.add(4), vfmaq_f32(v_bias, q1, v_scale));
        vst1q_f32(out_ptr.add(8), vfmaq_f32(v_bias, q2, v_scale));
        vst1q_f32(out_ptr.add(12), vfmaq_f32(v_bias, q3, v_scale));
    }
}

/// Dequantizes ONE row (`cols` elements, multiple of 64) from 4-bit affine group-64
/// (`weights_u32`: `cols / 8` words, `sb_f16x2`: `(cols / 64) * 2` `u16`s) directly into `f32`
/// using ARM64 NEON vector nibble unpack (`vzip1q_u8`/`vzip2q_u8`) + FMA (`vfmaq_f32`)!
pub fn dequant_q4g64_row_to_f32_neon(weights_u32: &[u32], sb_f16x2: &[u16], dst_f32: &mut [f32]) {
    let cols = dst_f32.len();
    debug_assert_eq!(cols % 64, 0);
    debug_assert_eq!(weights_u32.len(), cols / 8);
    debug_assert_eq!(sb_f16x2.len(), (cols / 64) * 2);

    let groups = cols / 64;
    unsafe {
        let mask_lo = vdupq_n_u8(0x0F);
        let w_bytes = weights_u32.as_ptr().cast::<u8>();
        let out_base_ptr = dst_f32.as_mut_ptr();
        for g in 0..groups {
            let scale = f16::from_bits(*sb_f16x2.get_unchecked(g * 2)).to_f32();
            let bias = f16::from_bits(*sb_f16x2.get_unchecked(g * 2 + 1)).to_f32();
            let v_scale = vdupq_n_f32(scale);
            let v_bias = vdupq_n_f32(bias);

            for half_grp in 0..2 {
                let raw16 = vld1q_u8(w_bytes.add(g * 32 + half_grp * 16));
                let even = vandq_u8(raw16, mask_lo);
                let odd = vshrq_n_u8(raw16, 4);
                let first16 = vzip1q_u8(even, odd);
                let second16 = vzip2q_u8(even, odd);

                let out_off = g * 64 + half_grp * 32;
                unpack_u8x16_to_f32_neon(first16, v_scale, v_bias, out_base_ptr.add(out_off));
                unpack_u8x16_to_f32_neon(second16, v_scale, v_bias, out_base_ptr.add(out_off + 16));
            }
        }
    }
}

/// Quantizes an `f32` row (`cols` multiple of 64) into affine 4-bit group-64 (`weights_u32`, `sb_f16x2`)
/// using ARM64 NEON min/max vector reductions (`vminvq_f32`, `vmaxvq_f32`).
pub fn quantize_f32_row_to_q4g64_neon(
    src_f32: &[f32],
    dst_weights_u32: &mut [u32],
    dst_sb_f16x2: &mut [u16],
) {
    let cols = src_f32.len();
    assert_eq!(cols % 64, 0);
    assert_eq!(dst_weights_u32.len(), cols / 8);
    assert_eq!(dst_sb_f16x2.len(), (cols / 64) * 2);

    let groups = cols / 64;
    for g in 0..groups {
        let grp = &src_f32[g * 64..(g + 1) * 64];
        let (min_v, max_v) = unsafe {
            let mut vmin = vld1q_f32(grp.as_ptr());
            let mut vmax = vmin;
            let mut k = 4;
            while k < 64 {
                let v = vld1q_f32(grp.as_ptr().add(k));
                vmin = vminq_f32(vmin, v);
                vmax = vmaxq_f32(vmax, v);
                k += 4;
            }
            (vminvq_f32(vmin), vmaxvq_f32(vmax))
        };
        let scale_f = if (max_v - min_v).abs() < 1e-12 {
            0.0
        } else {
            (max_v - min_v) / 15.0
        };
        let scale_h = f16::from_f32(scale_f);
        let bias_h = f16::from_f32(min_v);
        let eff_scale = scale_h.to_f32();
        let eff_bias = bias_h.to_f32();
        let inv_scale = if eff_scale > 0.0 { 1.0 / eff_scale } else { 0.0 };

        dst_sb_f16x2[g * 2] = scale_h.to_bits();
        dst_sb_f16x2[g * 2 + 1] = bias_h.to_bits();

        for w_idx in 0..8 {
            let mut word = 0u32;
            let base = w_idx * 8;
            for nib in 0..8 {
                let x = grp[base + nib];
                let q = ((x - eff_bias) * inv_scale).round().clamp(0.0, 15.0) as u32;
                word |= q << (4 * nib);
            }
            dst_weights_u32[g * 8 + w_idx] = word;
        }
    }
}

/// Fast ARM64 NEON dot product (`sum_i a[i] * b[i]`), used in offline LoRA rank-R fusion (`B[row] . A[col]`).
#[inline]
pub fn dot_f32_neon(a: &[f32], b: &[f32]) -> f32 {
    debug_assert_eq!(a.len(), b.len());
    let n = a.len();
    let mut i = 0;
    let mut sum = unsafe {
        let mut acc0 = vdupq_n_f32(0.0);
        let mut acc1 = vdupq_n_f32(0.0);
        while i + 8 <= n {
            let va0 = vld1q_f32(a.as_ptr().add(i));
            let vb0 = vld1q_f32(b.as_ptr().add(i));
            let va1 = vld1q_f32(a.as_ptr().add(i + 4));
            let vb1 = vld1q_f32(b.as_ptr().add(i + 4));
            acc0 = vfmaq_f32(acc0, va0, vb0);
            acc1 = vfmaq_f32(acc1, va1, vb1);
            i += 8;
        }
        vaddvq_f32(vaddq_f32(acc0, acc1))
    };
    while i < n {
        sum += a[i] * b[i];
        i += 1;
    }
    sum
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dequant_q4g64_neon_matches_scalar_reference() {
        let cols = 256;
        let mut weights = vec![0u32; cols / 8];
        for (i, w) in weights.iter_mut().enumerate() {
            // Distinct non-symmetric nibbles across every lane
            *w = 0x1234_5678u32.wrapping_add((i as u32).wrapping_mul(0x0102_0304));
        }
        let sb_pairs = [
            f16::from_f32(0.125).to_bits(),
            f16::from_f32(-0.75).to_bits(),
            f16::from_f32(0.03125).to_bits(),
            f16::from_f32(0.5).to_bits(),
            f16::from_f32(0.25).to_bits(),
            f16::from_f32(-1.25).to_bits(),
            f16::from_f32(0.0625).to_bits(),
            f16::from_f32(0.0).to_bits(),
        ];

        let mut neon_out = vec![0.0f32; cols];
        dequant_q4g64_row_to_f32_neon(&weights, &sb_pairs, &mut neon_out);

        for g in 0..(cols / 64) {
            let scale = f16::from_bits(sb_pairs[g * 2]).to_f32();
            let bias = f16::from_bits(sb_pairs[g * 2 + 1]).to_f32();
            for w_idx in 0..8 {
                let word = weights[g * 8 + w_idx];
                for nib in 0..8 {
                    let idx = g * 64 + w_idx * 8 + nib;
                    let q = ((word >> (4 * nib)) & 0xF) as f32;
                    let expected = q.mul_add(scale, bias);
                    assert!(
                        (neon_out[idx] - expected).abs() <= 1e-6,
                        "mismatch at idx={idx}: got {} expected {expected}",
                        neon_out[idx]
                    );
                }
            }
        }
    }
}
