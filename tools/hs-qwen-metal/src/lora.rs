//! Runtime FP16 LoRA Sidecar (`.hslora`) — Zero-Quantization-Loss LoRA on Apple Metal.
//!
//! Instead of fusing tiny bf16/f32 LoRA updates (`RMS ~ 1e-5 .. 2e-4`) into 4-bit Q4G64 base
//! weights (whose step size `|scale| ~ 3.5e-3` destroys ~85–97% of SFT/GRPO signal via rounding),
//! this module packs LoRA adapters into a 16KB page-aligned FP16 binary file (`.hslora`) mapped
//! via zero-copy UMA `newBufferWithBytesNoCopy` (0 MiB anonymous `phys_footprint` overhead) and
//! evaluates `y += scale * (x @ A_f16^T) @ B_f16^T` directly in FP16/FP32 at runtime.

use crate::format::{APPLE_PAGE_SIZE, ModelConfig, align_up};
use crate::layer_ring::madvise_range;
use crate::metal::{CommandQueue, MetalBuffer, MetalDevice, ResidencySet};
use anyhow::{Context, Result, bail, ensure};
use half::f16;
use memmap2::Mmap;
use safetensors::{Dtype, SafeTensors, tensor::TensorView};
use serde::{Deserialize, Serialize};
use std::{
    fs::File,
    io::{BufWriter, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

pub const HSLORA_MAGIC: &[u8; 8] = b"HSLORA16";
pub const HSLORA_VERSION: u32 = 1;
const HSLORA_HEADER_BYTES: usize = 4 * APPLE_PAGE_SIZE; // 64 KiB, 16KB-page-aligned
const TENSOR_ALIGN: usize = 64;

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub struct LoraPairDesc {
    /// Byte offset of `A_f16 [rank, cols]` relative to `manifest.data_offset`.
    pub a_offset: usize,
    /// Byte offset of `B_t_f16 [rank, rows]` (transposed `B`) relative to `manifest.data_offset`.
    pub b_t_offset: usize,
    pub rows: usize,
    pub cols: usize,
    pub rank: usize,
    pub scale: f32,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct LayerLoraDesc {
    pub layer_idx: usize,
    // DeltaNet (linear_attn)
    pub in_proj_qkv: Option<LoraPairDesc>,
    pub in_proj_z: Option<LoraPairDesc>,
    pub out_proj: Option<LoraPairDesc>,
    // Full GQA (self_attn)
    pub q_proj: Option<LoraPairDesc>,
    pub k_proj: Option<LoraPairDesc>,
    pub v_proj: Option<LoraPairDesc>,
    pub o_proj: Option<LoraPairDesc>,
    // Shared MLP
    pub gate_proj: Option<LoraPairDesc>,
    pub up_proj: Option<LoraPairDesc>,
    pub down_proj: Option<LoraPairDesc>,
}

impl LayerLoraDesc {
    #[inline]
    pub fn has_gate_or_up(&self) -> bool {
        self.gate_proj.is_some() || self.up_proj.is_some()
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HsloraManifest {
    pub version: u32,
    pub num_layers: usize,
    pub max_rank: usize,
    pub pair_count: usize,
    pub scale: f32,
    pub data_offset: usize,
    pub data_len: usize,
    pub layers: Vec<LayerLoraDesc>,
}

pub struct RuntimeLora {
    pub manifest: HsloraManifest,
    pub path: PathBuf,
    _mmap: Arc<Mmap>,
    pub gpu_buf: MetalBuffer,
    _residency_set: Option<ResidencySet>,
    pub fingerprint: String,
}

impl RuntimeLora {
    /// Loads a `.hslora` file directly, OR converts a PEFT/MLX `.safetensors` file (or adapter dir)
    /// into a deterministic 16KB-page-aligned FP16 cache file in `std::env::temp_dir()`, then maps
    /// it zero-copy into Apple Metal UMA.
    pub fn load(
        device: &MetalDevice,
        queue: &CommandQueue,
        path: &Path,
        cfg: &ModelConfig,
        scale_override: Option<f32>,
    ) -> Result<Self> {
        let hslora_path = if path.extension().and_then(|e| e.to_str()) == Some("hslora") {
            path.to_path_buf()
        } else {
            let st_path = resolve_lora_safetensors_path(path)?;
            let eff_scale = resolve_lora_scale(&st_path, scale_override);
            let cache_path = cached_hslora_path(&st_path, eff_scale, cfg)?;
            if !cache_path.exists() {
                pack_lora_to_hslora(&st_path, cfg, Some(eff_scale), &cache_path)?;
            }
            cache_path
        };

        let file = File::open(&hslora_path)
            .with_context(|| format!("failed to open .hslora file {}", hslora_path.display()))?;
        let mmap = Arc::new(unsafe { Mmap::map(&file)? });
        ensure!(
            mmap.len() >= HSLORA_HEADER_BYTES,
            "truncated .hslora file {}",
            hslora_path.display()
        );
        ensure!(&mmap[0..8] == HSLORA_MAGIC, "invalid .hslora magic");
        let ver = u32::from_le_bytes(mmap[8..12].try_into()?);
        ensure!(ver == HSLORA_VERSION, "unsupported .hslora version {ver}");
        let json_len = u64::from_le_bytes(mmap[12..20].try_into()?) as usize;
        ensure!(
            20 + json_len <= HSLORA_HEADER_BYTES,
            "corrupt .hslora manifest length {json_len}"
        );
        let manifest: HsloraManifest = serde_json::from_slice(&mmap[20..20 + json_len])?;
        ensure!(
            manifest.num_layers == cfg.num_hidden_layers,
            ".hslora num_layers ({}) != model num_hidden_layers ({})",
            manifest.num_layers,
            cfg.num_hidden_layers
        );
        ensure!(
            manifest.max_rank > 0 && manifest.max_rank <= 256,
            "unsupported .hslora max_rank={} (supported 1..=256)",
            manifest.max_rank
        );
        ensure!(
            manifest.data_offset % APPLE_PAGE_SIZE == 0
                && manifest.data_len % APPLE_PAGE_SIZE == 0
                && manifest.data_offset + manifest.data_len <= mmap.len(),
            "invalid .hslora page alignment (offset={}, len={}, file={})",
            manifest.data_offset,
            manifest.data_len,
            mmap.len()
        );

        // Pre-fault once and advise random access (0 MiB anonymous RAM, 150 GB/s DRAM speed)
        madvise_range(&mmap, manifest.data_offset, manifest.data_len, libc::POSIX_MADV_WILLNEED);
        let mut checksum: u8 = 0;
        let payload = &mmap[manifest.data_offset..manifest.data_offset + manifest.data_len];
        let mut off = 0;
        while off < payload.len() {
            checksum = checksum.wrapping_add(unsafe { *payload.get_unchecked(off) });
            off += APPLE_PAGE_SIZE;
        }
        std::hint::black_box(checksum);
        madvise_range(&mmap, manifest.data_offset, manifest.data_len, libc::POSIX_MADV_RANDOM);

        let gpu_buf =
            device.wrap_mmap_page_aligned(&mmap, manifest.data_offset, manifest.data_len)?;
        let residency_set = device.try_new_residency_set(2);
        if let Some(ref rs) = residency_set {
            rs.add_buffer(&gpu_buf);
            rs.commit();
            rs.request_residency();
            queue.attach_residency_set(rs);
        }

        let fingerprint = compute_lora_fingerprint(&mmap, &manifest);
        Ok(Self {
            manifest,
            path: hslora_path,
            _mmap: mmap,
            gpu_buf,
            _residency_set: residency_set,
            fingerprint,
        })
    }

    #[inline]
    pub fn layer(&self, layer_idx: usize) -> Option<&LayerLoraDesc> {
        self.manifest.layers.get(layer_idx)
    }
}

pub fn resolve_lora_safetensors_path(path: &Path) -> Result<PathBuf> {
    if path.is_dir() {
        let peft = path.join("adapter_model.safetensors");
        if peft.exists() {
            return Ok(peft);
        }
        let mlx = path.join("adapters.safetensors");
        if mlx.exists() {
            return Ok(mlx);
        }
        bail!(
            "no adapter_model.safetensors or adapters.safetensors found in {}",
            path.display()
        );
    }
    ensure!(path.exists(), "LoRA file not found at {}", path.display());
    Ok(path.to_path_buf())
}

pub fn resolve_lora_scale(lora_path: &Path, scale_override: Option<f32>) -> f32 {
    if let Some(s) = scale_override {
        return s;
    }
    let cfg_path = lora_path.with_file_name("adapter_config.json");
    if let Ok(raw) = std::fs::read(&cfg_path) {
        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&raw) {
            if let (Some(r), Some(alpha)) = (
                v.get("r").and_then(|x| x.as_f64()),
                v.get("lora_alpha").and_then(|x| x.as_f64()),
            ) {
                if r > 0.0 {
                    let use_rslora = v
                        .get("use_rslora")
                        .and_then(|x| x.as_bool())
                        .unwrap_or(false);
                    let denom = if use_rslora { r.sqrt() } else { r };
                    let s = (alpha / denom) as f32;
                    eprintln!(
                        "[LoRA] Auto-detected adapter_config.json: r={r}, lora_alpha={alpha}, rslora={use_rslora} -> scale={s:.4}"
                    );
                    return s;
                }
            }
        }
    }
    2.0
}

fn cached_hslora_path(st_path: &Path, scale: f32, cfg: &ModelConfig) -> Result<PathBuf> {
    let meta = std::fs::metadata(st_path)
        .with_context(|| format!("failed to stat {}", st_path.display()))?;
    let mtime = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let canon = std::fs::canonicalize(st_path).unwrap_or_else(|_| st_path.to_path_buf());
    let mut h: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    mix(canon.to_string_lossy().as_bytes());
    mix(&meta.len().to_le_bytes());
    mix(&mtime.to_le_bytes());
    mix(&scale.to_bits().to_le_bytes());
    mix(&cfg.num_hidden_layers.to_le_bytes());
    mix(&cfg.hidden_size.to_le_bytes());
    mix(&cfg.intermediate_size.to_le_bytes());
    mix(&HSLORA_VERSION.to_le_bytes());
    Ok(std::env::temp_dir().join(format!("hs_qwen_lora_{h:016x}.hslora")))
}

fn compute_lora_fingerprint(mmap: &Mmap, manifest: &HsloraManifest) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    let mut mix = |bytes: &[u8]| {
        for &b in bytes {
            h ^= b as u64;
            h = h.wrapping_mul(0x100000001b3);
        }
    };
    mix(HSLORA_MAGIC);
    mix(&manifest.pair_count.to_le_bytes());
    mix(&manifest.max_rank.to_le_bytes());
    mix(&manifest.scale.to_bits().to_le_bytes());
    let sample_end = (manifest.data_offset + 65536).min(mmap.len());
    mix(&mmap[manifest.data_offset..sample_end]);
    format!("{h:016x}")
}

fn tensor_to_f32_vec(t: &TensorView<'_>) -> Result<Vec<f32>> {
    let data = t.data();
    match t.dtype() {
        Dtype::F32 => Ok(data
            .chunks_exact(4)
            .map(|c| f32::from_le_bytes([c[0], c[1], c[2], c[3]]))
            .collect()),
        Dtype::F16 => Ok(data
            .chunks_exact(2)
            .map(|c| f16::from_bits(u16::from_le_bytes([c[0], c[1]])).to_f32())
            .collect()),
        Dtype::BF16 => Ok(data
            .chunks_exact(2)
            .map(|c| {
                let bits = u16::from_le_bytes([c[0], c[1]]);
                f32::from_bits((bits as u32) << 16)
            })
            .collect()),
        other => bail!("unsupported LoRA tensor dtype {other:?}"),
    }
}

fn find_lora_pair<'a>(
    st: &'a SafeTensors<'a>,
    layer_idx: usize,
    subpath: &str,
) -> Option<(TensorView<'a>, TensorView<'a>, String)> {
    let candidates = [
        (
            format!("base_model.model.model.layers.{layer_idx}.{subpath}.lora_A.weight"),
            format!("base_model.model.model.layers.{layer_idx}.{subpath}.lora_B.weight"),
        ),
        (
            format!("base_model.model.language_model.model.layers.{layer_idx}.{subpath}.lora_A.weight"),
            format!("base_model.model.language_model.model.layers.{layer_idx}.{subpath}.lora_B.weight"),
        ),
        (
            format!("model.layers.{layer_idx}.{subpath}.lora_A.weight"),
            format!("model.layers.{layer_idx}.{subpath}.lora_B.weight"),
        ),
        (
            format!("language_model.model.layers.{layer_idx}.{subpath}.lora_A.weight"),
            format!("language_model.model.layers.{layer_idx}.{subpath}.lora_B.weight"),
        ),
        (
            format!("model.layers.{layer_idx}.{subpath}.lora_a"),
            format!("model.layers.{layer_idx}.{subpath}.lora_b"),
        ),
        (
            format!("language_model.model.layers.{layer_idx}.{subpath}.lora_a"),
            format!("language_model.model.layers.{layer_idx}.{subpath}.lora_b"),
        ),
    ];
    for (ka, kb) in candidates {
        if let (Ok(ta), Ok(tb)) = (st.tensor(&ka), st.tensor(&kb)) {
            return Some((ta, tb, ka));
        }
    }
    None
}

fn push_f16_slice(buf: &mut Vec<u8>, vals: &[f16]) -> usize {
    let aligned = align_up(buf.len(), TENSOR_ALIGN);
    buf.resize(aligned, 0);
    let offset = buf.len();
    buf.reserve(vals.len() * 2);
    for &v in vals {
        buf.extend_from_slice(&v.to_bits().to_le_bytes());
    }
    offset
}

fn extract_and_push_pair(
    st: &SafeTensors<'_>,
    layer_idx: usize,
    subpath: &str,
    expected_rows: usize,
    expected_cols: usize,
    scale: f32,
    payload: &mut Vec<u8>,
    max_rank: &mut usize,
    pair_count: &mut usize,
) -> Result<Option<LoraPairDesc>> {
    let Some((ta, tb, key_used)) = find_lora_pair(st, layer_idx, subpath) else {
        return Ok(None);
    };
    let a_f32 = tensor_to_f32_vec(&ta)?;
    let b_f32 = tensor_to_f32_vec(&tb)?;

    // Normalize into:
    //   A_f16:   [rank, cols] row-major
    //   B_t_f16: [rank, rows] row-major (so both A and B_t read contiguously along rows/cols!)
    let (rank, a_f16, b_t_f16) =
        if ta.shape().len() == 2 && ta.shape()[1] == expected_cols && tb.shape()[0] == expected_rows
        {
            // PEFT layout: A = [rank, cols], B = [rows, rank]
            let rank = ta.shape()[0];
            ensure!(
                tb.shape()[1] == rank,
                "LoRA rank mismatch on {key_used}: A={:?}, B={:?}",
                ta.shape(),
                tb.shape()
            );
            let a_h: Vec<f16> = a_f32.iter().map(|&v| f16::from_f32(v)).collect();
            let mut b_t = vec![f16::ZERO; rank * expected_rows];
            for row in 0..expected_rows {
                for r in 0..rank {
                    b_t[r * expected_rows + row] = f16::from_f32(b_f32[row * rank + r]);
                }
            }
            (rank, a_h, b_t)
        } else if ta.shape().len() == 2
            && ta.shape()[0] == expected_cols
            && tb.shape()[1] == expected_rows
        {
            // MLX-LM layout: A = [cols, rank], B = [rank, rows]
            let rank = ta.shape()[1];
            ensure!(
                tb.shape()[0] == rank,
                "LoRA rank mismatch on {key_used}: A={:?}, B={:?}",
                ta.shape(),
                tb.shape()
            );
            let mut a_h = vec![f16::ZERO; rank * expected_cols];
            for col in 0..expected_cols {
                for r in 0..rank {
                    a_h[r * expected_cols + col] = f16::from_f32(a_f32[col * rank + r]);
                }
            }
            let b_t: Vec<f16> = b_f32.iter().map(|&v| f16::from_f32(v)).collect();
            (rank, a_h, b_t)
        } else {
            bail!(
                "unexpected LoRA shapes for {key_used}: A={:?}, B={:?} (expected rows={expected_rows}, cols={expected_cols})",
                ta.shape(),
                tb.shape()
            );
        };

    ensure!(
        rank > 0 && rank <= 256,
        "LoRA rank {rank} on {key_used} outside supported range 1..=256"
    );

    let a_offset = push_f16_slice(payload, &a_f16);
    let b_t_offset = push_f16_slice(payload, &b_t_f16);
    *max_rank = (*max_rank).max(rank);
    *pair_count += 1;

    Ok(Some(LoraPairDesc {
        a_offset,
        b_t_offset,
        rows: expected_rows,
        cols: expected_cols,
        rank,
        scale,
    }))
}

/// Converts a PEFT or MLX-LM LoRA `.safetensors` adapter into a 16KB page-aligned FP16 `.hslora`
/// runtime sidecar file (atomic write via temp file + rename).
pub fn pack_lora_to_hslora(
    lora_path: &Path,
    cfg: &ModelConfig,
    scale_override: Option<f32>,
    out_hslora_path: &Path,
) -> Result<HsloraManifest> {
    let st_path = resolve_lora_safetensors_path(lora_path)?;
    let scale = resolve_lora_scale(&st_path, scale_override);
    let file = File::open(&st_path)
        .with_context(|| format!("failed to open LoRA safetensors {}", st_path.display()))?;
    let mmap = unsafe { Mmap::map(&file)? };
    let st = SafeTensors::deserialize(&mmap)?;

    let dim = cfg.hidden_size;
    let inter = cfg.intermediate_size;
    let q_proj_rows = 2 * cfg.num_attention_heads * cfg.head_dim;
    let kv_proj_rows = cfg.num_key_value_heads * cfg.head_dim;
    let o_proj_cols = cfg.num_attention_heads * cfg.head_dim;
    let conv_dim = 2 * cfg.linear_num_key_heads * cfg.linear_key_head_dim
        + cfg.linear_num_value_heads * cfg.linear_value_head_dim;
    let z_rows = cfg.linear_num_value_heads * cfg.linear_value_head_dim;

    let mut payload = Vec::with_capacity(128 * 1024 * 1024);
    let mut max_rank = 0usize;
    let mut pair_count = 0usize;
    let mut layers = Vec::with_capacity(cfg.num_hidden_layers);

    for l in 0..cfg.num_hidden_layers {
        let mut ld = LayerLoraDesc {
            layer_idx: l,
            ..Default::default()
        };
        // DeltaNet modules
        ld.in_proj_qkv = extract_and_push_pair(
            &st, l, "linear_attn.in_proj_qkv", conv_dim, dim, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        ld.in_proj_z = extract_and_push_pair(
            &st, l, "linear_attn.in_proj_z", z_rows, dim, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        ld.out_proj = extract_and_push_pair(
            &st, l, "linear_attn.out_proj", dim, z_rows, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        // Full GQA modules
        ld.q_proj = extract_and_push_pair(
            &st, l, "self_attn.q_proj", q_proj_rows, dim, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        ld.k_proj = extract_and_push_pair(
            &st, l, "self_attn.k_proj", kv_proj_rows, dim, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        ld.v_proj = extract_and_push_pair(
            &st, l, "self_attn.v_proj", kv_proj_rows, dim, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        ld.o_proj = extract_and_push_pair(
            &st, l, "self_attn.o_proj", dim, o_proj_cols, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        // Shared MLP modules
        ld.gate_proj = extract_and_push_pair(
            &st, l, "mlp.gate_proj", inter, dim, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        ld.up_proj = extract_and_push_pair(
            &st, l, "mlp.up_proj", inter, dim, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        ld.down_proj = extract_and_push_pair(
            &st, l, "mlp.down_proj", dim, inter, scale, &mut payload, &mut max_rank, &mut pair_count,
        )?;
        layers.push(ld);
    }

    ensure!(
        pair_count > 0,
        "LoRA adapter {} matched 0 layer matrices! Check tensor prefixes.",
        st_path.display()
    );

    let padded_len = align_up(payload.len().max(APPLE_PAGE_SIZE), APPLE_PAGE_SIZE);
    payload.resize(padded_len, 0);

    let manifest = HsloraManifest {
        version: HSLORA_VERSION,
        num_layers: cfg.num_hidden_layers,
        max_rank,
        pair_count,
        scale,
        data_offset: HSLORA_HEADER_BYTES,
        data_len: payload.len(),
        layers,
    };

    let manifest_bytes = serde_json::to_vec(&manifest)?;
    ensure!(
        20 + manifest_bytes.len() <= HSLORA_HEADER_BYTES,
        ".hslora manifest JSON ({} B) exceeds reserved header ({} B)",
        manifest_bytes.len(),
        HSLORA_HEADER_BYTES
    );

    if let Some(parent) = out_hslora_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    let tmp_path = out_hslora_path.with_extension("hslora.tmp");
    {
        let out_file = File::create(&tmp_path)
            .with_context(|| format!("failed to create {}", tmp_path.display()))?;
        let mut writer = BufWriter::new(out_file);
        writer.write_all(&vec![0u8; HSLORA_HEADER_BYTES])?;
        writer.write_all(&payload)?;
        writer.flush()?;
        let mut raw_file = writer.into_inner()?;
        raw_file.seek(SeekFrom::Start(0))?;
        raw_file.write_all(HSLORA_MAGIC)?;
        raw_file.write_all(&HSLORA_VERSION.to_le_bytes())?;
        raw_file.write_all(&(manifest_bytes.len() as u64).to_le_bytes())?;
        raw_file.write_all(&manifest_bytes)?;
        raw_file.sync_all()?;
    }
    std::fs::rename(&tmp_path, out_hslora_path)?;

    eprintln!(
        "[LoRA] Packed {pair_count} FP16 LoRA pairs (max_rank={max_rank}, scale={scale:.4}) -> {} ({:.2} MiB, 16KB page-aligned)",
        out_hslora_path.display(),
        (HSLORA_HEADER_BYTES + payload.len()) as f64 / (1024.0 * 1024.0)
    );
    Ok(manifest)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::metal::{MetalDevice, MtlSize};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct TestLoraParams {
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
    struct TestSwiGluParams {
        out_dim: u32,
        num_tokens: u32,
        pad0: u32,
        pad1: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct TestLoraGateUpSwiGluParams {
        out_dim: u32,
        num_tokens: u32,
        gate_rank: u32,
        up_rank: u32,
        gate_scale: f32,
        up_scale: f32,
        pad0: u32,
        pad1: u32,
    }

    const TEST_METALLIB: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/hs_qwen35.metallib"));

    #[test]
    fn lora_f16_metal_matches_fp64_reference() -> Result<()> {
        let device = MetalDevice::system_default()?;
        let queue = device.new_command_queue()?;
        let lib = device.new_library_from_bytes(TEST_METALLIB)?;
        let p_a = lib.pipeline("lora_proj_a_f16")?;
        let p_b = lib.pipeline("lora_proj_b_add_f16")?;
        let p_fused_sw = lib.pipeline("lora_gate_up_swiglu_f16")?;
        let p_swiglu = lib.pipeline("swiglu_interleaved_f32")?;

        let cols = 256usize;
        let rows = 300usize;
        let rank = 32usize;
        let scale = 2.0f32;

        // Deterministic synthetic matrices
        let a_f16: Vec<f16> = (0..rank * cols)
            .map(|i| f16::from_f32((((i * 17 + 3) % 97) as f32 - 48.0) * 0.001))
            .collect();
        let b_t_f16: Vec<f16> = (0..rank * rows)
            .map(|i| f16::from_f32((((i * 31 + 7) % 89) as f32 - 44.0) * 0.001))
            .collect();

        let a_buf = device.buffer_with_slice(&a_f16.iter().map(|v| v.to_bits()).collect::<Vec<_>>())?;
        let b_buf = device.buffer_with_slice(&b_t_f16.iter().map(|v| v.to_bits()).collect::<Vec<_>>())?;

        for &(m_len, row_step, row_offset, out_stride) in &[
            (1usize, 1usize, 0usize, rows),
            (3usize, 1usize, 64usize, rows + 128),
            (8usize, 2usize, 0usize, rows * 2),
            (17usize, 2usize, 1usize, rows * 2),
        ] {
            let x: Vec<f32> = (0..m_len * cols)
                .map(|i| (((i * 13 + 5) % 101) as f32 - 50.0) * 0.02)
                .collect();
            let y_init: Vec<f32> = (0..m_len * out_stride)
                .map(|i| (((i * 7 + 11) % 73) as f32 - 36.0) * 0.05)
                .collect();

            let x_buf = device.buffer_with_slice(&x)?;
            let mid_buf = device.alloc_shared(m_len * rank * 4)?;
            let y_buf = device.buffer_with_slice(&y_init)?;

            let params = TestLoraParams {
                rows: rows as u32,
                cols: cols as u32,
                rank: rank as u32,
                num_tokens: m_len as u32,
                out_stride: out_stride as u32,
                row_offset: row_offset as u32,
                row_step: row_step as u32,
                scale,
            };

            let cb = queue.command_buffer()?;
            let enc = cb.compute_encoder()?;
            enc.set_pipeline(&p_a);
            enc.set_buffer(0, &x_buf, 0);
            enc.set_buffer(1, &a_buf, 0);
            enc.set_buffer(2, &mid_buf, 0);
            enc.set_bytes(3, &params);
            enc.dispatch_threadgroups(MtlSize::d2(rank, m_len.div_ceil(4)), MtlSize::d1(32));
            enc.memory_barrier_buffers();

            enc.set_pipeline(&p_b);
            enc.set_buffer(0, &mid_buf, 0);
            enc.set_buffer(1, &b_buf, 0);
            enc.set_buffer(2, &y_buf, 0);
            enc.set_bytes(3, &params);
            enc.dispatch_threadgroups(MtlSize::d2(rows.div_ceil(64), m_len.div_ceil(4)), MtlSize::d1(64));
            enc.end();
            cb.commit_and_wait()?;

            let got = y_buf.as_slice::<f32>();
            let mut max_err = 0.0f64;
            for m in 0..m_len {
                let mut mid_ref = vec![0.0f64; rank];
                for r in 0..rank {
                    let mut s = 0.0f64;
                    for k in 0..cols {
                        s += (x[m * cols + k] as f64) * (a_f16[r * cols + k].to_f32() as f64);
                    }
                    mid_ref[r] = s;
                }
                let mut expected_row = y_init[m * out_stride..(m + 1) * out_stride].to_vec();
                for row in 0..rows {
                    let mut s = 0.0f64;
                    for r in 0..rank {
                        s += mid_ref[r] * (b_t_f16[r * rows + row].to_f32() as f64);
                    }
                    expected_row[row_offset + row * row_step] += (scale as f64 * s) as f32;
                }
                for c in 0..out_stride {
                    let err = (got[m * out_stride + c] as f64 - expected_row[c] as f64).abs();
                    if err > max_err {
                        max_err = err;
                    }
                }
            }
            assert!(
                max_err < 1e-4,
                "LoRA Metal mismatch for M={m_len}, step={row_step}, off={row_offset}: max_err={max_err}"
            );
        }

        // Also test `swiglu_interleaved_f32`
        let out_dim = 512usize;
        let m_len = 5usize;
        let gu: Vec<f32> = (0..m_len * out_dim * 2)
            .map(|i| (((i * 23 + 1) % 83) as f32 - 41.0) * 0.1)
            .collect();
        let gu_buf = device.buffer_with_slice(&gu)?;
        let out_buf = device.alloc_shared(m_len * out_dim * 4)?;
        let sp = TestSwiGluParams {
            out_dim: out_dim as u32,
            num_tokens: m_len as u32,
            pad0: 0,
            pad1: 0,
        };
        let cb = queue.command_buffer()?;
        let enc = cb.compute_encoder()?;
        enc.set_pipeline(&p_swiglu);
        enc.set_buffer(0, &gu_buf, 0);
        enc.set_buffer(1, &out_buf, 0);
        enc.set_bytes(2, &sp);
        enc.dispatch_threadgroups(MtlSize::d2(out_dim.div_ceil(256), m_len), MtlSize::d1(256));
        enc.end();
        cb.commit_and_wait()?;
        let got_sw = out_buf.as_slice::<f32>();
        for m in 0..m_len {
            for i in 0..out_dim {
                let g = gu[m * out_dim * 2 + i * 2] as f64;
                let u = gu[m * out_dim * 2 + i * 2 + 1] as f64;
                let exp = (g / (1.0 + (-g).exp())) * u;
                let err = (got_sw[m * out_dim + i] as f64 - exp).abs();
                assert!(err < 1e-5, "swiglu_interleaved mismatch at ({m},{i}): err={err}");
            }
        }

        // Also test fused `lora_gate_up_swiglu_f16`
        let f_dim = 512usize;
        let f_m = 5usize;
        let f_r = 32usize;
        let f_mid_g: Vec<f32> = (0..f_m * f_r).map(|i| (((i * 11 + 3) % 61) as f32 - 30.0) * 0.03).collect();
        let f_mid_u: Vec<f32> = (0..f_m * f_r).map(|i| (((i * 19 + 5) % 67) as f32 - 33.0) * 0.03).collect();
        let f_bg: Vec<f16> = (0..f_r * f_dim).map(|i| f16::from_f32((((i * 13 + 7) % 79) as f32 - 39.0) * 0.002)).collect();
        let f_bu: Vec<f16> = (0..f_r * f_dim).map(|i| f16::from_f32((((i * 29 + 1) % 83) as f32 - 41.0) * 0.002)).collect();
        let mg_buf = device.buffer_with_slice(&f_mid_g)?;
        let mu_buf = device.buffer_with_slice(&f_mid_u)?;
        let bg_buf = device.buffer_with_slice(&f_bg.iter().map(|v| v.to_bits()).collect::<Vec<_>>())?;
        let bu_buf = device.buffer_with_slice(&f_bu.iter().map(|v| v.to_bits()).collect::<Vec<_>>())?;
        let f_out_buf = device.alloc_shared(f_m * f_dim * 4)?;
        let fp = TestLoraGateUpSwiGluParams {
            out_dim: f_dim as u32,
            num_tokens: f_m as u32,
            gate_rank: f_r as u32,
            up_rank: f_r as u32,
            gate_scale: 2.0,
            up_scale: 2.0,
            pad0: 0,
            pad1: 0,
        };
        let cb = queue.command_buffer()?;
        let enc = cb.compute_encoder()?;
        enc.set_pipeline(&p_fused_sw);
        enc.set_buffer(0, &gu_buf, 0);
        enc.set_buffer(1, &mg_buf, 0);
        enc.set_buffer(2, &bg_buf, 0);
        enc.set_buffer(3, &mu_buf, 0);
        enc.set_buffer(4, &bu_buf, 0);
        enc.set_buffer(5, &f_out_buf, 0);
        enc.set_bytes(6, &fp);
        enc.dispatch_threadgroups(MtlSize::d2(f_dim.div_ceil(64), f_m.div_ceil(4)), MtlSize::d1(64));
        enc.end();
        cb.commit_and_wait()?;
        let got_f = f_out_buf.as_slice::<f32>();
        for m in 0..f_m {
            for i in 0..f_dim {
                let mut dg = 0.0f64;
                let mut du = 0.0f64;
                for r in 0..f_r {
                    dg += (f_mid_g[m * f_r + r] as f64) * (f_bg[r * f_dim + i].to_f32() as f64);
                    du += (f_mid_u[m * f_r + r] as f64) * (f_bu[r * f_dim + i].to_f32() as f64);
                }
                let g = gu[m * f_dim * 2 + i * 2] as f64 + 2.0 * dg;
                let u = gu[m * f_dim * 2 + i * 2 + 1] as f64 + 2.0 * du;
                let exp = (g / (1.0 + (-g).exp())) * u;
                let err = (got_f[m * f_dim + i] as f64 - exp).abs();
                assert!(err < 1e-4, "lora_gate_up_swiglu_f16 mismatch at ({m},{i}): err={err}");
            }
        }
        Ok(())
    }
}
