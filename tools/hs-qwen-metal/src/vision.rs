//! Sequential-Streaming FP16 Vision Tower (`Qwen3.5-VL` / `Sandflow Dust`) on Apple Metal.
//!
//! Architecture:
//! - Streams each 16KB-page-aligned ViT block (`~29 MiB`) ONE AT A TIME via zero-copy UMA
//!   `newBufferWithBytesNoCopy`, commits all 8 kernels of that block in ONE `MTLCommandBuffer`,
//!   then immediately evicts the block from OS page cache via `madvise(MADV_DONTNEED)`.
//! - Peak vision weight RAM during image prefill: `~30 MiB` per block (`~84 MiB` during merger).
//! - Steady-state vision weight RAM during text decode: **`0 MiB`**!

use crate::format::{VisionConfig, VisionManifest};
use crate::layer_ring::madvise_range;
use crate::metal::{CommandQueue, ComputePipeline, MetalDevice, MetalLibrary, MtlSize};
use anyhow::{Context, Result, ensure};
use image::{GenericImageView, imageops::FilterType};
use memmap2::Mmap;
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

#[repr(C)]
#[derive(Clone, Copy)]
struct VisionLnParams {
    dim: u32,
    num_tokens: u32,
    eps: f32,
    pad0: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VisionPosParams {
    dim: u32,
    num_tokens: u32,
    pad0: u32,
    pad1: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VisionGemmParams {
    m: u32,
    n: u32,
    k: u32,
    act_mode: u32,     // 0=none, 1=gelu_pytorch_tanh, 2=gelu_exact
    add_residual: u32, // 0=overwrite, 1=add
    pad0: u32,
    pad1: u32,
    pad2: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VisionRopeParams {
    num_tokens: u32,
    num_heads: u32,
    head_dim: u32,
    pad0: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
struct VisionAttnParams {
    num_tokens: u32,
    num_heads: u32,
    head_dim: u32,
    scale: f32,
}

pub struct PreprocessedImage {
    pub grid_h: usize,
    pub grid_w: usize,
    pub llm_grid_h: usize,
    pub llm_grid_w: usize,
    pub num_patches: usize,
    pub num_merged: usize,
    /// `[num_patches, in_c * tp * ps * ps]` FP32 in canonical `[c, t, h, w]` layout
    pub patches_f32: Vec<f32>,
    /// `[num_patches * 4]` u32 indices into `pos_embed`
    pub interp_idx: Vec<u32>,
    /// `[num_patches * 4]` f32 bilinear weights
    pub interp_w: Vec<f32>,
    /// `[num_patches * head_dim]` f32 (`[cos(0..half), sin(0..half)]` per patch)
    pub rope_cos_sin: Vec<f32>,
}

pub struct EncodedImage {
    pub llm_grid_h: usize,
    pub llm_grid_w: usize,
    pub num_merged: usize,
    /// `[num_merged * out_hidden_size]` FP32 ready to replace `<|image_pad|>` tokens in LLM `x_cur`
    pub embeddings: Vec<f32>,
    pub encode_ms: f64,
}

/// Flattens RGBA onto white background, fits `w * h <= max_pixels` with both sides multiples of
/// `patch_size * spatial_merge_size` (32), normalizes `(px/255 - 0.5)/0.5`, and builds exact
/// spatial-merge-block patches, bilinear `pos_embed` taps, and 2D axial Vision RoPE tables.
pub fn preprocess_image_bytes(
    bytes: &[u8],
    vcfg: &VisionConfig,
    max_pixels: usize,
) -> Result<PreprocessedImage> {
    let dyn_img = image::load_from_memory(bytes).context("failed to decode image bytes")?;
    let (orig_w, orig_h) = dyn_img.dimensions();
    let rgba = dyn_img.to_rgba8();

    // Flatten transparency onto white background (matches Sandflow Dust `fit()` and standard VLM preprocessing)
    let mut rgb_flat = image::RgbImage::new(orig_w, orig_h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = px[3] as f32 / 255.0;
        let r = (px[0] as f32 * a + 255.0 * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
        let g = (px[1] as f32 * a + 255.0 * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
        let b = (px[2] as f32 * a + 255.0 * (1.0 - a)).round().clamp(0.0, 255.0) as u8;
        rgb_flat.put_pixel(x, y, image::Rgb([r, g, b]));
    }

    let factor = vcfg.patch_size * vcfg.spatial_merge_size; // 32
    let mut tw = ((orig_w as f64 / factor as f64).round() as usize).max(1) * factor;
    let mut th = ((orig_h as f64 / factor as f64).round() as usize).max(1) * factor;
    if tw * th > max_pixels {
        let beta = ((orig_w as f64 * orig_h as f64) / (max_pixels as f64)).sqrt();
        tw = (((orig_w as f64 / beta) / factor as f64).floor() as usize).max(1) * factor;
        th = (((orig_h as f64 / beta) / factor as f64).floor() as usize).max(1) * factor;
    }

    let resized = if tw as u32 != orig_w || th as u32 != orig_h {
        image::imageops::resize(&rgb_flat, tw as u32, th as u32, FilterType::Lanczos3)
    } else {
        rgb_flat
    };

    let ps = vcfg.patch_size;
    let tp = vcfg.temporal_patch_size;
    let merge = vcfg.spatial_merge_size;
    let in_c = vcfg.in_channels;
    let grid_h = th / ps;
    let grid_w = tw / ps;
    let llm_grid_h = grid_h / merge;
    let llm_grid_w = grid_w / merge;
    let num_patches = grid_h * grid_w;
    let num_merged = llm_grid_h * llm_grid_w;
    let patch_k = in_c * tp * ps * ps;

    // Normalized RGB planes [3, th, tw]
    let mut planes = vec![0.0f32; in_c * th * tw];
    for y in 0..th {
        for x in 0..tw {
            let p = resized.get_pixel(x as u32, y as u32);
            planes[0 * th * tw + y * tw + x] = (p[0] as f32) / 127.5 - 1.0;
            planes[1 * th * tw + y * tw + x] = (p[1] as f32) / 127.5 - 1.0;
            planes[2 * th * tw + y * tw + x] = (p[2] as f32) / 127.5 - 1.0;
        }
    }

    // Build patches in spatial-merge-block order: (bh, bw, mh, mw)
    let mut patches_f32 = vec![0.0f32; num_patches * patch_k];
    let side = (vcfg.num_position_embeddings as f64).sqrt().round() as usize;
    ensure!(side * side == vcfg.num_position_embeddings, "num_position_embeddings must be square");

    let head_dim = vcfg.hidden_size / vcfg.num_heads;
    let half_d = head_dim / 2;
    let spatial_freqs = half_d / 2; // 18 for head_dim=72
    let mut inv_freq = vec![0.0f64; spatial_freqs];
    for k in 0..spatial_freqs {
        inv_freq[k] = 1.0 / 10_000.0f64.powf((2 * k) as f64 / (half_d as f64));
    }

    let mut interp_idx = vec![0u32; num_patches * 4];
    let mut interp_w = vec![0.0f32; num_patches * 4];
    let mut rope_cos_sin = vec![0.0f32; num_patches * head_dim];

    let mut patch_i = 0usize;
    for bh in 0..llm_grid_h {
        for bw in 0..llm_grid_w {
            for mh in 0..merge {
                for mw in 0..merge {
                    let r = bh * merge + mh;
                    let c = bw * merge + mw;
                    let dst_patch = &mut patches_f32[patch_i * patch_k..(patch_i + 1) * patch_k];
                    for ch in 0..in_c {
                        let plane = &planes[ch * th * tw..(ch + 1) * th * tw];
                        for t_i in 0..tp {
                            for dy in 0..ps {
                                let py = r * ps + dy;
                                let row_off = py * tw + c * ps;
                                let dst_off = ((ch * tp + t_i) * ps + dy) * ps;
                                dst_patch[dst_off..dst_off + ps]
                                    .copy_from_slice(&plane[row_off..row_off + ps]);
                            }
                        }
                    }

                    // Bilinear position embedding interpolation (`align_corners = true`)
                    let rf = if grid_h > 1 {
                        (r as f64) * ((side - 1) as f64) / ((grid_h - 1) as f64)
                    } else {
                        0.0
                    };
                    let cf = if grid_w > 1 {
                        (c as f64) * ((side - 1) as f64) / ((grid_w - 1) as f64)
                    } else {
                        0.0
                    };
                    let r0 = (rf.floor() as usize).min(side - 1);
                    let c0 = (cf.floor() as usize).min(side - 1);
                    let r1 = (r0 + 1).min(side - 1);
                    let c1 = (c0 + 1).min(side - 1);
                    let dr = (rf - r0 as f64) as f32;
                    let dc = (cf - c0 as f64) as f32;

                    let base4 = patch_i * 4;
                    interp_idx[base4] = (r0 * side + c0) as u32;
                    interp_idx[base4 + 1] = (r0 * side + c1) as u32;
                    interp_idx[base4 + 2] = (r1 * side + c0) as u32;
                    interp_idx[base4 + 3] = (r1 * side + c1) as u32;
                    interp_w[base4] = (1.0 - dr) * (1.0 - dc);
                    interp_w[base4 + 1] = (1.0 - dr) * dc;
                    interp_w[base4 + 2] = dr * (1.0 - dc);
                    interp_w[base4 + 3] = dr * dc;

                    // Axial 2D Vision RoPE: [cos(h_freqs, w_freqs), sin(h_freqs, w_freqs)]
                    let cs_base = patch_i * head_dim;
                    for k in 0..spatial_freqs {
                        let ah = (r as f64) * inv_freq[k];
                        let aw = (c as f64) * inv_freq[k];
                        rope_cos_sin[cs_base + k] = ah.cos() as f32;
                        rope_cos_sin[cs_base + spatial_freqs + k] = aw.cos() as f32;
                        rope_cos_sin[cs_base + half_d + k] = ah.sin() as f32;
                        rope_cos_sin[cs_base + half_d + spatial_freqs + k] = aw.sin() as f32;
                    }

                    patch_i += 1;
                }
            }
        }
    }

    Ok(PreprocessedImage {
        grid_h,
        grid_w,
        llm_grid_h,
        llm_grid_w,
        num_patches,
        num_merged,
        patches_f32,
        interp_idx,
        interp_w,
        rope_cos_sin,
    })
}

pub fn preprocess_image_file(
    path: &Path,
    vcfg: &VisionConfig,
    max_pixels: usize,
) -> Result<PreprocessedImage> {
    let bytes =
        std::fs::read(path).with_context(|| format!("failed to read image {}", path.display()))?;
    preprocess_image_bytes(&bytes, vcfg, max_pixels)
}

pub struct VisionPipelines {
    layernorm: ComputePipeline,
    add_pos_embed: ComputePipeline,
    gemm_f16: ComputePipeline,
    qkv_rope: ComputePipeline,
    attn_bidir: ComputePipeline,
}

impl VisionPipelines {
    pub fn compile(lib: &MetalLibrary) -> Result<Self> {
        Ok(Self {
            layernorm: lib.pipeline("vision_layernorm")?,
            add_pos_embed: lib.pipeline("vision_add_pos_embed")?,
            gemm_f16: lib.pipeline("vision_f16_gemm_bias_act")?,
            qkv_rope: lib.pipeline("vision_qkv_rope")?,
            attn_bidir: lib.pipeline("vision_attn_bidir")?,
        })
    }

    /// Runs the entire 27-layer Qwen3.5 Vision Tower sequentially (1 block at a time in UMA `mmap`,
    /// evicting every block with `MADV_DONTNEED` immediately after its GPU sweep!) so steady-state
    /// memory overhead after image prefill is **0 MiB**.
    pub fn encode_image(
        &self,
        device: &MetalDevice,
        queue: &CommandQueue,
        mmap: &Arc<Mmap>,
        vis: &VisionManifest,
        img: &PreprocessedImage,
    ) -> Result<EncodedImage> {
        let t0 = Instant::now();
        let vcfg = &vis.config;
        let n = img.num_patches;
        let n_merged = img.num_merged;
        let d = vcfg.hidden_size;
        let inter = vcfg.intermediate_size;
        let num_heads = vcfg.num_heads;
        let head_dim = d / num_heads;
        let patch_k = vcfg.in_channels * vcfg.temporal_patch_size * vcfg.patch_size * vcfg.patch_size;
        let m_dim = d * vcfg.spatial_merge_size * vcfg.spatial_merge_size;
        let out_d = vcfg.out_hidden_size;

        // Allocate small transient scratch buffers (freed immediately when this function returns!)
        let patches_buf = device.buffer_with_slice(&img.patches_f32)?;
        let idx_buf = device.buffer_with_slice(&img.interp_idx)?;
        let w_buf = device.buffer_with_slice(&img.interp_w)?;
        let rope_buf = device.buffer_with_slice(&img.rope_cos_sin)?;

        let x_buf = device.alloc_private(n * d * 4)?;
        let x_norm_buf = device.alloc_private(n * d * 4)?;
        let qkv_buf = device.alloc_private(n * 3 * d * 4)?;
        let q_buf = device.alloc_private(num_heads * n * head_dim * 4)?;
        let k_buf = device.alloc_private(num_heads * n * head_dim * 4)?;
        let v_buf = device.alloc_private(num_heads * n * head_dim * 4)?;
        let attn_buf = device.alloc_private(n * d * 4)?;
        let mlp_buf = device.alloc_private(n * inter * 4)?;

        // 1. Patch Embed + Bilinear Position Embedding (from VisionSharedSegment)
        {
            let sh = &vis.shared;
            madvise_range(mmap, sh.file_offset, sh.byte_len, libc::POSIX_MADV_WILLNEED);
            let sh_buf = device.wrap_mmap_page_aligned(mmap, sh.file_offset, sh.byte_len)?;
            let cb = queue.command_buffer()?;
            {
                let enc = cb.compute_encoder()?;
                let pe_p = VisionGemmParams {
                    m: n as u32,
                    n: d as u32,
                    k: patch_k as u32,
                    act_mode: 0,
                    add_residual: 0,
                    pad0: 0,
                    pad1: 0,
                    pad2: 0,
                };
                enc.set_pipeline(&self.gemm_f16);
                enc.set_buffer(0, &patches_buf, 0);
                enc.set_buffer(1, &sh_buf, sh.patch_embed_w.offset);
                enc.set_buffer(2, &sh_buf, sh.patch_embed_b.offset);
                enc.set_buffer(3, &x_buf, 0);
                enc.set_bytes(4, &pe_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2(d.div_ceil(32), n.div_ceil(32)),
                    MtlSize::d1(128),
                );
                enc.memory_barrier_buffers();

                let pos_p = VisionPosParams {
                    dim: d as u32,
                    num_tokens: n as u32,
                    pad0: 0,
                    pad1: 0,
                };
                enc.set_pipeline(&self.add_pos_embed);
                enc.set_buffer(0, &x_buf, 0);
                enc.set_buffer(1, &sh_buf, sh.pos_embed.offset);
                enc.set_buffer(2, &idx_buf, 0);
                enc.set_buffer(3, &w_buf, 0);
                enc.set_bytes(4, &pos_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2(d.div_ceil(256), n),
                    MtlSize::d1(256),
                );
            }
            cb.commit_and_wait()?;
            drop(sh_buf);
        }
        drop(patches_buf);
        drop(idx_buf);
        drop(w_buf);

        // 2. Stream all 27 ViT blocks SEQUENTIALLY (1 block at a time -> ~29 MiB peak + MADV_DONTNEED!)
        let ln_p = VisionLnParams {
            dim: d as u32,
            num_tokens: n as u32,
            eps: 1e-6,
            pad0: 0,
        };
        let qkv_p = VisionGemmParams {
            m: n as u32,
            n: (3 * d) as u32,
            k: d as u32,
            act_mode: 0,
            add_residual: 0,
            pad0: 0,
            pad1: 0,
            pad2: 0,
        };
        let rope_p = VisionRopeParams {
            num_tokens: n as u32,
            num_heads: num_heads as u32,
            head_dim: head_dim as u32,
            pad0: 0,
        };
        let attn_p = VisionAttnParams {
            num_tokens: n as u32,
            num_heads: num_heads as u32,
            head_dim: head_dim as u32,
            scale: 1.0 / (head_dim as f32).sqrt(),
        };
        let proj_p = VisionGemmParams {
            m: n as u32,
            n: d as u32,
            k: d as u32,
            act_mode: 0,
            add_residual: 1,
            pad0: 0,
            pad1: 0,
            pad2: 0,
        };
        let fc1_p = VisionGemmParams {
            m: n as u32,
            n: inter as u32,
            k: d as u32,
            act_mode: 1, // gelu_pytorch_tanh
            add_residual: 0,
            pad0: 0,
            pad1: 0,
            pad2: 0,
        };
        let fc2_p = VisionGemmParams {
            m: n as u32,
            n: d as u32,
            k: inter as u32,
            act_mode: 0,
            add_residual: 1,
            pad0: 0,
            pad1: 0,
            pad2: 0,
        };

        for blk in &vis.blocks {
            madvise_range(mmap, blk.file_offset, blk.byte_len, libc::POSIX_MADV_WILLNEED);
            let blk_buf = device.wrap_mmap_page_aligned(mmap, blk.file_offset, blk.byte_len)?;
            let cb = queue.command_buffer()?;
            {
                let enc = cb.compute_encoder()?;
                // norm1 -> x_norm
                enc.set_pipeline(&self.layernorm);
                enc.set_buffer(0, &x_buf, 0);
                enc.set_buffer(1, &blk_buf, blk.norm1_w.offset);
                enc.set_buffer(2, &blk_buf, blk.norm1_b.offset);
                enc.set_buffer(3, &x_norm_buf, 0);
                enc.set_bytes(4, &ln_p);
                enc.dispatch_threadgroups(MtlSize::d1(n), MtlSize::d1(256));
                enc.memory_barrier_buffers();

                // qkv = x_norm @ W_qkv^T + b_qkv
                enc.set_pipeline(&self.gemm_f16);
                enc.set_buffer(0, &x_norm_buf, 0);
                enc.set_buffer(1, &blk_buf, blk.qkv_w.offset);
                enc.set_buffer(2, &blk_buf, blk.qkv_b.offset);
                enc.set_buffer(3, &qkv_buf, 0);
                enc.set_bytes(4, &qkv_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2((3 * d).div_ceil(32), n.div_ceil(32)),
                    MtlSize::d1(128),
                );
                enc.memory_barrier_buffers();

                // split QKV + 2D Vision RoPE
                enc.set_pipeline(&self.qkv_rope);
                enc.set_buffer(0, &qkv_buf, 0);
                enc.set_buffer(1, &rope_buf, 0);
                enc.set_buffer(2, &q_buf, 0);
                enc.set_buffer(3, &k_buf, 0);
                enc.set_buffer(4, &v_buf, 0);
                enc.set_bytes(5, &rope_p);
                enc.dispatch_threadgroups(MtlSize::d2(num_heads, n), MtlSize::d1(64));
                enc.memory_barrier_buffers();

                // bidirectional attention
                enc.set_pipeline(&self.attn_bidir);
                enc.set_buffer(0, &q_buf, 0);
                enc.set_buffer(1, &k_buf, 0);
                enc.set_buffer(2, &v_buf, 0);
                enc.set_buffer(3, &attn_buf, 0);
                enc.set_bytes(4, &attn_p);
                enc.dispatch_threadgroups(MtlSize::d2(num_heads, n), MtlSize::d1(32));
                enc.memory_barrier_buffers();

                // x += attn @ W_proj^T + b_proj
                enc.set_pipeline(&self.gemm_f16);
                enc.set_buffer(0, &attn_buf, 0);
                enc.set_buffer(1, &blk_buf, blk.proj_w.offset);
                enc.set_buffer(2, &blk_buf, blk.proj_b.offset);
                enc.set_buffer(3, &x_buf, 0);
                enc.set_bytes(4, &proj_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2(d.div_ceil(32), n.div_ceil(32)),
                    MtlSize::d1(128),
                );
                enc.memory_barrier_buffers();

                // norm2 -> x_norm
                enc.set_pipeline(&self.layernorm);
                enc.set_buffer(0, &x_buf, 0);
                enc.set_buffer(1, &blk_buf, blk.norm2_w.offset);
                enc.set_buffer(2, &blk_buf, blk.norm2_b.offset);
                enc.set_buffer(3, &x_norm_buf, 0);
                enc.set_bytes(4, &ln_p);
                enc.dispatch_threadgroups(MtlSize::d1(n), MtlSize::d1(256));
                enc.memory_barrier_buffers();

                // mlp_mid = gelu_tanh(x_norm @ W_fc1^T + b_fc1)
                enc.set_pipeline(&self.gemm_f16);
                enc.set_buffer(0, &x_norm_buf, 0);
                enc.set_buffer(1, &blk_buf, blk.fc1_w.offset);
                enc.set_buffer(2, &blk_buf, blk.fc1_b.offset);
                enc.set_buffer(3, &mlp_buf, 0);
                enc.set_bytes(4, &fc1_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2(inter.div_ceil(32), n.div_ceil(32)),
                    MtlSize::d1(128),
                );
                enc.memory_barrier_buffers();

                // x += mlp_mid @ W_fc2^T + b_fc2
                enc.set_pipeline(&self.gemm_f16);
                enc.set_buffer(0, &mlp_buf, 0);
                enc.set_buffer(1, &blk_buf, blk.fc2_w.offset);
                enc.set_buffer(2, &blk_buf, blk.fc2_b.offset);
                enc.set_buffer(3, &x_buf, 0);
                enc.set_bytes(4, &fc2_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2(d.div_ceil(32), n.div_ceil(32)),
                    MtlSize::d1(128),
                );
            }
            cb.commit_and_wait()?;
            drop(blk_buf);
            // Evict this ViT block from RAM immediately so vision never accumulates RSS!
            unsafe {
                let _ = libc::madvise(
                    mmap.as_ptr().add(blk.file_offset) as *mut libc::c_void,
                    blk.byte_len,
                    libc::MADV_DONTNEED,
                );
            }
        }
        drop(qkv_buf);
        drop(q_buf);
        drop(k_buf);
        drop(v_buf);
        drop(attn_buf);
        drop(mlp_buf);
        drop(rope_buf);

        // 3. Patch Merger (`merger.norm` -> zero-copy reshape [N, 1152] -> [N_merged, 4608] -> fc1+GELU -> fc2)
        let merge_mid_buf = device.alloc_private(n_merged * m_dim * 4)?;
        let out_buf = device.alloc_shared(n_merged * out_d * 4)?;
        {
            let sh = &vis.shared;
            madvise_range(mmap, sh.file_offset, sh.byte_len, libc::POSIX_MADV_WILLNEED);
            let sh_buf = device.wrap_mmap_page_aligned(mmap, sh.file_offset, sh.byte_len)?;
            let cb = queue.command_buffer()?;
            {
                let enc = cb.compute_encoder()?;
                // merger.norm on [N, 1152] -> x_norm_buf (already in 2x2 merge-block order = [N_merged, 4608]!)
                enc.set_pipeline(&self.layernorm);
                enc.set_buffer(0, &x_buf, 0);
                enc.set_buffer(1, &sh_buf, sh.merger_norm_w.offset);
                enc.set_buffer(2, &sh_buf, sh.merger_norm_b.offset);
                enc.set_buffer(3, &x_norm_buf, 0);
                enc.set_bytes(4, &ln_p);
                enc.dispatch_threadgroups(MtlSize::d1(n), MtlSize::d1(256));
                enc.memory_barrier_buffers();

                // merge_mid = exact_gelu(x_norm[N_merged, 4608] @ W_mfc1^T + b_mfc1)
                let mfc1_p = VisionGemmParams {
                    m: n_merged as u32,
                    n: m_dim as u32,
                    k: m_dim as u32,
                    act_mode: 2, // exact GELU (nn.GELU)
                    add_residual: 0,
                    pad0: 0,
                    pad1: 0,
                    pad2: 0,
                };
                enc.set_pipeline(&self.gemm_f16);
                enc.set_buffer(0, &x_norm_buf, 0);
                enc.set_buffer(1, &sh_buf, sh.merger_fc1_w.offset);
                enc.set_buffer(2, &sh_buf, sh.merger_fc1_b.offset);
                enc.set_buffer(3, &merge_mid_buf, 0);
                enc.set_bytes(4, &mfc1_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2(m_dim.div_ceil(32), n_merged.div_ceil(32)),
                    MtlSize::d1(128),
                );
                enc.memory_barrier_buffers();

                // out = merge_mid @ W_mfc2^T + b_mfc2 -> [N_merged, out_hidden_size]
                let mfc2_p = VisionGemmParams {
                    m: n_merged as u32,
                    n: out_d as u32,
                    k: m_dim as u32,
                    act_mode: 0,
                    add_residual: 0,
                    pad0: 0,
                    pad1: 0,
                    pad2: 0,
                };
                enc.set_pipeline(&self.gemm_f16);
                enc.set_buffer(0, &merge_mid_buf, 0);
                enc.set_buffer(1, &sh_buf, sh.merger_fc2_w.offset);
                enc.set_buffer(2, &sh_buf, sh.merger_fc2_b.offset);
                enc.set_buffer(3, &out_buf, 0);
                enc.set_bytes(4, &mfc2_p);
                enc.dispatch_threadgroups(
                    MtlSize::d2(out_d.div_ceil(32), n_merged.div_ceil(32)),
                    MtlSize::d1(128),
                );
            }
            cb.commit_and_wait()?;
            drop(sh_buf);
            // Evict VisionSharedSegment immediately after merger -> 0 MiB vision RAM left!
            unsafe {
                let _ = libc::madvise(
                    mmap.as_ptr().add(sh.file_offset) as *mut libc::c_void,
                    sh.byte_len,
                    libc::MADV_DONTNEED,
                );
            }
        }

        let mut embeddings = vec![0.0f32; n_merged * out_d];
        unsafe {
            let src = std::slice::from_raw_parts(
                out_buf.as_bytes().as_ptr().cast::<f32>(),
                n_merged * out_d,
            );
            embeddings.copy_from_slice(src);
        }

        Ok(EncodedImage {
            llm_grid_h: img.llm_grid_h,
            llm_grid_w: img.llm_grid_w,
            num_merged: n_merged,
            embeddings,
            encode_ms: t0.elapsed().as_secs_f64() * 1000.0,
        })
    }
}
