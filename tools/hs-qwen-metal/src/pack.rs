use crate::format::*;
use crate::gguf::GgufFile;
use crate::lora::pack_lora_to_hslora;
use crate::neon_simd::*;
use crate::vocab::{ActiveVocabFilter, build_active_vocab};
use anyhow::{Context, Result, bail, ensure};
use half::f16;
use memmap2::Mmap;
use rayon::prelude::*;
use safetensors::{Dtype, SafeTensors, tensor::TensorView};
use std::{
    collections::HashMap,
    fs::File,
    io::{BufWriter, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};

struct ModelShardMmaps {
    mmaps: Vec<Mmap>,
    weight_map: Option<HashMap<String, usize>>,
}

impl ModelShardMmaps {
    fn open(model_dir: &Path) -> Result<Self> {
        let single = model_dir.join("model.safetensors");
        if single.exists() {
            let f = File::open(&single)
                .with_context(|| format!("failed to open {}", single.display()))?;
            let mmap = unsafe { Mmap::map(&f)? };
            return Ok(Self {
                mmaps: vec![mmap],
                weight_map: None,
            });
        }
        let index_path = model_dir.join("model.safetensors.index.json");
        ensure!(
            index_path.exists(),
            "neither model.safetensors nor model.safetensors.index.json found in {}",
            model_dir.display()
        );
        let idx_val: serde_json::Value = serde_json::from_slice(&std::fs::read(&index_path)?)
            .with_context(|| format!("invalid {}", index_path.display()))?;
        let wm_obj = idx_val
            .get("weight_map")
            .and_then(|v| v.as_object())
            .context("model.safetensors.index.json missing weight_map")?;

        let mut file_to_idx: HashMap<String, usize> = HashMap::new();
        let mut mmaps: Vec<Mmap> = Vec::new();
        let mut weight_map: HashMap<String, usize> = HashMap::with_capacity(wm_obj.len());
        for (tensor_name, shard_val) in wm_obj {
            let shard_rel = shard_val
                .as_str()
                .context("weight_map entry must be a filename string")?;
            let shard_idx = if let Some(&i) = file_to_idx.get(shard_rel) {
                i
            } else {
                let shard_path = model_dir.join(shard_rel);
                let f = File::open(&shard_path)
                    .with_context(|| format!("failed to open shard {}", shard_path.display()))?;
                let mm = unsafe { Mmap::map(&f)? };
                let idx = mmaps.len();
                mmaps.push(mm);
                file_to_idx.insert(shard_rel.to_string(), idx);
                idx
            };
            weight_map.insert(tensor_name.clone(), shard_idx);
        }
        Ok(Self {
            mmaps,
            weight_map: Some(weight_map),
        })
    }

    fn deserialize<'a>(&'a self) -> Result<TensorSource<'a>> {
        let mut shards = Vec::with_capacity(self.mmaps.len());
        for mm in &self.mmaps {
            shards.push(SafeTensors::deserialize(mm)?);
        }
        Ok(TensorSource {
            shards,
            weight_map: self.weight_map.as_ref(),
        })
    }
}

struct TensorSource<'a> {
    shards: Vec<SafeTensors<'a>>,
    weight_map: Option<&'a HashMap<String, usize>>,
}

impl<'a> TensorSource<'a> {
    fn from_single(st: SafeTensors<'a>) -> Self {
        Self {
            shards: vec![st],
            weight_map: None,
        }
    }

    fn tensor(&self, name: &str) -> Result<TensorView<'a>> {
        if let Some(wm) = self.weight_map {
            if let Some(&idx) = wm.get(name) {
                return self.shards[idx]
                    .tensor(name)
                    .with_context(|| format!("missing tensor {name} in shard {idx}"));
            }
        }
        for shard in &self.shards {
            if let Ok(t) = shard.tensor(name) {
                return Ok(t);
            }
        }
        bail!("missing tensor {name}")
    }

    fn contains(&self, name: &str) -> bool {
        if let Some(wm) = self.weight_map {
            if wm.contains_key(name) {
                return true;
            }
        }
        self.shards.iter().any(|s| s.tensor(name).is_ok())
    }
}

struct ParsedModelMeta {
    config: ModelConfig,
    layer_types: Vec<String>,
}

fn parse_model_config_json(
    model_dir: &Path,
    tokenizer: &tokenizers::Tokenizer,
    vocab_size: usize,
    hidden_size: usize,
    active_vocab_size: usize,
) -> Result<ParsedModelMeta> {
    let cfg_path = model_dir.join("config.json");
    ensure!(
        cfg_path.exists(),
        "config.json not found at {} (required for architecture metadata)",
        cfg_path.display()
    );
    let root: serde_json::Value = serde_json::from_slice(&std::fs::read(&cfg_path)?)
        .with_context(|| format!("failed to parse {}", cfg_path.display()))?;
    let tc = root.get("text_config").unwrap_or(&root);

    let req_usize = |key: &str| -> Result<usize> {
        tc.get(key)
            .or_else(|| root.get(key))
            .and_then(|v| v.as_u64())
            .map(|v| v as usize)
            .with_context(|| format!("config.json missing required integer field '{key}'"))
    };
    let opt_usize = |key: &str| -> Option<usize> {
        tc.get(key)
            .or_else(|| root.get(key))
            .and_then(|v| v.as_u64())
            .map(|v| v as usize)
    };
    let opt_f64 = |key: &str| -> Option<f64> {
        tc.get(key)
            .or_else(|| root.get(key))
            .and_then(|v| v.as_f64())
    };

    let cfg_hidden = opt_usize("hidden_size").unwrap_or(hidden_size);
    ensure!(
        cfg_hidden == hidden_size,
        "config.json hidden_size ({cfg_hidden}) != embed_tokens cols ({hidden_size})"
    );
    let intermediate_size = req_usize("intermediate_size")?;
    let num_hidden_layers = req_usize("num_hidden_layers")?;
    let num_attention_heads = req_usize("num_attention_heads")?;
    let num_key_value_heads = req_usize("num_key_value_heads")?;
    let head_dim = opt_usize("head_dim").unwrap_or(hidden_size / num_attention_heads);

    let rope_params = tc.get("rope_parameters").or_else(|| root.get("rope_parameters"));
    let partial_rotary_factor = rope_params
        .and_then(|rp| rp.get("partial_rotary_factor"))
        .and_then(|v| v.as_f64())
        .or_else(|| opt_f64("partial_rotary_factor"))
        .unwrap_or(1.0);
    let rotary_dim = opt_usize("rotary_dim")
        .unwrap_or_else(|| ((head_dim as f64) * partial_rotary_factor).round() as usize);
    let rope_theta = rope_params
        .and_then(|rp| rp.get("rope_theta"))
        .and_then(|v| v.as_f64())
        .or_else(|| opt_f64("rope_theta"))
        .unwrap_or(10_000.0) as f32;
    let rms_norm_eps = opt_f64("rms_norm_eps").unwrap_or(1e-6) as f32;

    let linear_num_key_heads = opt_usize("linear_num_key_heads").unwrap_or(num_attention_heads);
    let linear_num_value_heads = opt_usize("linear_num_value_heads").unwrap_or(num_attention_heads * 2);
    let linear_key_head_dim = opt_usize("linear_key_head_dim").unwrap_or(128);
    let linear_value_head_dim = opt_usize("linear_value_head_dim").unwrap_or(128);
    let linear_conv_kernel_dim = opt_usize("linear_conv_kernel_dim").unwrap_or(4);

    let eos_token_id = tc
        .get("eos_token_id")
        .or_else(|| root.get("eos_token_id"))
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_array().and_then(|a| a.first()).and_then(|x| x.as_u64()))
        })
        .map(|v| v as u32)
        .or_else(|| tokenizer.token_to_id("<|endoftext|>"))
        .or_else(|| tokenizer.token_to_id("<|im_end|>"))
        .context("could not resolve eos_token_id from config.json or tokenizer.json")?;

    let interval = opt_usize("full_attention_interval").unwrap_or(4).max(1);
    let layers_per_superblock = if num_hidden_layers % interval == 0 {
        interval
    } else if num_hidden_layers % 4 == 0 {
        4
    } else {
        1
    };

    let layer_types: Vec<String> = tc
        .get("layer_types")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();

    Ok(ParsedModelMeta {
        config: ModelConfig {
            hidden_size,
            intermediate_size,
            num_hidden_layers,
            vocab_size,
            active_vocab_size,
            num_attention_heads,
            num_key_value_heads,
            head_dim,
            rotary_dim,
            rope_theta,
            rms_norm_eps,
            linear_num_key_heads,
            linear_num_value_heads,
            linear_key_head_dim,
            linear_value_head_dim,
            linear_conv_kernel_dim,
            eos_token_id,
            layers_per_superblock,
        },
        layer_types,
    })
}

static LORA_FUSED_COUNT: AtomicUsize = AtomicUsize::new(0);

const TENSOR_ALIGN: usize = 256;
const HEADER_RESERVED_BYTES: usize = 32 * APPLE_PAGE_SIZE; // 512 KiB page-aligned header slot

pub struct PackOptions<'a> {
    pub model_dir: &'a Path,
    pub mtp_safetensors: Option<&'a Path>,
    pub lora_safetensors: Option<&'a Path>,
    pub lora_scale: Option<f32>,
    pub lora_fuse_q4: bool,
    pub include_vision: bool,
    pub output_hsw: &'a Path,
    pub vocab_filter: ActiveVocabFilter,
}

pub struct PackGgufOptions<'a> {
    pub gguf_path: &'a Path,
    pub mmproj_path: Option<&'a Path>,
    pub mtp_donor_hsw: Option<&'a Path>,
    pub config_dir: &'a Path,
    pub output_hsw: &'a Path,
    pub vocab_filter: ActiveVocabFilter,
}

pub struct UpdateMtpOptions<'a> {
    pub input_hsw: &'a Path,
    pub mtp_safetensors: &'a Path,
    pub output_hsw: &'a Path,
    pub vocab_filter: Option<ActiveVocabFilter>,
}

struct SegmentBuffer {
    buf: Vec<u8>,
}

impl SegmentBuffer {
    fn with_capacity(cap: usize) -> Self {
        Self {
            buf: Vec::with_capacity(cap),
        }
    }

    fn push_aligned(&mut self, bytes: &[u8], rows: usize, cols: usize) -> TensorSlice {
        let aligned_off = align_up(self.buf.len(), TENSOR_ALIGN);
        if aligned_off > self.buf.len() {
            self.buf.resize(aligned_off, 0);
        }
        self.buf.extend_from_slice(bytes);
        TensorSlice {
            offset: aligned_off,
            len: bytes.len(),
            rows,
            cols,
        }
    }

    fn push_u32_slice(&mut self, data: &[u32], rows: usize, cols: usize) -> TensorSlice {
        let bytes = unsafe {
            std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), std::mem::size_of_val(data))
        };
        self.push_aligned(bytes, rows, cols)
    }

    fn push_u16_slice(&mut self, data: &[u16], rows: usize, cols: usize) -> TensorSlice {
        let bytes = unsafe {
            std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), std::mem::size_of_val(data))
        };
        self.push_aligned(bytes, rows, cols)
    }

    fn push_f32_slice(&mut self, data: &[f32], rows: usize, cols: usize) -> TensorSlice {
        let bytes = unsafe {
            std::slice::from_raw_parts(data.as_ptr().cast::<u8>(), std::mem::size_of_val(data))
        };
        self.push_aligned(bytes, rows, cols)
    }

    fn finish_page_aligned(mut self) -> Vec<u8> {
        let padded = align_up(self.buf.len().max(1), APPLE_PAGE_SIZE);
        self.buf.resize(padded, 0);
        self.buf
    }
}

fn tensor_to_f32_vec(t: &TensorView<'_>, offset: f32) -> Result<Vec<f32>> {
    let numel: usize = t.shape().iter().product();
    let mut out = vec![0.0f32; numel];
    match t.dtype() {
        Dtype::BF16 => {
            let u16s = bytes_to_u16_vec(t.data());
            bf16_to_f32_offset_neon(&u16s, offset, &mut out);
        }
        Dtype::F16 => {
            for (i, chunk) in t.data().chunks_exact(2).enumerate() {
                out[i] = f16::from_bits(u16::from_le_bytes([chunk[0], chunk[1]])).to_f32() + offset;
            }
        }
        Dtype::F32 => {
            for (i, chunk) in t.data().chunks_exact(4).enumerate() {
                out[i] = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]) + offset;
            }
        }
        other => bail!("unsupported float tensor dtype: {other:?}"),
    }
    Ok(out)
}

fn tensor_to_f16_bits(t: &TensorView<'_>) -> Result<Vec<u16>> {
    let f32s = tensor_to_f32_vec(t, 0.0)?;
    Ok(f32s.into_iter().map(|x| f16::from_f32(x).to_bits()).collect())
}

#[inline]
fn bytes_to_u16_vec(bytes: &[u8]) -> Vec<u16> {
    assert_eq!(bytes.len() % 2, 0);
    let mut out = vec![0u16; bytes.len() / 2];
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out.as_mut_ptr().cast::<u8>(), bytes.len());
    }
    out
}

#[inline]
fn bytes_to_u32_vec(bytes: &[u8]) -> Vec<u32> {
    assert_eq!(bytes.len() % 4, 0);
    let mut out = vec![0u32; bytes.len() / 4];
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out.as_mut_ptr().cast::<u8>(), bytes.len());
    }
    out
}

/// Raw unpacked Q4G64 matrix (`weights_u32: [rows, cols/8]`, `sb_f16x2: [rows, cols/64 * 2]`).
struct RawQ4Matrix {
    rows: usize,
    cols: usize,
    weights: Vec<u32>,
    sb_f16x2: Vec<u16>,
}

impl RawQ4Matrix {
    fn from_safetensors(
        st: &TensorSource<'_>,
        prefix: &str,
        lora: Option<(&SafeTensors<'_>, f32)>,
    ) -> Result<Self> {
        let w_key = format!("{prefix}.weight");
        let s_key = format!("{prefix}.scales");
        let b_key = format!("{prefix}.biases");

        let w_t = st
            .tensor(&w_key)
            .with_context(|| format!("missing tensor {w_key}"))?;

        let mut mat = if w_t.dtype() == Dtype::U32 {
            let s_t = st
                .tensor(&s_key)
                .with_context(|| format!("missing tensor {s_key}"))?;
            let b_t = st
                .tensor(&b_key)
                .with_context(|| format!("missing tensor {b_key}"))?;

            let rows = w_t.shape()[0];
            let words_per_row = w_t.shape()[1];
            let cols = words_per_row * 8;
            let groups = cols / QUANT_GROUP_SIZE;
            ensure!(
                s_t.shape() == [rows, groups] && b_t.shape() == [rows, groups],
                "shape mismatch on {prefix}: w={:?}, s={:?}, b={:?}",
                w_t.shape(),
                s_t.shape(),
                b_t.shape()
            );

            let weights = bytes_to_u32_vec(w_t.data());
            let mut sb_f16x2 = vec![0u16; rows * groups * 2];
            match (s_t.dtype(), b_t.dtype()) {
                (Dtype::BF16, Dtype::BF16) => {
                    let s16 = bytes_to_u16_vec(s_t.data());
                    let b16 = bytes_to_u16_vec(b_t.data());
                    pack_bf16_scales_biases_to_f16x2_neon(&s16, &b16, &mut sb_f16x2);
                }
                (Dtype::F16, Dtype::F16) => {
                    let s16 = bytes_to_u16_vec(s_t.data());
                    let b16 = bytes_to_u16_vec(b_t.data());
                    for i in 0..s16.len() {
                        sb_f16x2[i * 2] = s16[i];
                        sb_f16x2[i * 2 + 1] = b16[i];
                    }
                }
                _ => {
                    let sf = tensor_to_f32_vec(&s_t, 0.0)?;
                    let bf = tensor_to_f32_vec(&b_t, 0.0)?;
                    for i in 0..sf.len() {
                        sb_f16x2[i * 2] = f16::from_f32(sf[i]).to_bits();
                        sb_f16x2[i * 2 + 1] = f16::from_f32(bf[i]).to_bits();
                    }
                }
            }
            Self {
                rows,
                cols,
                weights,
                sb_f16x2,
            }
        } else {
            // Unquantized BF16 / F16 / F32 matrix (e.g. `mtp.fc.weight [2560, 5120]`):
            // Quantize row-by-row to Q4G64 using ARM64 NEON!
            let rows = w_t.shape()[0];
            let cols = w_t.shape()[1];
            ensure!(
                cols % QUANT_GROUP_SIZE == 0,
                "unquantized tensor {w_key} cols={cols} not divisible by 64"
            );
            let f32s = tensor_to_f32_vec(&w_t, 0.0)?;
            let words_per_row = cols / 8;
            let sb_per_row = (cols / QUANT_GROUP_SIZE) * 2;
            let mut weights = vec![0u32; rows * words_per_row];
            let mut sb_f16x2 = vec![0u16; rows * sb_per_row];
            weights
                .par_chunks_mut(words_per_row)
                .zip(sb_f16x2.par_chunks_mut(sb_per_row))
                .enumerate()
                .for_each(|(r, (w_row, sb_row))| {
                    quantize_f32_row_to_q4g64_neon(
                        &f32s[r * cols..(r + 1) * cols],
                        w_row,
                        sb_row,
                    );
                });
            Self {
                rows,
                cols,
                weights,
                sb_f16x2,
            }
        };

        if let Some((lora_st, scale)) = lora {
            mat.maybe_apply_lora(lora_st, prefix, scale)?;
        }
        Ok(mat)
    }

    /// Applies offline LoRA rank-R fusion (`W' = Quant_Q4G64(Dequant(W) + scale * B @ A)`) using ARM64 NEON
    /// if a matching adapter pair exists in `lora_st` (supports both MLX-LM `lora_a`/`lora_b` and PEFT `lora_A.weight`/`lora_B.weight`).
    fn maybe_apply_lora(
        &mut self,
        lora_st: &SafeTensors<'_>,
        prefix: &str,
        scale: f32,
    ) -> Result<()> {
        let no_lang = prefix.replacen("language_model.", "", 1);
        let candidates = [
            (format!("{prefix}.lora_a"), format!("{prefix}.lora_b")),
            (
                format!("{prefix}.lora_A.weight"),
                format!("{prefix}.lora_B.weight"),
            ),
            (format!("{no_lang}.lora_a"), format!("{no_lang}.lora_b")),
            (
                format!("{no_lang}.lora_A.weight"),
                format!("{no_lang}.lora_B.weight"),
            ),
            (
                format!("base_model.model.{no_lang}.lora_A.weight"),
                format!("base_model.model.{no_lang}.lora_B.weight"),
            ),
            (
                format!("base_model.model.{prefix}.lora_A.weight"),
                format!("base_model.model.{prefix}.lora_B.weight"),
            ),
        ];
        let mut found = None;
        for (ka, kb) in &candidates {
            if let (Ok(ta), Ok(tb)) = (lora_st.tensor(ka), lora_st.tensor(kb)) {
                found = Some((ta, tb, ka.clone()));
                break;
            }
        }
        let Some((ta, tb, key_used)) = found else {
            return Ok(());
        };

        let a_f32 = tensor_to_f32_vec(&ta, 0.0)?;
        let b_f32 = tensor_to_f32_vec(&tb, 0.0)?;
        let rows = self.rows;
        let cols = self.cols;

        // Normalize `a_col_major[col * rank + r]` and `b_row_major[row * rank + r]` so row update is `dot_f32_neon(b_row, a_col)`!
        let (rank, a_by_col, b_by_row) =
            if ta.shape().len() == 2 && ta.shape()[0] == cols && tb.shape()[1] == rows {
                // MLX-LM layout: lora_a = [cols, rank], lora_b = [rank, rows]
                let rank = ta.shape()[1];
                let mut b_tr = vec![0.0f32; rows * rank];
                for r_idx in 0..rank {
                    for row in 0..rows {
                        b_tr[row * rank + r_idx] = b_f32[r_idx * rows + row];
                    }
                }
                (rank, a_f32, b_tr)
            } else if ta.shape().len() == 2 && ta.shape()[1] == cols && tb.shape()[0] == rows {
                // PEFT layout: lora_A = [rank, cols], lora_B = [rows, rank]
                let rank = ta.shape()[0];
                let mut a_tr = vec![0.0f32; cols * rank];
                for r_idx in 0..rank {
                    for col in 0..cols {
                        a_tr[col * rank + r_idx] = a_f32[r_idx * cols + col];
                    }
                }
                (rank, a_tr, b_f32)
            } else {
                bail!(
                    "unexpected LoRA shapes for {key_used}: A={:?}, B={:?} (expected rows={rows}, cols={cols})",
                    ta.shape(),
                    tb.shape()
                );
            };

        LORA_FUSED_COUNT.fetch_add(1, Ordering::Relaxed);
        eprintln!(
            "  [LoRA] Fusing {key_used} (rank={rank}, scale={scale:.4}) into [{rows}, {cols}] via NEON..."
        );
        let words_per_row = cols / 8;
        let sb_per_row = (cols / QUANT_GROUP_SIZE) * 2;
        self.weights
            .par_chunks_mut(words_per_row)
            .zip(self.sb_f16x2.par_chunks_mut(sb_per_row))
            .enumerate()
            .for_each(|(row, (w_row, sb_row))| {
                let mut row_f32 = vec![0.0f32; cols];
                dequant_q4g64_row_to_f32_neon(w_row, sb_row, &mut row_f32);
                let b_row = &b_by_row[row * rank..(row + 1) * rank];
                for col in 0..cols {
                    let a_col = &a_by_col[col * rank..(col + 1) * rank];
                    row_f32[col] += scale * dot_f32_neon(b_row, a_col);
                }
                quantize_f32_row_to_q4g64_neon(&row_f32, w_row, sb_row);
            });
        Ok(())
    }

    fn vconcat(parts: &[Self]) -> Self {
        let cols = parts[0].cols;
        let mut rows = 0;
        let mut w_total = 0;
        let mut sb_total = 0;
        for p in parts {
            assert_eq!(p.cols, cols);
            rows += p.rows;
            w_total += p.weights.len();
            sb_total += p.sb_f16x2.len();
        }
        let mut weights = Vec::with_capacity(w_total);
        let mut sb_f16x2 = Vec::with_capacity(sb_total);
        for p in parts {
            weights.extend_from_slice(&p.weights);
            sb_f16x2.extend_from_slice(&p.sb_f16x2);
        }
        Self {
            rows,
            cols,
            weights,
            sb_f16x2,
        }
    }

    fn row_interleave(a: &Self, b: &Self) -> Self {
        assert_eq!(a.rows, b.rows);
        assert_eq!(a.cols, b.cols);
        let rows = a.rows * 2;
        let cols = a.cols;
        let w_stride = cols / 8;
        let sb_stride = (cols / QUANT_GROUP_SIZE) * 2;
        let mut weights = Vec::with_capacity(rows * w_stride);
        let mut sb_f16x2 = Vec::with_capacity(rows * sb_stride);
        for r in 0..a.rows {
            weights.extend_from_slice(&a.weights[r * w_stride..(r + 1) * w_stride]);
            weights.extend_from_slice(&b.weights[r * w_stride..(r + 1) * w_stride]);
            sb_f16x2.extend_from_slice(&a.sb_f16x2[r * sb_stride..(r + 1) * sb_stride]);
            sb_f16x2.extend_from_slice(&b.sb_f16x2[r * sb_stride..(r + 1) * sb_stride]);
        }
        Self {
            rows,
            cols,
            weights,
            sb_f16x2,
        }
    }

    fn gather_rows(&self, row_ids: &[u32]) -> Self {
        let cols = self.cols;
        let w_stride = cols / 8;
        let sb_stride = (cols / QUANT_GROUP_SIZE) * 2;
        let mut weights = Vec::with_capacity(row_ids.len() * w_stride);
        let mut sb_f16x2 = Vec::with_capacity(row_ids.len() * sb_stride);
        for &rid in row_ids {
            let r = rid as usize;
            assert!(r < self.rows, "token id {r} out of embed bounds {}", self.rows);
            weights.extend_from_slice(&self.weights[r * w_stride..(r + 1) * w_stride]);
            sb_f16x2.extend_from_slice(&self.sb_f16x2[r * sb_stride..(r + 1) * sb_stride]);
        }
        Self {
            rows: row_ids.len(),
            cols,
            weights,
            sb_f16x2,
        }
    }

    /// Permutes contiguous row blocks of size `block_rows` using `perm[dst_blk] = src_blk`.
    fn permute_row_blocks(&self, perm: &[usize], block_rows: usize) -> Self {
        assert_eq!(self.rows, perm.len() * block_rows);
        let cols = self.cols;
        let w_stride = cols / 8;
        let sb_stride = (cols / QUANT_GROUP_SIZE) * 2;
        let mut weights = Vec::with_capacity(self.weights.len());
        let mut sb_f16x2 = Vec::with_capacity(self.sb_f16x2.len());
        for &src_blk in perm {
            let r0 = src_blk * block_rows;
            let r1 = r0 + block_rows;
            weights.extend_from_slice(&self.weights[r0 * w_stride..r1 * w_stride]);
            sb_f16x2.extend_from_slice(&self.sb_f16x2[r0 * sb_stride..r1 * sb_stride]);
        }
        Self {
            rows: self.rows,
            cols,
            weights,
            sb_f16x2,
        }
    }

    /// Permutes contiguous column blocks of size `block_cols` (must be multiple of 64) using `perm[dst_blk] = src_blk`.
    fn permute_col_blocks(&self, perm: &[usize], block_cols: usize) -> Self {
        assert_eq!(self.cols, perm.len() * block_cols);
        assert_eq!(block_cols % QUANT_GROUP_SIZE, 0);
        let w_stride = self.cols / 8;
        let sb_stride = (self.cols / QUANT_GROUP_SIZE) * 2;
        let w_blk = block_cols / 8;
        let sb_blk = (block_cols / QUANT_GROUP_SIZE) * 2;
        let mut weights = Vec::with_capacity(self.weights.len());
        let mut sb_f16x2 = Vec::with_capacity(self.sb_f16x2.len());
        for r in 0..self.rows {
            let wr = &self.weights[r * w_stride..(r + 1) * w_stride];
            let sbr = &self.sb_f16x2[r * sb_stride..(r + 1) * sb_stride];
            for &src_blk in perm {
                weights.extend_from_slice(&wr[src_blk * w_blk..(src_blk + 1) * w_blk]);
                sb_f16x2.extend_from_slice(&sbr[src_blk * sb_blk..(src_blk + 1) * sb_blk]);
            }
        }
        Self {
            rows: self.rows,
            cols: self.cols,
            weights,
            sb_f16x2,
        }
    }

    fn emit(&self, seg: &mut SegmentBuffer) -> Q4G64Desc {
        let weights = seg.push_u32_slice(&self.weights, self.rows, self.cols / 8);
        let scales_biases =
            seg.push_u16_slice(&self.sb_f16x2, self.rows, (self.cols / QUANT_GROUP_SIZE) * 2);
        Q4G64Desc {
            weights,
            scales_biases,
        }
    }

    fn from_gguf(gguf: &GgufFile, name: &str) -> Result<Self> {
        Self::from_gguf_rows(gguf, name, 0, None)
    }

    fn from_gguf_rows(
        gguf: &GgufFile,
        name: &str,
        row_start: usize,
        row_count: Option<usize>,
    ) -> Result<Self> {
        let (rows, cols, weights, sb_f16x2) =
            gguf.read_q4g64_rows(name, row_start, row_count, quantize_f32_row_to_q4g64_neon)?;
        Ok(Self {
            rows,
            cols,
            weights,
            sb_f16x2,
        })
    }
}

fn pack_full_gqa_layer(
    st: &TensorSource<'_>,
    layer_prefix: &str,
    layer_idx: usize,
    norm_offset: f32,
    lora: Option<(&SafeTensors<'_>, f32)>,
    seg: &mut SegmentBuffer,
) -> Result<FullGqaLayerDesc> {
    let in_norm_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.input_layernorm.weight"))?,
        norm_offset,
    )?;
    let post_norm_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.post_attention_layernorm.weight"))?,
        norm_offset,
    )?;
    let q_norm_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.self_attn.q_norm.weight"))?,
        norm_offset,
    )?;
    let k_norm_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.self_attn.k_norm.weight"))?,
        norm_offset,
    )?;

    let q_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.self_attn.q_proj"), lora)?;
    let k_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.self_attn.k_proj"), lora)?;
    let v_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.self_attn.v_proj"), lora)?;
    let qkvg_mat = RawQ4Matrix::vconcat(&[q_mat, k_mat, v_mat]);
    let o_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.self_attn.o_proj"), lora)?;

    let gate_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.mlp.gate_proj"), lora)?;
    let up_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.mlp.up_proj"), lora)?;
    let gate_up_mat = RawQ4Matrix::row_interleave(&gate_mat, &up_mat);
    let down_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.mlp.down_proj"), lora)?;

    Ok(FullGqaLayerDesc {
        layer_idx,
        input_norm: seg.push_f32_slice(&in_norm_v, in_norm_v.len(), 1),
        post_attn_norm: seg.push_f32_slice(&post_norm_v, post_norm_v.len(), 1),
        w_qkvg: qkvg_mat.emit(seg),
        q_norm_w: seg.push_f32_slice(&q_norm_v, q_norm_v.len(), 1),
        k_norm_w: seg.push_f32_slice(&k_norm_v, k_norm_v.len(), 1),
        w_o: o_mat.emit(seg),
        w_gate_up: gate_up_mat.emit(seg),
        w_down: down_mat.emit(seg),
    })
}

fn pack_deltanet_layer(
    st: &TensorSource<'_>,
    layer_prefix: &str,
    layer_idx: usize,
    cfg: &ModelConfig,
    norm_offset: f32,
    lora: Option<(&SafeTensors<'_>, f32)>,
    seg: &mut SegmentBuffer,
) -> Result<DeltaNetLayerDesc> {
    let in_norm_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.input_layernorm.weight"))?,
        norm_offset,
    )?;
    let post_norm_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.post_attention_layernorm.weight"))?,
        norm_offset,
    )?;

    let qkv_mat =
        RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.linear_attn.in_proj_qkv"), lora)?;
    let z_mat =
        RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.linear_attn.in_proj_z"), lora)?;
    let a_mat =
        RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.linear_attn.in_proj_a"), lora)?;
    let b_mat =
        RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.linear_attn.in_proj_b"), lora)?;
    let delta_in_mat = RawQ4Matrix::vconcat(&[qkv_mat, z_mat, a_mat, b_mat]);

    let conv_t = st.tensor(&format!("{layer_prefix}.linear_attn.conv1d.weight"))?;
    let conv_f16 = tensor_to_f16_bits(&conv_t)?;
    let conv_dim = cfg.linear_num_key_heads * cfg.linear_key_head_dim * 2
        + cfg.linear_num_value_heads * cfg.linear_value_head_dim;
    let conv_k = cfg.linear_conv_kernel_dim;
    ensure!(
        conv_f16.len() == conv_dim * conv_k,
        "unexpected conv1d.weight len {} on layer {layer_idx} (expected {}x{})",
        conv_f16.len(),
        conv_dim,
        conv_k
    );

    let a_log_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.linear_attn.A_log"))?,
        0.0,
    )?;
    let dt_bias_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.linear_attn.dt_bias"))?,
        0.0,
    )?;
    // `Qwen3NextRMSNormGated` is ALWAYS initialized to ones (no +1.0 offset even in raw PyTorch!)
    let delta_norm_v = tensor_to_f32_vec(
        &st.tensor(&format!("{layer_prefix}.linear_attn.norm.weight"))?,
        0.0,
    )?;

    let out_mat =
        RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.linear_attn.out_proj"), lora)?;
    let gate_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.mlp.gate_proj"), lora)?;
    let up_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.mlp.up_proj"), lora)?;
    let gate_up_mat = RawQ4Matrix::row_interleave(&gate_mat, &up_mat);
    let down_mat = RawQ4Matrix::from_safetensors(st, &format!("{layer_prefix}.mlp.down_proj"), lora)?;

    Ok(DeltaNetLayerDesc {
        layer_idx,
        input_norm: seg.push_f32_slice(&in_norm_v, in_norm_v.len(), 1),
        post_attn_norm: seg.push_f32_slice(&post_norm_v, post_norm_v.len(), 1),
        w_delta_in: delta_in_mat.emit(seg),
        conv1d_w: seg.push_u16_slice(&conv_f16, conv_dim, conv_k),
        a_log: seg.push_f32_slice(&a_log_v, a_log_v.len(), 1),
        dt_bias: seg.push_f32_slice(&dt_bias_v, dt_bias_v.len(), 1),
        delta_norm_w: seg.push_f32_slice(&delta_norm_v, delta_norm_v.len(), 1),
        w_delta_out: out_mat.emit(seg),
        w_gate_up: gate_up_mat.emit(seg),
        w_down: down_mat.emit(seg),
    })
}

fn copy_slice_from_donor(seg: &mut SegmentBuffer, src_base: &[u8], s: TensorSlice) -> TensorSlice {
    seg.push_aligned(&src_base[s.offset..s.offset + s.len], s.rows, s.cols)
}

fn copy_q4_from_donor(seg: &mut SegmentBuffer, src_base: &[u8], q: Q4G64Desc) -> Q4G64Desc {
    Q4G64Desc {
        weights: copy_slice_from_donor(seg, src_base, q.weights),
        scales_biases: copy_slice_from_donor(seg, src_base, q.scales_biases),
    }
}

fn resolve_lora_file_and_scale(path: &Path, fallback_scale: f32) -> Result<(PathBuf, f32)> {
    let (st_path, cfg_dir) = if path.is_dir() {
        let peft = path.join("adapter_model.safetensors");
        let mlx = path.join("adapters.safetensors");
        if peft.exists() {
            (peft, Some(path))
        } else if mlx.exists() {
            (mlx, Some(path))
        } else {
            bail!("no adapter_model.safetensors or adapters.safetensors inside {}", path.display());
        }
    } else {
        (path.to_path_buf(), path.parent())
    };

    let mut scale = fallback_scale;
    if let Some(dir) = cfg_dir {
        let cfg_path = dir.join("adapter_config.json");
        if cfg_path.exists() {
            if let Ok(bytes) = std::fs::read(&cfg_path) {
                if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes) {
                    if let (Some(alpha), Some(r)) = (
                        v.get("lora_alpha").and_then(|x| x.as_f64()),
                        v.get("r").and_then(|x| x.as_f64()),
                    ) {
                        if r > 0.0 {
                            scale = (alpha / r) as f32;
                            eprintln!(
                                "[PACK] Auto-detected PEFT adapter_config.json: r={}, lora_alpha={} -> scale={scale:.4}",
                                r as usize, alpha
                            );
                        }
                    }
                }
            }
        }
    }
    Ok((st_path, scale))
}

pub fn pack_qwen35_to_hsw(opts: &PackOptions<'_>) -> Result<HswManifest> {
    LORA_FUSED_COUNT.store(0, Ordering::Relaxed);
    let tokenizer_path = opts.model_dir.join("tokenizer.json");
    ensure!(
        tokenizer_path.exists(),
        "tokenizer.json not found at {}",
        tokenizer_path.display()
    );

    let shard_mmaps = ModelShardMmaps::open(opts.model_dir)?;
    let main_st = shard_mmaps.deserialize()?;

    let resolved_lora = if opts.lora_fuse_q4 {
        match opts.lora_safetensors {
            Some(p) => Some(resolve_lora_file_and_scale(p, opts.lora_scale.unwrap_or(2.0))?),
            None => None,
        }
    } else {
        None
    };
    let lora_mmap = if let Some((ref p, _)) = resolved_lora {
        let f = File::open(p).with_context(|| format!("failed to open LoRA {}", p.display()))?;
        Some(unsafe { Mmap::map(&f)? })
    } else {
        None
    };
    let lora_st = match &lora_mmap {
        Some(m) => Some(SafeTensors::deserialize(m)?),
        None => None,
    };
    let eff_lora_scale = resolved_lora
        .as_ref()
        .map(|(_, s)| *s)
        .unwrap_or_else(|| opts.lora_scale.unwrap_or(2.0));
    let lora_ref = lora_st.as_ref().map(|s| (s, eff_lora_scale));

    // Detect model prefix (`language_model.model` for MLX VLM, `model.language_model` for HF VLM, or `model` for text-only)
    let root_prefix = if main_st.contains("language_model.model.embed_tokens.weight") {
        "language_model.model"
    } else if main_st.contains("model.language_model.embed_tokens.weight") {
        "model.language_model"
    } else {
        "model"
    };

    // Detect whether MLX already sanitized RMSNorm (+1.0) via conv1d.weight shape `[C, K, 1]` vs `[C, 1, K]`
    let already_sanitized = if let Ok(conv0) =
        main_st.tensor(&format!("{root_prefix}.layers.0.linear_attn.conv1d.weight"))
    {
        conv0.shape().last().copied() == Some(1)
    } else {
        // Pure full-attention fallback: detect via mean of `layers.0.input_layernorm.weight`
        let ln0 = tensor_to_f32_vec(
            &main_st.tensor(&format!("{root_prefix}.layers.0.input_layernorm.weight"))?,
            0.0,
        )?;
        let mean_ln = ln0.iter().sum::<f32>() / (ln0.len().max(1) as f32);
        mean_ln > 0.5
    };
    let main_norm_offset = if already_sanitized { 0.0 } else { 1.0 };

    let embed_mat = RawQ4Matrix::from_safetensors(
        &main_st,
        &format!("{root_prefix}.embed_tokens"),
        lora_ref,
    )?;
    let vocab_size = embed_mat.rows;
    let hidden_size = embed_mat.cols;
    let lm_head_prefix = if main_st.contains("language_model.lm_head.weight") {
        Some("language_model.lm_head")
    } else if main_st.contains("lm_head.weight") {
        Some("lm_head")
    } else {
        None
    };

    let (tokenizer, active_ids) =
        build_active_vocab(&tokenizer_path, vocab_size, opts.vocab_filter)?;
    let parsed_meta = parse_model_config_json(
        opts.model_dir,
        &tokenizer,
        vocab_size,
        hidden_size,
        active_ids.len(),
    )?;
    let cfg = parsed_meta.config;
    eprintln!(
        "[PACK] Model config: layers={} hidden={} inter={} q_heads={} kv_heads={} head_dim={} rotary={} vocab={}/{} norm_offset={main_norm_offset} tied_lm_head={}",
        cfg.num_hidden_layers,
        cfg.hidden_size,
        cfg.intermediate_size,
        cfg.num_attention_heads,
        cfg.num_key_value_heads,
        cfg.head_dim,
        cfg.rotary_dim,
        active_ids.len(),
        vocab_size,
        lm_head_prefix.is_none()
    );

    if let Some(parent) = opts.output_hsw.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let out_file = File::create(opts.output_hsw)
        .with_context(|| format!("failed to create {}", opts.output_hsw.display()))?;
    let mut writer = BufWriter::with_capacity(8 * 1024 * 1024, out_file);

    // Reserve header slot at file offset 0
    writer.write_all(&vec![0u8; HEADER_RESERVED_BYTES])?;
    let mut cursor = HEADER_RESERVED_BYTES;

    // 1. CPU Embed Segment (kept strictly on CPU mmap, 0 bytes wired GPU RAM; holds untied lm_head if present)
    let (cpu_embed, head_mat) = {
        let embed_bytes_est = embed_mat.weights.len() * 4 + embed_mat.sb_f16x2.len() * 2 + 65_536;
        let cap = if lm_head_prefix.is_some() {
            embed_bytes_est * 2
        } else {
            embed_bytes_est
        };
        let mut seg = SegmentBuffer::with_capacity(cap);
        let embed_desc = embed_mat.emit(&mut seg);
        let (lm_head_full, head_mat) = if let Some(prefix) = lm_head_prefix {
            drop(embed_mat);
            let mat = RawQ4Matrix::from_safetensors(&main_st, prefix, lora_ref)?;
            ensure!(
                mat.rows == vocab_size && mat.cols == hidden_size,
                "untied {prefix} shape [{}x{}] != embed_tokens [{vocab_size}x{hidden_size}]",
                mat.rows,
                mat.cols
            );
            let desc = mat.emit(&mut seg);
            (Some(desc), mat)
        } else {
            (None, embed_mat)
        };
        let bytes = seg.finish_page_aligned();
        let file_offset = cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        cursor += byte_len;
        (
            CpuEmbedSegment {
                file_offset,
                byte_len,
                embed_full: embed_desc,
                lm_head_full,
            },
            head_mat,
        )
    };

    // 2. Shared GPU Segment (final_norm + active_token_ids + active_lm_head + optional Native MTP)
    let shared_gpu = {
        let mut seg = SegmentBuffer::with_capacity(300 * 1024 * 1024);
        let final_norm_v = tensor_to_f32_vec(
            &main_st.tensor(&format!("{root_prefix}.norm.weight"))?,
            main_norm_offset,
        )?;
        let final_norm = seg.push_f32_slice(&final_norm_v, final_norm_v.len(), 1);
        let active_token_ids = seg.push_u32_slice(&active_ids, active_ids.len(), 1);

        let active_head_mat = head_mat.gather_rows(&active_ids);
        let active_lm_head = active_head_mat.emit(&mut seg);

        let mtp = if let Some(mtp_path) = opts.mtp_safetensors {
            ensure!(
                mtp_path.exists(),
                "MTP path not found at {}",
                mtp_path.display()
            );
            if mtp_path.extension().and_then(|e| e.to_str()) == Some("hsw") {
                let (donor_man, donor_mmap) = load_hsw_mmap(mtp_path)?;
                let donor_mtp = donor_man
                    .shared_gpu
                    .mtp
                    .context("donor .hsw file does not contain an MTP head")?;
                let src_base = &donor_mmap[donor_man.shared_gpu.file_offset
                    ..donor_man.shared_gpu.file_offset + donor_man.shared_gpu.byte_len];
                eprintln!(
                    "[PACK] Transplanting pre-quantized Native MTP head from {}",
                    mtp_path.display()
                );
                let pre_fc_norm_emb = copy_slice_from_donor(&mut seg, src_base, donor_mtp.pre_fc_norm_emb);
                let pre_fc_norm_hid = copy_slice_from_donor(&mut seg, src_base, donor_mtp.pre_fc_norm_hid);
                let w_fc = copy_q4_from_donor(&mut seg, src_base, donor_mtp.w_fc);
                let d = donor_mtp.decoder;
                let decoder = FullGqaLayerDesc {
                    layer_idx: d.layer_idx,
                    input_norm: copy_slice_from_donor(&mut seg, src_base, d.input_norm),
                    post_attn_norm: copy_slice_from_donor(&mut seg, src_base, d.post_attn_norm),
                    w_qkvg: copy_q4_from_donor(&mut seg, src_base, d.w_qkvg),
                    q_norm_w: copy_slice_from_donor(&mut seg, src_base, d.q_norm_w),
                    k_norm_w: copy_slice_from_donor(&mut seg, src_base, d.k_norm_w),
                    w_o: copy_q4_from_donor(&mut seg, src_base, d.w_o),
                    w_gate_up: copy_q4_from_donor(&mut seg, src_base, d.w_gate_up),
                    w_down: copy_q4_from_donor(&mut seg, src_base, d.w_down),
                };
                let mtp_final_norm = copy_slice_from_donor(&mut seg, src_base, donor_mtp.final_norm);
                Some(MtpBlockDesc {
                    pre_fc_norm_emb,
                    pre_fc_norm_hid,
                    w_fc,
                    decoder,
                    final_norm: mtp_final_norm,
                })
            } else {
                let mtp_file = File::open(mtp_path)?;
                let mtp_mmap = unsafe { Mmap::map(&mtp_file)? };
                let mtp_src = TensorSource::from_single(SafeTensors::deserialize(&mtp_mmap)?);

                // Auto-detect raw vs sanitized MTP norms (`pre_fc_norm_embedding` has negative mean before +1.0)
                let pre_emb_raw =
                    tensor_to_f32_vec(&mtp_src.tensor("mtp.pre_fc_norm_embedding.weight")?, 0.0)?;
                let mean_pre: f32 = pre_emb_raw.iter().sum::<f32>() / (pre_emb_raw.len() as f32);
                let mtp_norm_offset = if mean_pre < 0.25 { 1.0 } else { 0.0 };
                eprintln!(
                    "[PACK] Packing Native MTP head from {} (mtp_norm_offset={mtp_norm_offset}, quantizing mtp.fc -> Q4G64 via NEON)",
                    mtp_path.display()
                );

                let pre_emb_v = tensor_to_f32_vec(
                    &mtp_src.tensor("mtp.pre_fc_norm_embedding.weight")?,
                    mtp_norm_offset,
                )?;
                let pre_hid_v = tensor_to_f32_vec(
                    &mtp_src.tensor("mtp.pre_fc_norm_hidden.weight")?,
                    mtp_norm_offset,
                )?;
                let mtp_final_v =
                    tensor_to_f32_vec(&mtp_src.tensor("mtp.norm.weight")?, mtp_norm_offset)?;

                let pre_fc_norm_emb = seg.push_f32_slice(&pre_emb_v, pre_emb_v.len(), 1);
                let pre_fc_norm_hid = seg.push_f32_slice(&pre_hid_v, pre_hid_v.len(), 1);
                let w_fc = RawQ4Matrix::from_safetensors(&mtp_src, "mtp.fc", None)?.emit(&mut seg);
                let decoder = pack_full_gqa_layer(
                    &mtp_src,
                    "mtp.layers.0",
                    0,
                    mtp_norm_offset,
                    None,
                    &mut seg,
                )?;
                let mtp_final_norm = seg.push_f32_slice(&mtp_final_v, mtp_final_v.len(), 1);

                Some(MtpBlockDesc {
                    pre_fc_norm_emb,
                    pre_fc_norm_hid,
                    w_fc,
                    decoder,
                    final_norm: mtp_final_norm,
                })
            }
        } else {
            None
        };

        let bytes = seg.finish_page_aligned();
        let file_offset = cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        cursor += byte_len;
        SharedGpuSegment {
            file_offset,
            byte_len,
            final_norm,
            active_token_ids,
            active_lm_head,
            mtp,
        }
    };
    drop(head_mat);

    // 3. Page-Aligned Super-Blocks (grouped dynamically by `cfg.layers_per_superblock`)
    let num_hidden_layers = cfg.num_hidden_layers;
    let layers_per_superblock = cfg.layers_per_superblock;
    let num_blocks = num_hidden_layers.div_ceil(layers_per_superblock);
    let mut superblocks = Vec::with_capacity(num_blocks);

    for block_idx in 0..num_blocks {
        let mut seg = SegmentBuffer::with_capacity(270 * 1024 * 1024);
        let first_l = block_idx * layers_per_superblock;
        let last_l = (first_l + layers_per_superblock).min(num_hidden_layers);
        let mut layers = Vec::with_capacity(last_l - first_l);
        for l in first_l..last_l {
            let l_prefix = format!("{root_prefix}.layers.{l}");
            let is_linear = match parsed_meta.layer_types.get(l).map(String::as_str) {
                Some("linear_attention") => true,
                Some("full_attention") => false,
                _ => main_st.contains(&format!("{l_prefix}.linear_attn.conv1d.weight")),
            };
            if is_linear {
                layers.push(LayerDesc::DeltaNet(pack_deltanet_layer(
                    &main_st,
                    &l_prefix,
                    l,
                    &cfg,
                    main_norm_offset,
                    lora_ref,
                    &mut seg,
                )?));
            } else {
                layers.push(LayerDesc::FullGqa(pack_full_gqa_layer(
                    &main_st,
                    &l_prefix,
                    l,
                    main_norm_offset,
                    lora_ref,
                    &mut seg,
                )?));
            }
        }
        let bytes = seg.finish_page_aligned();
        let file_offset = cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        cursor += byte_len;
        eprintln!(
            "  [SuperBlock {block_idx}] layers {first_l}..={} -> {:.2} MiB @ offset {}",
            last_l - 1,
            byte_len as f64 / (1024.0 * 1024.0),
            file_offset
        );
        superblocks.push(SuperBlockSegment {
            block_idx,
            file_offset,
            byte_len,
            layers,
        });
    }

    // 4. Optional Sequential-Streaming Vision Tower (16KB page-aligned per ViT block!)
    let vision = if opts.include_vision {
        Some(pack_vision_tower(
            opts.model_dir,
            &main_st,
            &cfg,
            &mut writer,
            &mut cursor,
        )?)
    } else {
        None
    };

    if let Some(lora_path) = opts.lora_safetensors {
        if opts.lora_fuse_q4 {
            let fused = LORA_FUSED_COUNT.load(Ordering::Relaxed);
            ensure!(
                fused > 0,
                "LoRA adapter was specified, but 0 layer matrices matched! Check LoRA tensor key prefixes."
            );
            eprintln!("[PACK] Successfully fused {fused} LoRA matrix pairs into Q4G64 via ARM64 NEON!");
        } else {
            let dst_hslora = opts.output_hsw.with_extension("hslora");
            pack_lora_to_hslora(lora_path, &cfg, opts.lora_scale, &dst_hslora)?;
        }
    }

    let manifest = HswManifest {
        version: HSW_VERSION,
        config: cfg,
        cpu_embed,
        shared_gpu,
        superblocks,
        vision,
    };

    let manifest_bytes = serde_json::to_vec(&manifest)?;
    ensure!(
        20 + manifest_bytes.len() <= HEADER_RESERVED_BYTES,
        "manifest JSON ({} B) exceeds reserved header ({} B)",
        manifest_bytes.len(),
        HEADER_RESERVED_BYTES
    );

    writer.flush()?;
    let mut raw_file = writer.into_inner()?;
    raw_file.seek(SeekFrom::Start(0))?;
    raw_file.write_all(HSW_MAGIC)?;
    raw_file.write_all(&HSW_VERSION.to_le_bytes())?;
    raw_file.write_all(&(manifest_bytes.len() as u64).to_le_bytes())?;
    raw_file.write_all(&manifest_bytes)?;
    raw_file.sync_all()?;

    // Copy `tokenizer.json` next to `.hsw` so runtime only needs the `.hsw` path
    let dst_tok = opts.output_hsw.with_extension("tokenizer.json");
    if dst_tok != tokenizer_path {
        let _ = std::fs::copy(&tokenizer_path, &dst_tok);
    }

    eprintln!(
        "[PACK] Wrote {} ({:.2} MiB total; vision_tower={}; 16KB page-aligned)",
        opts.output_hsw.display(),
        cursor as f64 / (1024.0 * 1024.0),
        if manifest.vision.is_some() { "included-sequential-fp16" } else { "stripped" }
    );
    Ok(manifest)
}

fn pack_vision_tower<W: Write>(
    model_dir: &Path,
    st: &TensorSource<'_>,
    text_cfg: &ModelConfig,
    writer: &mut W,
    cursor: &mut usize,
) -> Result<VisionManifest> {
    let vis_prefix = if st.contains("vision_tower.patch_embed.proj.weight") {
        "vision_tower"
    } else if st.contains("model.visual.patch_embed.proj.weight") {
        "model.visual"
    } else if st.contains("visual.patch_embed.proj.weight") {
        "visual"
    } else {
        bail!("--include-vision was requested, but no vision_tower / model.visual tensors were found");
    };

    let root: serde_json::Value = serde_json::from_slice(&std::fs::read(model_dir.join("config.json"))?)?;
    let vc = root.get("vision_config").context("config.json missing vision_config")?;
    let tc = root.get("text_config").unwrap_or(&root);

    let v_usize = |k: &str, default: usize| -> usize {
        vc.get(k).and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(default)
    };
    let r_u32 = |k: &str, default: u32| -> u32 {
        root.get(k).and_then(|v| v.as_u64()).map(|v| v as u32).unwrap_or(default)
    };

    let mrope_arr = tc
        .get("rope_parameters")
        .or_else(|| root.get("rope_parameters"))
        .and_then(|rp| rp.get("mrope_section"))
        .and_then(|v| v.as_array());
    let mrope_section = if let Some(a) = mrope_arr {
        if a.len() == 3 {
            [
                a[0].as_u64().unwrap_or(11) as usize,
                a[1].as_u64().unwrap_or(11) as usize,
                a[2].as_u64().unwrap_or(10) as usize,
            ]
        } else {
            [11, 11, 10]
        }
    } else {
        [11, 11, 10]
    };

    let vcfg = VisionConfig {
        hidden_size: v_usize("hidden_size", 1152),
        intermediate_size: v_usize("intermediate_size", 4304),
        depth: v_usize("depth", 27),
        num_heads: v_usize("num_heads", 16),
        patch_size: v_usize("patch_size", 16),
        temporal_patch_size: v_usize("temporal_patch_size", 2),
        spatial_merge_size: v_usize("spatial_merge_size", 2),
        in_channels: v_usize("in_channels", 3),
        num_position_embeddings: v_usize("num_position_embeddings", 2304),
        out_hidden_size: v_usize("out_hidden_size", text_cfg.hidden_size),
        image_token_id: r_u32("image_token_id", 248056),
        vision_start_token_id: r_u32("vision_start_token_id", 248053),
        vision_end_token_id: r_u32("vision_end_token_id", 248054),
        mrope_section,
    };

    eprintln!(
        "[PACK] Packing Vision Tower ({vis_prefix}): depth={} hidden={} inter={} heads={} patch={} merge={} out_hidden={} mrope={:?}",
        vcfg.depth,
        vcfg.hidden_size,
        vcfg.intermediate_size,
        vcfg.num_heads,
        vcfg.patch_size,
        vcfg.spatial_merge_size,
        vcfg.out_hidden_size,
        vcfg.mrope_section
    );

    // 1. Vision Shared Segment: patch_embed + pos_embed + merger
    let shared = {
        let mut seg = SegmentBuffer::with_capacity(96 * 1024 * 1024);

        let pe_t = st.tensor(&format!("{vis_prefix}.patch_embed.proj.weight"))?;
        let pe_shape = pe_t.shape();
        let pe_raw = tensor_to_f16_bits(&pe_t)?;
        let out_c = vcfg.hidden_size;
        let in_c = vcfg.in_channels;
        let tp = vcfg.temporal_patch_size;
        let ps = vcfg.patch_size;
        let patch_k = in_c * tp * ps * ps;
        ensure!(pe_raw.len() == out_c * patch_k, "unexpected patch_embed.proj.weight len");

        // Canonicalize to [out_c, in_c, tp, ps, ps] (HF PyTorch layout)
        let pe_canon = if pe_shape == [out_c, tp, ps, ps, in_c] {
            // MLX layout [out_c, tp, ps, ps, in_c] -> [out_c, in_c, tp, ps, ps]
            let mut out = vec![0u16; out_c * patch_k];
            for o in 0..out_c {
                for t in 0..tp {
                    for h in 0..ps {
                        for w in 0..ps {
                            for c in 0..in_c {
                                let src_idx = ((((o * tp + t) * ps + h) * ps + w) * in_c) + c;
                                let dst_idx = ((((o * in_c + c) * tp + t) * ps + h) * ps) + w;
                                out[dst_idx] = pe_raw[src_idx];
                            }
                        }
                    }
                }
            }
            out
        } else {
            ensure!(
                pe_shape == [out_c, in_c, tp, ps, ps] || pe_shape == [out_c, patch_k],
                "unsupported patch_embed.proj.weight shape {pe_shape:?}"
            );
            pe_raw
        };
        let patch_embed_w = seg.push_u16_slice(&pe_canon, out_c, patch_k);
        let pe_b = tensor_to_f32_vec(&st.tensor(&format!("{vis_prefix}.patch_embed.proj.bias"))?, 0.0)?;
        let patch_embed_b = seg.push_f32_slice(&pe_b, pe_b.len(), 1);

        let pos_t = st.tensor(&format!("{vis_prefix}.pos_embed.weight"))?;
        let pos_f16 = tensor_to_f16_bits(&pos_t)?;
        let pos_embed = seg.push_u16_slice(&pos_f16, vcfg.num_position_embeddings, vcfg.hidden_size);

        let mn_w = tensor_to_f32_vec(&st.tensor(&format!("{vis_prefix}.merger.norm.weight"))?, 0.0)?;
        let mn_b = tensor_to_f32_vec(&st.tensor(&format!("{vis_prefix}.merger.norm.bias"))?, 0.0)?;
        let merger_norm_w = seg.push_f32_slice(&mn_w, mn_w.len(), 1);
        let merger_norm_b = seg.push_f32_slice(&mn_b, mn_b.len(), 1);

        let m_dim = vcfg.hidden_size * vcfg.spatial_merge_size * vcfg.spatial_merge_size;
        let m1_w = tensor_to_f16_bits(&st.tensor(&format!("{vis_prefix}.merger.linear_fc1.weight"))?)?;
        let m1_b = tensor_to_f32_vec(&st.tensor(&format!("{vis_prefix}.merger.linear_fc1.bias"))?, 0.0)?;
        let merger_fc1_w = seg.push_u16_slice(&m1_w, m_dim, m_dim);
        let merger_fc1_b = seg.push_f32_slice(&m1_b, m_dim, 1);

        let m2_w = tensor_to_f16_bits(&st.tensor(&format!("{vis_prefix}.merger.linear_fc2.weight"))?)?;
        let m2_b = tensor_to_f32_vec(&st.tensor(&format!("{vis_prefix}.merger.linear_fc2.bias"))?, 0.0)?;
        let merger_fc2_w = seg.push_u16_slice(&m2_w, vcfg.out_hidden_size, m_dim);
        let merger_fc2_b = seg.push_f32_slice(&m2_b, vcfg.out_hidden_size, 1);

        let bytes = seg.finish_page_aligned();
        let file_offset = *cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        *cursor += byte_len;
        eprintln!(
            "  [VisionShared] patch_embed + pos_embed + merger -> {:.2} MiB @ offset {file_offset}",
            byte_len as f64 / (1024.0 * 1024.0)
        );
        VisionSharedSegment {
            file_offset,
            byte_len,
            patch_embed_w,
            patch_embed_b,
            pos_embed,
            merger_norm_w,
            merger_norm_b,
            merger_fc1_w,
            merger_fc1_b,
            merger_fc2_w,
            merger_fc2_b,
        }
    };

    // 2. Sequential 16KB Page-Aligned ViT Blocks (streamed 1 block at a time at runtime!)
    let mut blocks = Vec::with_capacity(vcfg.depth);
    let d = vcfg.hidden_size;
    let inter = vcfg.intermediate_size;
    for b_idx in 0..vcfg.depth {
        let bp = format!("{vis_prefix}.blocks.{b_idx}");
        let mut seg = SegmentBuffer::with_capacity(32 * 1024 * 1024);

        let n1_w = tensor_to_f32_vec(&st.tensor(&format!("{bp}.norm1.weight"))?, 0.0)?;
        let n1_b = tensor_to_f32_vec(&st.tensor(&format!("{bp}.norm1.bias"))?, 0.0)?;
        let qkv_w_v = tensor_to_f16_bits(&st.tensor(&format!("{bp}.attn.qkv.weight"))?)?;
        let qkv_b_v = tensor_to_f32_vec(&st.tensor(&format!("{bp}.attn.qkv.bias"))?, 0.0)?;
        let proj_w_v = tensor_to_f16_bits(&st.tensor(&format!("{bp}.attn.proj.weight"))?)?;
        let proj_b_v = tensor_to_f32_vec(&st.tensor(&format!("{bp}.attn.proj.bias"))?, 0.0)?;
        let n2_w = tensor_to_f32_vec(&st.tensor(&format!("{bp}.norm2.weight"))?, 0.0)?;
        let n2_b = tensor_to_f32_vec(&st.tensor(&format!("{bp}.norm2.bias"))?, 0.0)?;
        let fc1_w_v = tensor_to_f16_bits(&st.tensor(&format!("{bp}.mlp.linear_fc1.weight"))?)?;
        let fc1_b_v = tensor_to_f32_vec(&st.tensor(&format!("{bp}.mlp.linear_fc1.bias"))?, 0.0)?;
        let fc2_w_v = tensor_to_f16_bits(&st.tensor(&format!("{bp}.mlp.linear_fc2.weight"))?)?;
        let fc2_b_v = tensor_to_f32_vec(&st.tensor(&format!("{bp}.mlp.linear_fc2.bias"))?, 0.0)?;

        let norm1_w = seg.push_f32_slice(&n1_w, d, 1);
        let norm1_b = seg.push_f32_slice(&n1_b, d, 1);
        let qkv_w = seg.push_u16_slice(&qkv_w_v, 3 * d, d);
        let qkv_b = seg.push_f32_slice(&qkv_b_v, 3 * d, 1);
        let proj_w = seg.push_u16_slice(&proj_w_v, d, d);
        let proj_b = seg.push_f32_slice(&proj_b_v, d, 1);
        let norm2_w = seg.push_f32_slice(&n2_w, d, 1);
        let norm2_b = seg.push_f32_slice(&n2_b, d, 1);
        let fc1_w = seg.push_u16_slice(&fc1_w_v, inter, d);
        let fc1_b = seg.push_f32_slice(&fc1_b_v, inter, 1);
        let fc2_w = seg.push_u16_slice(&fc2_w_v, d, inter);
        let fc2_b = seg.push_f32_slice(&fc2_b_v, d, 1);

        let bytes = seg.finish_page_aligned();
        let file_offset = *cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        *cursor += byte_len;
        blocks.push(VisionBlockSegment {
            block_idx: b_idx,
            file_offset,
            byte_len,
            norm1_w,
            norm1_b,
            qkv_w,
            qkv_b,
            proj_w,
            proj_b,
            norm2_w,
            norm2_b,
            fc1_w,
            fc1_b,
            fc2_w,
            fc2_b,
        });
    }
    let total_blk_mib: f64 = blocks.iter().map(|b| b.byte_len as f64).sum::<f64>() / (1024.0 * 1024.0);
    eprintln!(
        "  [VisionBlocks] {} sequential 16KB-aligned ViT blocks -> {:.2} MiB total ({:.2} MiB/block peak)",
        blocks.len(),
        total_blk_mib,
        total_blk_mib / (blocks.len().max(1) as f64)
    );

    Ok(VisionManifest {
        config: vcfg,
        shared,
        blocks,
    })
}

pub fn load_hsw_mmap(hsw_path: &Path) -> Result<(HswManifest, std::sync::Arc<Mmap>)> {
    let file =
        File::open(hsw_path).with_context(|| format!("failed to open {}", hsw_path.display()))?;
    let mmap = unsafe { Mmap::map(&file)? };
    ensure!(
        mmap.len() >= HEADER_RESERVED_BYTES,
        "truncated .hsw file {}",
        hsw_path.display()
    );
    ensure!(&mmap[0..8] == HSW_MAGIC, "invalid .hsw magic");
    let ver = u32::from_le_bytes(mmap[8..12].try_into()?);
    ensure!(ver == HSW_VERSION, "unsupported .hsw version {ver}");
    let json_len = u64::from_le_bytes(mmap[12..20].try_into()?) as usize;
    ensure!(
        20 + json_len <= HEADER_RESERVED_BYTES,
        "corrupt .hsw manifest length {json_len}"
    );
    let manifest: HswManifest = serde_json::from_slice(&mmap[20..20 + json_len])?;
    Ok((manifest, std::sync::Arc::new(mmap)))
}

fn pack_full_gqa_layer_from_gguf(
    gguf: &GgufFile,
    layer_idx: usize,
    seg: &mut SegmentBuffer,
) -> Result<FullGqaLayerDesc> {
    let bp = format!("blk.{layer_idx}");
    let in_norm_v = gguf.read_f32_vec(&format!("{bp}.attn_norm.weight"))?;
    let post_norm_v = gguf.read_f32_vec(&format!("{bp}.post_attention_norm.weight"))?;
    let q_norm_v = gguf.read_f32_vec(&format!("{bp}.attn_q_norm.weight"))?;
    let k_norm_v = gguf.read_f32_vec(&format!("{bp}.attn_k_norm.weight"))?;

    let q_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.attn_q.weight"))?;
    let k_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.attn_k.weight"))?;
    let v_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.attn_v.weight"))?;
    let qkvg_mat = RawQ4Matrix::vconcat(&[q_mat, k_mat, v_mat]);
    let o_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.attn_output.weight"))?;

    let gate_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ffn_gate.weight"))?;
    let up_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ffn_up.weight"))?;
    let gate_up_mat = RawQ4Matrix::row_interleave(&gate_mat, &up_mat);
    let down_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ffn_down.weight"))?;

    Ok(FullGqaLayerDesc {
        layer_idx,
        input_norm: seg.push_f32_slice(&in_norm_v, in_norm_v.len(), 1),
        post_attn_norm: seg.push_f32_slice(&post_norm_v, post_norm_v.len(), 1),
        w_qkvg: qkvg_mat.emit(seg),
        q_norm_w: seg.push_f32_slice(&q_norm_v, q_norm_v.len(), 1),
        k_norm_w: seg.push_f32_slice(&k_norm_v, k_norm_v.len(), 1),
        w_o: o_mat.emit(seg),
        w_gate_up: gate_up_mat.emit(seg),
        w_down: down_mat.emit(seg),
    })
}

fn pack_deltanet_layer_from_gguf(
    gguf: &GgufFile,
    layer_idx: usize,
    cfg: &ModelConfig,
    seg: &mut SegmentBuffer,
) -> Result<DeltaNetLayerDesc> {
    let bp = format!("blk.{layer_idx}");
    let in_norm_v = gguf.read_f32_vec(&format!("{bp}.attn_norm.weight"))?;
    let post_norm_v = gguf.read_f32_vec(&format!("{bp}.post_attention_norm.weight"))?;

    let hk = cfg.linear_num_key_heads;
    let hv = cfg.linear_num_value_heads;
    let dk = cfg.linear_key_head_dim;
    let dv = cfg.linear_value_head_dim;
    ensure!(hv % hk == 0, "linear_num_value_heads ({hv}) not divisible by linear_num_key_heads ({hk})");
    let ratio = hv / hk;
    // llama.cpp GGUF stores DeltaNet V-heads in `[ratio, hk]` order (`r * hk + kh`),
    // whereas HF / `hs-qwen-metal` uses `[hk, ratio]` order (`kh * ratio + r`).
    // `unperm[h_hf] = h_gguf` maps back to canonical HF head order.
    let mut unperm = Vec::with_capacity(hv);
    for kh in 0..hk {
        for r in 0..ratio {
            unperm.push(r * hk + kh);
        }
    }
    let key_dim = hk * dk;
    let val_dim = hv * dv;
    let qk_dim = 2 * key_dim;

    // GGUF `attn_qkv_gate.weight` stores `[q(key_dim), k(key_dim), v(val_dim), z(val_dim)]`;
    // fallback to separate `attn_qkv` + `attn_gate`. Unpermute V and Z head blocks back to `[hk, ratio]`.
    let (qk_mat, v_raw, z_raw) = if gguf.contains(&format!("{bp}.attn_qkv_gate.weight")) {
        let name = format!("{bp}.attn_qkv_gate.weight");
        let qk = RawQ4Matrix::from_gguf_rows(gguf, &name, 0, Some(qk_dim))?;
        let v = RawQ4Matrix::from_gguf_rows(gguf, &name, qk_dim, Some(val_dim))?;
        let z = RawQ4Matrix::from_gguf_rows(gguf, &name, qk_dim + val_dim, Some(val_dim))?;
        (qk, v, z)
    } else {
        let qkv_name = format!("{bp}.attn_qkv.weight");
        let qk = RawQ4Matrix::from_gguf_rows(gguf, &qkv_name, 0, Some(qk_dim))?;
        let v = RawQ4Matrix::from_gguf_rows(gguf, &qkv_name, qk_dim, Some(val_dim))?;
        let z = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.attn_gate.weight"))?;
        (qk, v, z)
    };
    let v_mat = v_raw.permute_row_blocks(&unperm, dv);
    let z_mat = z_raw.permute_row_blocks(&unperm, dv);

    // IMPORTANT: GGUF `ssm_beta_alpha.weight` stores `[beta (0..hv), alpha (hv..2*hv)]` in `[ratio, hk]` head order,
    // whereas `hs-qwen-metal` `w_delta_in` expects `[q, k, v, z, alpha, beta]` in `[hk, ratio]` head order.
    let (a_raw, b_raw) = if gguf.contains(&format!("{bp}.ssm_beta_alpha.weight")) {
        let a = RawQ4Matrix::from_gguf_rows(gguf, &format!("{bp}.ssm_beta_alpha.weight"), hv, Some(hv))?;
        let b = RawQ4Matrix::from_gguf_rows(gguf, &format!("{bp}.ssm_beta_alpha.weight"), 0, Some(hv))?;
        (a, b)
    } else {
        let a = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ssm_alpha.weight"))?;
        let b = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ssm_beta.weight"))?;
        (a, b)
    };
    let a_mat = a_raw.permute_row_blocks(&unperm, 1);
    let b_mat = b_raw.permute_row_blocks(&unperm, 1);
    let delta_in_mat = RawQ4Matrix::vconcat(&[qk_mat, v_mat, z_mat, a_mat, b_mat]);

    let conv_f16_raw = gguf.read_f16_bits(&format!("{bp}.ssm_conv1d.weight"))?;
    let conv_dim = qk_dim + val_dim;
    let conv_k = cfg.linear_conv_kernel_dim;
    ensure!(
        conv_f16_raw.len() == conv_dim * conv_k,
        "unexpected ssm_conv1d.weight len {} on layer {layer_idx} (expected {}x{})",
        conv_f16_raw.len(),
        conv_dim,
        conv_k
    );
    let mut conv_f16 = Vec::with_capacity(conv_f16_raw.len());
    conv_f16.extend_from_slice(&conv_f16_raw[..qk_dim * conv_k]);
    let v_conv_base = qk_dim * conv_k;
    let v_head_elems = dv * conv_k;
    for &src_h in &unperm {
        let s0 = v_conv_base + src_h * v_head_elems;
        conv_f16.extend_from_slice(&conv_f16_raw[s0..s0 + v_head_elems]);
    }

    // GGUF `ssm_a` stores `-exp(A_log)` (< 0) in `[ratio, hk]` head order -> convert back to HF `A_log`.
    let ssm_a_raw = gguf.read_f32_vec(&format!("{bp}.ssm_a"))?;
    let mut a_log_v = Vec::with_capacity(hv);
    for &src_h in &unperm {
        let v = ssm_a_raw[src_h];
        ensure!(
            v < 0.0,
            "expected negative GGUF ssm_a (-exp(A_log)) at layer {layer_idx}[{src_h}], got {v}"
        );
        a_log_v.push((-v).ln());
    }

    let dt_bias_raw = gguf.read_f32_vec(&format!("{bp}.ssm_dt.bias"))?;
    let dt_bias_v: Vec<f32> = unperm.iter().map(|&src_h| dt_bias_raw[src_h]).collect();
    let delta_norm_v = gguf.read_f32_vec(&format!("{bp}.ssm_norm.weight"))?;

    let out_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ssm_out.weight"))?
        .permute_col_blocks(&unperm, dv);
    let gate_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ffn_gate.weight"))?;
    let up_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ffn_up.weight"))?;
    let gate_up_mat = RawQ4Matrix::row_interleave(&gate_mat, &up_mat);
    let down_mat = RawQ4Matrix::from_gguf(gguf, &format!("{bp}.ffn_down.weight"))?;

    Ok(DeltaNetLayerDesc {
        layer_idx,
        input_norm: seg.push_f32_slice(&in_norm_v, in_norm_v.len(), 1),
        post_attn_norm: seg.push_f32_slice(&post_norm_v, post_norm_v.len(), 1),
        w_delta_in: delta_in_mat.emit(seg),
        conv1d_w: seg.push_u16_slice(&conv_f16, conv_dim, conv_k),
        a_log: seg.push_f32_slice(&a_log_v, a_log_v.len(), 1),
        dt_bias: seg.push_f32_slice(&dt_bias_v, dt_bias_v.len(), 1),
        delta_norm_w: seg.push_f32_slice(&delta_norm_v, delta_norm_v.len(), 1),
        w_delta_out: out_mat.emit(seg),
        w_gate_up: gate_up_mat.emit(seg),
        w_down: down_mat.emit(seg),
    })
}

fn pack_vision_tower_from_gguf<W: Write>(
    config_dir: &Path,
    mmproj: &GgufFile,
    text_cfg: &ModelConfig,
    writer: &mut W,
    cursor: &mut usize,
) -> Result<VisionManifest> {
    let root: serde_json::Value =
        serde_json::from_slice(&std::fs::read(config_dir.join("config.json"))?)?;
    let vc = root.get("vision_config").context("config.json missing vision_config")?;
    let tc = root.get("text_config").unwrap_or(&root);

    let v_usize = |k: &str, default: usize| -> usize {
        vc.get(k).and_then(|v| v.as_u64()).map(|v| v as usize).unwrap_or(default)
    };
    let r_u32 = |k: &str, default: u32| -> u32 {
        root.get(k).and_then(|v| v.as_u64()).map(|v| v as u32).unwrap_or(default)
    };

    let mrope_arr = tc
        .get("rope_parameters")
        .or_else(|| root.get("rope_parameters"))
        .and_then(|rp| rp.get("mrope_section"))
        .and_then(|v| v.as_array());
    let mrope_section = if let Some(a) = mrope_arr {
        if a.len() == 3 {
            [
                a[0].as_u64().unwrap_or(11) as usize,
                a[1].as_u64().unwrap_or(11) as usize,
                a[2].as_u64().unwrap_or(10) as usize,
            ]
        } else {
            [11, 11, 10]
        }
    } else {
        [11, 11, 10]
    };

    let vcfg = VisionConfig {
        hidden_size: v_usize("hidden_size", 1152),
        intermediate_size: v_usize("intermediate_size", 4304),
        depth: v_usize("depth", 27),
        num_heads: v_usize("num_heads", 16),
        patch_size: v_usize("patch_size", 16),
        temporal_patch_size: v_usize("temporal_patch_size", 2),
        spatial_merge_size: v_usize("spatial_merge_size", 2),
        in_channels: v_usize("in_channels", 3),
        num_position_embeddings: v_usize("num_position_embeddings", 2304),
        out_hidden_size: v_usize("out_hidden_size", text_cfg.hidden_size),
        image_token_id: r_u32("image_token_id", 248056),
        vision_start_token_id: r_u32("vision_start_token_id", 248053),
        vision_end_token_id: r_u32("vision_end_token_id", 248054),
        mrope_section,
    };

    eprintln!(
        "[PACK-GGUF] Packing Vision Tower from mmproj: depth={} hidden={} inter={} heads={} patch={} merge={} out_hidden={} mrope={:?}",
        vcfg.depth,
        vcfg.hidden_size,
        vcfg.intermediate_size,
        vcfg.num_heads,
        vcfg.patch_size,
        vcfg.spatial_merge_size,
        vcfg.out_hidden_size,
        vcfg.mrope_section
    );

    let shared = {
        let mut seg = SegmentBuffer::with_capacity(96 * 1024 * 1024);
        let out_c = vcfg.hidden_size;
        let in_c = vcfg.in_channels;
        let tp = vcfg.temporal_patch_size;
        let ps = vcfg.patch_size;
        let patch_k = in_c * tp * ps * ps;

        // Combine `v.patch_embd.weight` (t=0) and `v.patch_embd.weight.1` (t=1), each [out_c, in_c, ps, ps]
        // into canonical `[out_c, in_c, tp, ps, ps]` FP16.
        let w0 = mmproj.read_f32_vec("v.patch_embd.weight")?;
        let slice_len = out_c * in_c * ps * ps;
        ensure!(
            w0.len() == slice_len,
            "unexpected v.patch_embd.weight len {} (expected {slice_len})",
            w0.len()
        );
        let w1 = if tp == 2 && mmproj.contains("v.patch_embd.weight.1") {
            let v = mmproj.read_f32_vec("v.patch_embd.weight.1")?;
            ensure!(v.len() == slice_len, "unexpected v.patch_embd.weight.1 len {}", v.len());
            Some(v)
        } else {
            None
        };
        let mut pe_canon = vec![0u16; out_c * patch_k];
        let hw = ps * ps;
        for o in 0..out_c {
            for c in 0..in_c {
                let src_base = (o * in_c + c) * hw;
                let dst_t0 = ((o * in_c + c) * tp) * hw;
                if let Some(ref w1_v) = w1 {
                    let dst_t1 = dst_t0 + hw;
                    for p in 0..hw {
                        pe_canon[dst_t0 + p] = f16::from_f32(w0[src_base + p]).to_bits();
                        pe_canon[dst_t1 + p] = f16::from_f32(w1_v[src_base + p]).to_bits();
                    }
                } else {
                    for t_i in 0..tp {
                        let dst_ti = dst_t0 + t_i * hw;
                        let scale = 1.0f32 / (tp as f32);
                        for p in 0..hw {
                            pe_canon[dst_ti + p] = f16::from_f32(w0[src_base + p] * scale).to_bits();
                        }
                    }
                }
            }
        }
        let patch_embed_w = seg.push_u16_slice(&pe_canon, out_c, patch_k);
        let pe_b = mmproj.read_f32_vec("v.patch_embd.bias")?;
        let patch_embed_b = seg.push_f32_slice(&pe_b, pe_b.len(), 1);

        let pos_f16 = mmproj.read_f16_bits("v.position_embd.weight")?;
        let pos_embed = seg.push_u16_slice(&pos_f16, vcfg.num_position_embeddings, vcfg.hidden_size);

        let mn_w = mmproj.read_f32_vec("v.post_ln.weight")?;
        let mn_b = mmproj.read_f32_vec("v.post_ln.bias")?;
        let merger_norm_w = seg.push_f32_slice(&mn_w, mn_w.len(), 1);
        let merger_norm_b = seg.push_f32_slice(&mn_b, mn_b.len(), 1);

        let m_dim = vcfg.hidden_size * vcfg.spatial_merge_size * vcfg.spatial_merge_size;
        let m1_w = mmproj.read_f16_bits("mm.0.weight")?;
        let m1_b = mmproj.read_f32_vec("mm.0.bias")?;
        let merger_fc1_w = seg.push_u16_slice(&m1_w, m_dim, m_dim);
        let merger_fc1_b = seg.push_f32_slice(&m1_b, m_dim, 1);

        let m2_w = mmproj.read_f16_bits("mm.2.weight")?;
        let m2_b = mmproj.read_f32_vec("mm.2.bias")?;
        let merger_fc2_w = seg.push_u16_slice(&m2_w, vcfg.out_hidden_size, m_dim);
        let merger_fc2_b = seg.push_f32_slice(&m2_b, vcfg.out_hidden_size, 1);

        let bytes = seg.finish_page_aligned();
        let file_offset = *cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        *cursor += byte_len;
        eprintln!(
            "  [VisionShared] patch_embed + pos_embed + merger -> {:.2} MiB @ offset {file_offset}",
            byte_len as f64 / (1024.0 * 1024.0)
        );
        VisionSharedSegment {
            file_offset,
            byte_len,
            patch_embed_w,
            patch_embed_b,
            pos_embed,
            merger_norm_w,
            merger_norm_b,
            merger_fc1_w,
            merger_fc1_b,
            merger_fc2_w,
            merger_fc2_b,
        }
    };

    let mut blocks = Vec::with_capacity(vcfg.depth);
    let d = vcfg.hidden_size;
    let inter = vcfg.intermediate_size;
    for b_idx in 0..vcfg.depth {
        let bp = format!("v.blk.{b_idx}");
        let mut seg = SegmentBuffer::with_capacity(32 * 1024 * 1024);

        let n1_w = mmproj.read_f32_vec(&format!("{bp}.ln1.weight"))?;
        let n1_b = mmproj.read_f32_vec(&format!("{bp}.ln1.bias"))?;
        let qkv_w_v = mmproj.read_f16_bits(&format!("{bp}.attn_qkv.weight"))?;
        let qkv_b_v = mmproj.read_f32_vec(&format!("{bp}.attn_qkv.bias"))?;
        let proj_w_v = mmproj.read_f16_bits(&format!("{bp}.attn_out.weight"))?;
        let proj_b_v = mmproj.read_f32_vec(&format!("{bp}.attn_out.bias"))?;
        let n2_w = mmproj.read_f32_vec(&format!("{bp}.ln2.weight"))?;
        let n2_b = mmproj.read_f32_vec(&format!("{bp}.ln2.bias"))?;
        let fc1_w_v = mmproj.read_f16_bits(&format!("{bp}.ffn_up.weight"))?;
        let fc1_b_v = mmproj.read_f32_vec(&format!("{bp}.ffn_up.bias"))?;
        let fc2_w_v = mmproj.read_f16_bits(&format!("{bp}.ffn_down.weight"))?;
        let fc2_b_v = mmproj.read_f32_vec(&format!("{bp}.ffn_down.bias"))?;

        let norm1_w = seg.push_f32_slice(&n1_w, d, 1);
        let norm1_b = seg.push_f32_slice(&n1_b, d, 1);
        let qkv_w = seg.push_u16_slice(&qkv_w_v, 3 * d, d);
        let qkv_b = seg.push_f32_slice(&qkv_b_v, 3 * d, 1);
        let proj_w = seg.push_u16_slice(&proj_w_v, d, d);
        let proj_b = seg.push_f32_slice(&proj_b_v, d, 1);
        let norm2_w = seg.push_f32_slice(&n2_w, d, 1);
        let norm2_b = seg.push_f32_slice(&n2_b, d, 1);
        let fc1_w = seg.push_u16_slice(&fc1_w_v, inter, d);
        let fc1_b = seg.push_f32_slice(&fc1_b_v, inter, 1);
        let fc2_w = seg.push_u16_slice(&fc2_w_v, d, inter);
        let fc2_b = seg.push_f32_slice(&fc2_b_v, d, 1);

        let bytes = seg.finish_page_aligned();
        let file_offset = *cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        *cursor += byte_len;
        blocks.push(VisionBlockSegment {
            block_idx: b_idx,
            file_offset,
            byte_len,
            norm1_w,
            norm1_b,
            qkv_w,
            qkv_b,
            proj_w,
            proj_b,
            norm2_w,
            norm2_b,
            fc1_w,
            fc1_b,
            fc2_w,
            fc2_b,
        });
    }
    let total_blk_mib: f64 = blocks.iter().map(|b| b.byte_len as f64).sum::<f64>() / (1024.0 * 1024.0);
    eprintln!(
        "  [VisionBlocks] {} sequential 16KB-aligned ViT blocks -> {:.2} MiB total ({:.2} MiB/block peak)",
        blocks.len(),
        total_blk_mib,
        total_blk_mib / (blocks.len().max(1) as f64)
    );

    Ok(VisionManifest {
        config: vcfg,
        shared,
        blocks,
    })
}

/// Converts a Qwen3.5 GGUF (+ optional `mmproj` GGUF) + HF `config.json`/`tokenizer.json` directory
/// directly into a native 16KB page-aligned `hs-qwen-metal` `.hsw` file (zero `llama.cpp` at runtime!).
pub fn pack_gguf_to_hsw(opts: &PackGgufOptions<'_>) -> Result<HswManifest> {
    let tokenizer_path = opts.config_dir.join("tokenizer.json");
    ensure!(
        tokenizer_path.exists(),
        "tokenizer.json not found at {}",
        tokenizer_path.display()
    );
    let gguf = GgufFile::open(opts.gguf_path)?;
    let mmproj = match opts.mmproj_path {
        Some(p) => Some(GgufFile::open(p)?),
        None => None,
    };

    // Quick sanity check on norm scale (GGUF stores 1+w directly, mean ~ 1.0)
    if gguf.contains("blk.0.attn_norm.weight") {
        let ln0 = gguf.read_f32_vec("blk.0.attn_norm.weight")?;
        let mean = ln0.iter().sum::<f32>() / (ln0.len().max(1) as f32);
        eprintln!("[PACK-GGUF] blk.0.attn_norm.weight mean={mean:.4} (GGUF pre-offsetted RMSNorm)");
    }

    let emb_info = gguf.tensor_info("token_embd.weight")?;
    ensure!(emb_info.dims.len() == 2, "unexpected token_embd.weight dims {:?}", emb_info.dims);
    let hidden_size = emb_info.dims[0];
    let vocab_size = emb_info.dims[1];
    let has_untied_head = gguf.contains("output.weight");

    let (tokenizer, active_ids) =
        build_active_vocab(&tokenizer_path, vocab_size, opts.vocab_filter)?;
    let parsed_meta = parse_model_config_json(
        opts.config_dir,
        &tokenizer,
        vocab_size,
        hidden_size,
        active_ids.len(),
    )?;
    let cfg = parsed_meta.config;
    eprintln!(
        "[PACK-GGUF] Model config: layers={} hidden={} inter={} q_heads={} kv_heads={} head_dim={} rotary={} vocab={}/{} tied_lm_head={} vision={}",
        cfg.num_hidden_layers,
        cfg.hidden_size,
        cfg.intermediate_size,
        cfg.num_attention_heads,
        cfg.num_key_value_heads,
        cfg.head_dim,
        cfg.rotary_dim,
        active_ids.len(),
        vocab_size,
        !has_untied_head,
        mmproj.is_some()
    );

    if let Some(parent) = opts.output_hsw.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let out_file = File::create(opts.output_hsw)
        .with_context(|| format!("failed to create {}", opts.output_hsw.display()))?;
    let mut writer = BufWriter::with_capacity(8 * 1024 * 1024, out_file);
    writer.write_all(&vec![0u8; HEADER_RESERVED_BYTES])?;
    let mut cursor = HEADER_RESERVED_BYTES;

    // 1. CPU Embed Segment (embed_tokens + optional untied lm_head)
    let (cpu_embed, head_mat) = {
        eprintln!("[PACK-GGUF] Packing token_embd.weight [{vocab_size}x{hidden_size}] -> Q4G64 via NEON...");
        let embed_mat = RawQ4Matrix::from_gguf(&gguf, "token_embd.weight")?;
        let embed_bytes_est = embed_mat.weights.len() * 4 + embed_mat.sb_f16x2.len() * 2 + 65_536;
        let cap = if has_untied_head { embed_bytes_est * 2 } else { embed_bytes_est };
        let mut seg = SegmentBuffer::with_capacity(cap);
        let embed_desc = embed_mat.emit(&mut seg);
        let (lm_head_full, head_mat) = if has_untied_head {
            drop(embed_mat);
            eprintln!("[PACK-GGUF] Packing untied output.weight [{vocab_size}x{hidden_size}] -> Q4G64 via NEON...");
            let mat = RawQ4Matrix::from_gguf(&gguf, "output.weight")?;
            ensure!(
                mat.rows == vocab_size && mat.cols == hidden_size,
                "untied output.weight shape [{}x{}] != [{vocab_size}x{hidden_size}]",
                mat.rows,
                mat.cols
            );
            let desc = mat.emit(&mut seg);
            (Some(desc), mat)
        } else {
            (None, embed_mat)
        };
        let bytes = seg.finish_page_aligned();
        let file_offset = cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        cursor += byte_len;
        (
            CpuEmbedSegment {
                file_offset,
                byte_len,
                embed_full: embed_desc,
                lm_head_full,
            },
            head_mat,
        )
    };

    // 2. Shared GPU Segment
    let shared_gpu = {
        let mut seg = SegmentBuffer::with_capacity(300 * 1024 * 1024);
        let final_norm_v = gguf.read_f32_vec("output_norm.weight")?;
        let final_norm = seg.push_f32_slice(&final_norm_v, final_norm_v.len(), 1);
        let active_token_ids = seg.push_u32_slice(&active_ids, active_ids.len(), 1);
        let active_head_mat = head_mat.gather_rows(&active_ids);
        let active_lm_head = active_head_mat.emit(&mut seg);

        let mtp = if let Some(mtp_path) = opts.mtp_donor_hsw {
            ensure!(
                mtp_path.exists(),
                "donor MTP .hsw not found at {}",
                mtp_path.display()
            );
            let (donor_man, donor_mmap) = load_hsw_mmap(mtp_path)?;
            ensure!(
                donor_man.config.hidden_size == cfg.hidden_size,
                "donor MTP hidden_size ({}) != model hidden_size ({})",
                donor_man.config.hidden_size,
                cfg.hidden_size
            );
            let donor_mtp = donor_man
                .shared_gpu
                .mtp
                .context("donor .hsw file does not contain an MTP head")?;
            let src_base = &donor_mmap[donor_man.shared_gpu.file_offset
                ..donor_man.shared_gpu.file_offset + donor_man.shared_gpu.byte_len];
            eprintln!(
                "[PACK-GGUF] Transplanting pre-quantized Native MTP head from {}",
                mtp_path.display()
            );
            let pre_fc_norm_emb = copy_slice_from_donor(&mut seg, src_base, donor_mtp.pre_fc_norm_emb);
            let pre_fc_norm_hid = copy_slice_from_donor(&mut seg, src_base, donor_mtp.pre_fc_norm_hid);
            let w_fc = copy_q4_from_donor(&mut seg, src_base, donor_mtp.w_fc);
            let d = donor_mtp.decoder;
            let decoder = FullGqaLayerDesc {
                layer_idx: d.layer_idx,
                input_norm: copy_slice_from_donor(&mut seg, src_base, d.input_norm),
                post_attn_norm: copy_slice_from_donor(&mut seg, src_base, d.post_attn_norm),
                w_qkvg: copy_q4_from_donor(&mut seg, src_base, d.w_qkvg),
                q_norm_w: copy_slice_from_donor(&mut seg, src_base, d.q_norm_w),
                k_norm_w: copy_slice_from_donor(&mut seg, src_base, d.k_norm_w),
                w_o: copy_q4_from_donor(&mut seg, src_base, d.w_o),
                w_gate_up: copy_q4_from_donor(&mut seg, src_base, d.w_gate_up),
                w_down: copy_q4_from_donor(&mut seg, src_base, d.w_down),
            };
            let mtp_final_norm = copy_slice_from_donor(&mut seg, src_base, donor_mtp.final_norm);
            Some(MtpBlockDesc {
                pre_fc_norm_emb,
                pre_fc_norm_hid,
                w_fc,
                decoder,
                final_norm: mtp_final_norm,
            })
        } else {
            None
        };

        let bytes = seg.finish_page_aligned();
        let file_offset = cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        cursor += byte_len;
        SharedGpuSegment {
            file_offset,
            byte_len,
            final_norm,
            active_token_ids,
            active_lm_head,
            mtp,
        }
    };
    drop(head_mat);

    // 3. Page-Aligned Super-Blocks
    let num_hidden_layers = cfg.num_hidden_layers;
    let layers_per_superblock = cfg.layers_per_superblock;
    let num_blocks = num_hidden_layers.div_ceil(layers_per_superblock);
    let mut superblocks = Vec::with_capacity(num_blocks);

    for block_idx in 0..num_blocks {
        let mut seg = SegmentBuffer::with_capacity(270 * 1024 * 1024);
        let first_l = block_idx * layers_per_superblock;
        let last_l = (first_l + layers_per_superblock).min(num_hidden_layers);
        let mut layers = Vec::with_capacity(last_l - first_l);
        for l in first_l..last_l {
            let is_linear = match parsed_meta.layer_types.get(l).map(String::as_str) {
                Some("linear_attention") => true,
                Some("full_attention") => false,
                _ => gguf.contains(&format!("blk.{l}.ssm_conv1d.weight")),
            };
            if is_linear {
                layers.push(LayerDesc::DeltaNet(pack_deltanet_layer_from_gguf(
                    &gguf, l, &cfg, &mut seg,
                )?));
            } else {
                layers.push(LayerDesc::FullGqa(pack_full_gqa_layer_from_gguf(
                    &gguf, l, &mut seg,
                )?));
            }
        }
        let bytes = seg.finish_page_aligned();
        let file_offset = cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        cursor += byte_len;
        eprintln!(
            "  [SuperBlock {block_idx}] layers {first_l}..={} -> {:.2} MiB @ offset {}",
            last_l - 1,
            byte_len as f64 / (1024.0 * 1024.0),
            file_offset
        );
        superblocks.push(SuperBlockSegment {
            block_idx,
            file_offset,
            byte_len,
            layers,
        });
    }

    // 4. Optional Sequential-Streaming Vision Tower from mmproj GGUF
    let vision = match mmproj {
        Some(ref mm) => Some(pack_vision_tower_from_gguf(
            opts.config_dir,
            mm,
            &cfg,
            &mut writer,
            &mut cursor,
        )?),
        None => None,
    };

    let manifest = HswManifest {
        version: HSW_VERSION,
        config: cfg,
        cpu_embed,
        shared_gpu,
        superblocks,
        vision,
    };
    let manifest_bytes = serde_json::to_vec(&manifest)?;
    ensure!(
        20 + manifest_bytes.len() <= HEADER_RESERVED_BYTES,
        "manifest JSON ({} B) exceeds reserved header ({} B)",
        manifest_bytes.len(),
        HEADER_RESERVED_BYTES
    );

    writer.flush()?;
    let mut raw_file = writer.into_inner()?;
    raw_file.seek(SeekFrom::Start(0))?;
    raw_file.write_all(HSW_MAGIC)?;
    raw_file.write_all(&HSW_VERSION.to_le_bytes())?;
    raw_file.write_all(&(manifest_bytes.len() as u64).to_le_bytes())?;
    raw_file.write_all(&manifest_bytes)?;
    raw_file.sync_all()?;

    let dst_tok = opts.output_hsw.with_extension("tokenizer.json");
    if dst_tok != tokenizer_path {
        let _ = std::fs::copy(&tokenizer_path, &dst_tok);
    }

    eprintln!(
        "[PACK-GGUF] Wrote {} ({:.2} MiB total; vision_tower={}; 16KB page-aligned)",
        opts.output_hsw.display(),
        cursor as f64 / (1024.0 * 1024.0),
        if manifest.vision.is_some() { "included-sequential-fp16" } else { "none" }
    );
    Ok(manifest)
}

/// Transplants a trained `mtp.safetensors` (and optional tightened `active_vocab_limit`) into an
/// existing `.hsw` file while copying `cpu_embed`, all `superblocks`, and `vision` byte-for-byte.
pub fn update_hsw_mtp(opts: &UpdateMtpOptions<'_>) -> Result<HswManifest> {
    ensure!(
        opts.input_hsw.canonicalize().ok() != opts.output_hsw.canonicalize().ok(),
        "output .hsw must differ from input .hsw (write to a new path, then rename)"
    );
    let (src_man, src_mmap) = load_hsw_mmap(opts.input_hsw)?;
    let mut cfg = src_man.config.clone();

    if let Some(parent) = opts.output_hsw.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let out_file = File::create(opts.output_hsw)
        .with_context(|| format!("failed to create {}", opts.output_hsw.display()))?;
    let mut writer = BufWriter::with_capacity(8 * 1024 * 1024, out_file);
    writer.write_all(&vec![0u8; HEADER_RESERVED_BYTES])?;
    let mut cursor = HEADER_RESERVED_BYTES;

    // 1. Copy CPU Embed Segment verbatim
    let cpu_embed_bytes = &src_mmap
        [src_man.cpu_embed.file_offset..src_man.cpu_embed.file_offset + src_man.cpu_embed.byte_len];
    let cpu_embed = CpuEmbedSegment {
        file_offset: cursor,
        byte_len: cpu_embed_bytes.len(),
        embed_full: src_man.cpu_embed.embed_full,
        lm_head_full: src_man.cpu_embed.lm_head_full,
    };
    writer.write_all(cpu_embed_bytes)?;
    cursor += cpu_embed_bytes.len();

    // 2. Rebuild Shared GPU Segment with new MTP head (+ optional active vocab tightening)
    let src_shared_base = &src_mmap[src_man.shared_gpu.file_offset
        ..src_man.shared_gpu.file_offset + src_man.shared_gpu.byte_len];
    let shared_gpu = {
        let mut seg = SegmentBuffer::with_capacity(384 * 1024 * 1024);
        let final_norm = copy_slice_from_donor(&mut seg, src_shared_base, src_man.shared_gpu.final_norm);

        let (active_token_ids, active_lm_head) = if let Some(vfilter) = opts.vocab_filter {
            let tok_path = opts.input_hsw.with_extension("tokenizer.json");
            ensure!(
                tok_path.exists(),
                "tokenizer.json not found next to {} (needed to rebuild active vocab)",
                opts.input_hsw.display()
            );
            let (_tok, active_ids) = build_active_vocab(&tok_path, cfg.vocab_size, vfilter)?;
            cfg.active_vocab_size = active_ids.len();
            let active_token_ids = seg.push_u32_slice(&active_ids, active_ids.len(), 1);

            // Gather Q4G64 rows directly from `cpu_embed` (lm_head_full if untied, else embed_full)
            let head_desc = src_man.cpu_embed.lm_head_full.unwrap_or(src_man.cpu_embed.embed_full);
            let w_cols = head_desc.weights.cols; // cols / 8 u32s
            let sb_cols = head_desc.scales_biases.cols; // (cols/64)*2 u16s
            let w_row_bytes = w_cols * 4;
            let sb_row_bytes = sb_cols * 2;
            let w_src = &cpu_embed_bytes[head_desc.weights.offset..head_desc.weights.offset + head_desc.weights.len];
            let sb_src = &cpu_embed_bytes
                [head_desc.scales_biases.offset..head_desc.scales_biases.offset + head_desc.scales_biases.len];
            let mut w_gathered = Vec::with_capacity(active_ids.len() * w_row_bytes);
            let mut sb_gathered = Vec::with_capacity(active_ids.len() * sb_row_bytes);
            for &rid in &active_ids {
                let r = rid as usize;
                w_gathered.extend_from_slice(&w_src[r * w_row_bytes..(r + 1) * w_row_bytes]);
                sb_gathered.extend_from_slice(&sb_src[r * sb_row_bytes..(r + 1) * sb_row_bytes]);
            }
            let active_lm_head = Q4G64Desc {
                weights: seg.push_aligned(&w_gathered, active_ids.len(), w_cols),
                scales_biases: seg.push_aligned(&sb_gathered, active_ids.len(), sb_cols),
            };
            eprintln!(
                "[UPDATE-MTP] Tightened active_vocab: {} -> {} tokens",
                src_man.config.active_vocab_size, cfg.active_vocab_size
            );
            (active_token_ids, active_lm_head)
        } else {
            (
                copy_slice_from_donor(&mut seg, src_shared_base, src_man.shared_gpu.active_token_ids),
                copy_q4_from_donor(&mut seg, src_shared_base, src_man.shared_gpu.active_lm_head),
            )
        };

        let mtp_file = File::open(opts.mtp_safetensors)
            .with_context(|| format!("failed to open {}", opts.mtp_safetensors.display()))?;
        let mtp_mmap = unsafe { Mmap::map(&mtp_file)? };
        let mtp_src = TensorSource::from_single(SafeTensors::deserialize(&mtp_mmap)?);
        let pre_emb_raw =
            tensor_to_f32_vec(&mtp_src.tensor("mtp.pre_fc_norm_embedding.weight")?, 0.0)?;
        let mean_pre: f32 = pre_emb_raw.iter().sum::<f32>() / (pre_emb_raw.len().max(1) as f32);
        let mtp_norm_offset = if mean_pre < 0.25 { 1.0 } else { 0.0 };
        eprintln!(
            "[UPDATE-MTP] Packing distilled Native MTP head from {} (mtp_norm_offset={mtp_norm_offset})",
            opts.mtp_safetensors.display()
        );

        let pre_emb_v =
            tensor_to_f32_vec(&mtp_src.tensor("mtp.pre_fc_norm_embedding.weight")?, mtp_norm_offset)?;
        let pre_hid_v =
            tensor_to_f32_vec(&mtp_src.tensor("mtp.pre_fc_norm_hidden.weight")?, mtp_norm_offset)?;
        let mtp_final_v =
            tensor_to_f32_vec(&mtp_src.tensor("mtp.norm.weight")?, mtp_norm_offset)?;
        let pre_fc_norm_emb = seg.push_f32_slice(&pre_emb_v, pre_emb_v.len(), 1);
        let pre_fc_norm_hid = seg.push_f32_slice(&pre_hid_v, pre_hid_v.len(), 1);
        let w_fc = RawQ4Matrix::from_safetensors(&mtp_src, "mtp.fc", None)?.emit(&mut seg);
        let decoder = pack_full_gqa_layer(&mtp_src, "mtp.layers.0", 0, mtp_norm_offset, None, &mut seg)?;
        let mtp_final_norm = seg.push_f32_slice(&mtp_final_v, mtp_final_v.len(), 1);
        let mtp = Some(MtpBlockDesc {
            pre_fc_norm_emb,
            pre_fc_norm_hid,
            w_fc,
            decoder,
            final_norm: mtp_final_norm,
        });

        let bytes = seg.finish_page_aligned();
        let file_offset = cursor;
        let byte_len = bytes.len();
        writer.write_all(&bytes)?;
        cursor += byte_len;
        SharedGpuSegment {
            file_offset,
            byte_len,
            final_norm,
            active_token_ids,
            active_lm_head,
            mtp,
        }
    };

    // 3. Copy all SuperBlocks byte-for-byte
    let mut superblocks = Vec::with_capacity(src_man.superblocks.len());
    for sb in &src_man.superblocks {
        let slice = &src_mmap[sb.file_offset..sb.file_offset + sb.byte_len];
        let mut new_sb = sb.clone();
        new_sb.file_offset = cursor;
        writer.write_all(slice)?;
        cursor += slice.len();
        superblocks.push(new_sb);
    }

    // 4. Copy Vision Tower byte-for-byte if present
    let vision = if let Some(ref v) = src_man.vision {
        let mut new_v = v.clone();
        let sh_slice = &src_mmap[v.shared.file_offset..v.shared.file_offset + v.shared.byte_len];
        new_v.shared.file_offset = cursor;
        writer.write_all(sh_slice)?;
        cursor += sh_slice.len();
        for blk in &mut new_v.blocks {
            let b_slice = &src_mmap[blk.file_offset..blk.file_offset + blk.byte_len];
            blk.file_offset = cursor;
            writer.write_all(b_slice)?;
            cursor += b_slice.len();
        }
        Some(new_v)
    } else {
        None
    };

    let manifest = HswManifest {
        version: HSW_VERSION,
        config: cfg,
        cpu_embed,
        shared_gpu,
        superblocks,
        vision,
    };
    let manifest_bytes = serde_json::to_vec(&manifest)?;
    ensure!(20 + manifest_bytes.len() <= HEADER_RESERVED_BYTES, "manifest JSON overflow");

    writer.flush()?;
    let mut raw_file = writer.into_inner()?;
    raw_file.seek(SeekFrom::Start(0))?;
    raw_file.write_all(HSW_MAGIC)?;
    raw_file.write_all(&HSW_VERSION.to_le_bytes())?;
    raw_file.write_all(&(manifest_bytes.len() as u64).to_le_bytes())?;
    raw_file.write_all(&manifest_bytes)?;
    raw_file.sync_all()?;

    let src_tok = opts.input_hsw.with_extension("tokenizer.json");
    let dst_tok = opts.output_hsw.with_extension("tokenizer.json");
    if src_tok.exists() && dst_tok != src_tok {
        let _ = std::fs::copy(&src_tok, &dst_tok);
    }

    eprintln!(
        "[UPDATE-MTP] Wrote {} ({:.2} MiB total; active_vocab={}; vision={})",
        opts.output_hsw.display(),
        cursor as f64 / (1024.0 * 1024.0),
        manifest.config.active_vocab_size,
        manifest.vision.is_some()
    );
    Ok(manifest)
}
