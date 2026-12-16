//! Pure-Rust zero-copy GGUF v2/v3 reader and GGML dequantizer (`F32`, `F16`, `BF16`,
//! `Q4_0`, `Q8_0`, `Q4_K`, `Q5_K`, `Q6_K`) for packing GGUF + `mmproj` weights directly into
//! `hs-qwen-metal` 16KB page-aligned `.hsw` bundles without `llama.cpp`.

use anyhow::{Context, Result, bail, ensure};
use half::f16;
use memmap2::Mmap;
use rayon::prelude::*;
use std::{collections::HashMap, fs::File, path::Path};

pub const GGML_TYPE_F32: u32 = 0;
pub const GGML_TYPE_F16: u32 = 1;
pub const GGML_TYPE_Q4_0: u32 = 2;
pub const GGML_TYPE_Q8_0: u32 = 8;
pub const GGML_TYPE_Q4_K: u32 = 12;
pub const GGML_TYPE_Q5_K: u32 = 13;
pub const GGML_TYPE_Q6_K: u32 = 14;
pub const GGML_TYPE_BF16: u32 = 30;

#[derive(Debug, Clone)]
pub struct GgufTensorInfo {
    pub name: String,
    /// GGML dimension order: `dims[0]` is innermost (contiguous / `cols` for 2D weights).
    pub dims: Vec<usize>,
    pub ggml_type: u32,
    /// Byte offset relative to the start of the GGUF tensor data section.
    pub rel_offset: usize,
}

impl GgufTensorInfo {
    pub fn numel(&self) -> usize {
        self.dims.iter().product::<usize>().max(1)
    }
}

pub struct GgufFile {
    mmap: Mmap,
    data_offset: usize,
    tensors: HashMap<String, GgufTensorInfo>,
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    fn read_exact(&mut self, n: usize) -> Result<&'a [u8]> {
        ensure!(
            self.pos + n <= self.data.len(),
            "unexpected EOF in GGUF at offset {} (need {n} bytes, len {})",
            self.pos,
            self.data.len()
        );
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }

    fn read_u8(&mut self) -> Result<u8> {
        Ok(self.read_exact(1)?[0])
    }

    fn read_u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.read_exact(4)?.try_into()?))
    }

    fn read_u64(&mut self) -> Result<u64> {
        Ok(u64::from_le_bytes(self.read_exact(8)?.try_into()?))
    }

    fn read_string(&mut self) -> Result<String> {
        let len = self.read_u64()? as usize;
        let bytes = self.read_exact(len)?;
        Ok(String::from_utf8_lossy(bytes).into_owned())
    }

    fn skip_value(&mut self, vtype: u32) -> Result<()> {
        match vtype {
            0 | 1 | 7 => {
                self.read_exact(1)?;
            }
            2 | 3 => {
                self.read_exact(2)?;
            }
            4 | 5 | 6 => {
                self.read_exact(4)?;
            }
            10 | 11 | 12 => {
                self.read_exact(8)?;
            }
            8 => {
                let len = self.read_u64()? as usize;
                self.read_exact(len)?;
            }
            9 => {
                let elem_type = self.read_u32()?;
                let count = self.read_u64()? as usize;
                for _ in 0..count {
                    self.skip_value(elem_type)?;
                }
            }
            other => bail!("unsupported GGUF metadata value type {other}"),
        }
        Ok(())
    }
}

pub fn ggml_block_info(ggml_type: u32) -> Result<(usize, usize)> {
    match ggml_type {
        GGML_TYPE_F32 => Ok((1, 4)),
        GGML_TYPE_F16 | GGML_TYPE_BF16 => Ok((1, 2)),
        GGML_TYPE_Q4_0 => Ok((32, 18)),
        GGML_TYPE_Q8_0 => Ok((32, 34)),
        GGML_TYPE_Q4_K => Ok((256, 144)),
        GGML_TYPE_Q5_K => Ok((256, 176)),
        GGML_TYPE_Q6_K => Ok((256, 210)),
        other => bail!("unsupported GGML tensor type {other}"),
    }
}

#[inline]
fn f16_from_le(b: &[u8]) -> f32 {
    f16::from_bits(u16::from_le_bytes([b[0], b[1]])).to_f32()
}

#[inline]
fn bf16_from_le(b: &[u8]) -> f32 {
    let bits = (u16::from_le_bytes([b[0], b[1]]) as u32) << 16;
    f32::from_bits(bits)
}

#[inline]
fn get_scale_min_k4(j: usize, q: &[u8]) -> (u8, u8) {
    if j < 4 {
        (q[j] & 63, q[j + 4] & 63)
    } else {
        (
            (q[j + 4] & 0x0F) | ((q[j - 4] >> 6) << 4),
            (q[j + 4] >> 4) | ((q[j] >> 6) << 4),
        )
    }
}

/// Bit-exact GGML dequantization of a single contiguous row of `k` elements into `out[0..k]`.
pub fn dequantize_row_ggml(ggml_type: u32, src: &[u8], out: &mut [f32]) -> Result<()> {
    let k = out.len();
    match ggml_type {
        GGML_TYPE_F32 => {
            ensure!(src.len() >= k * 4, "F32 src too short");
            for (dst, ch) in out.iter_mut().zip(src.chunks_exact(4)) {
                *dst = f32::from_le_bytes([ch[0], ch[1], ch[2], ch[3]]);
            }
        }
        GGML_TYPE_F16 => {
            ensure!(src.len() >= k * 2, "F16 src too short");
            for (dst, ch) in out.iter_mut().zip(src.chunks_exact(2)) {
                *dst = f16_from_le(ch);
            }
        }
        GGML_TYPE_BF16 => {
            ensure!(src.len() >= k * 2, "BF16 src too short");
            for (dst, ch) in out.iter_mut().zip(src.chunks_exact(2)) {
                *dst = bf16_from_le(ch);
            }
        }
        GGML_TYPE_Q4_0 => {
            ensure!(k % 32 == 0, "Q4_0 row len {k} not multiple of 32");
            let nb = k / 32;
            ensure!(src.len() >= nb * 18, "Q4_0 src too short");
            for b in 0..nb {
                let blk = &src[b * 18..(b + 1) * 18];
                let d = f16_from_le(&blk[0..2]);
                let qs = &blk[2..18];
                let y = &mut out[b * 32..(b + 1) * 32];
                for j in 0..16 {
                    let x0 = ((qs[j] & 0x0F) as i32) - 8;
                    let x1 = ((qs[j] >> 4) as i32) - 8;
                    y[j] = (x0 as f32) * d;
                    y[j + 16] = (x1 as f32) * d;
                }
            }
        }
        GGML_TYPE_Q8_0 => {
            ensure!(k % 32 == 0, "Q8_0 row len {k} not multiple of 32");
            let nb = k / 32;
            ensure!(src.len() >= nb * 34, "Q8_0 src too short");
            for b in 0..nb {
                let blk = &src[b * 34..(b + 1) * 34];
                let d = f16_from_le(&blk[0..2]);
                let qs = &blk[2..34];
                let y = &mut out[b * 32..(b + 1) * 32];
                for j in 0..32 {
                    y[j] = (qs[j] as i8 as f32) * d;
                }
            }
        }
        GGML_TYPE_Q4_K => {
            ensure!(k % 256 == 0, "Q4_K row len {k} not multiple of 256");
            let nb = k / 256;
            ensure!(src.len() >= nb * 144, "Q4_K src too short");
            for b in 0..nb {
                let blk = &src[b * 144..(b + 1) * 144];
                let d = f16_from_le(&blk[0..2]);
                let dmin = f16_from_le(&blk[2..4]);
                let scales = &blk[4..16];
                let qs = &blk[16..144];
                let mut y_off = b * 256;
                let mut q_off = 0usize;
                let mut is = 0usize;
                for _ in 0..4 {
                    let (sc1, m1_u) = get_scale_min_k4(is, scales);
                    let (sc2, m2_u) = get_scale_min_k4(is + 1, scales);
                    let d1 = d * (sc1 as f32);
                    let m1 = dmin * (m1_u as f32);
                    let d2 = d * (sc2 as f32);
                    let m2 = dmin * (m2_u as f32);
                    let q = &qs[q_off..q_off + 32];
                    for l in 0..32 {
                        out[y_off + l] = d1 * ((q[l] & 0x0F) as f32) - m1;
                    }
                    for l in 0..32 {
                        out[y_off + 32 + l] = d2 * ((q[l] >> 4) as f32) - m2;
                    }
                    y_off += 64;
                    q_off += 32;
                    is += 2;
                }
            }
        }
        GGML_TYPE_Q5_K => {
            ensure!(k % 256 == 0, "Q5_K row len {k} not multiple of 256");
            let nb = k / 256;
            ensure!(src.len() >= nb * 176, "Q5_K src too short");
            for b in 0..nb {
                let blk = &src[b * 176..(b + 1) * 176];
                let d = f16_from_le(&blk[0..2]);
                let dmin = f16_from_le(&blk[2..4]);
                let scales = &blk[4..16];
                let qh = &blk[16..48];
                let qs = &blk[48..176];
                let mut y_off = b * 256;
                let mut q_off = 0usize;
                let mut is = 0usize;
                let mut u1: u8 = 1;
                let mut u2: u8 = 2;
                for _ in 0..4 {
                    let (sc1, m1_u) = get_scale_min_k4(is, scales);
                    let (sc2, m2_u) = get_scale_min_k4(is + 1, scales);
                    let d1 = d * (sc1 as f32);
                    let m1 = dmin * (m1_u as f32);
                    let d2 = d * (sc2 as f32);
                    let m2 = dmin * (m2_u as f32);
                    let ql = &qs[q_off..q_off + 32];
                    for l in 0..32 {
                        let h1 = if (qh[l] & u1) != 0 { 16u8 } else { 0u8 };
                        out[y_off + l] = d1 * (((ql[l] & 0x0F) + h1) as f32) - m1;
                    }
                    for l in 0..32 {
                        let h2 = if (qh[l] & u2) != 0 { 16u8 } else { 0u8 };
                        out[y_off + 32 + l] = d2 * (((ql[l] >> 4) + h2) as f32) - m2;
                    }
                    y_off += 64;
                    q_off += 32;
                    is += 2;
                    u1 <<= 2;
                    u2 <<= 2;
                }
            }
        }
        GGML_TYPE_Q6_K => {
            ensure!(k % 256 == 0, "Q6_K row len {k} not multiple of 256");
            let nb = k / 256;
            ensure!(src.len() >= nb * 210, "Q6_K src too short");
            for b in 0..nb {
                let blk = &src[b * 210..(b + 1) * 210];
                let ql_all = &blk[0..128];
                let qh_all = &blk[128..192];
                let sc_all = &blk[192..208];
                let d = f16_from_le(&blk[208..210]);
                for half_i in 0..2 {
                    let y = &mut out[b * 256 + half_i * 128..b * 256 + (half_i + 1) * 128];
                    let ql = &ql_all[half_i * 64..(half_i + 1) * 64];
                    let qh = &qh_all[half_i * 32..(half_i + 1) * 32];
                    let sc = &sc_all[half_i * 8..(half_i + 1) * 8];
                    for l in 0..32 {
                        let is = l / 16;
                        let q1 = (((ql[l] & 0x0F) | (((qh[l] >> 0) & 3) << 4)) as i32) - 32;
                        let q2 = (((ql[l + 32] & 0x0F) | (((qh[l] >> 2) & 3) << 4)) as i32) - 32;
                        let q3 = (((ql[l] >> 4) | (((qh[l] >> 4) & 3) << 4)) as i32) - 32;
                        let q4 = (((ql[l + 32] >> 4) | (((qh[l] >> 6) & 3) << 4)) as i32) - 32;
                        y[l] = d * ((sc[is] as i8) as f32) * (q1 as f32);
                        y[l + 32] = d * ((sc[is + 2] as i8) as f32) * (q2 as f32);
                        y[l + 64] = d * ((sc[is + 4] as i8) as f32) * (q3 as f32);
                        y[l + 96] = d * ((sc[is + 6] as i8) as f32) * (q4 as f32);
                    }
                }
            }
        }
        other => bail!("unsupported GGML dequantization type {other}"),
    }
    Ok(())
}

impl GgufFile {
    pub fn open(path: &Path) -> Result<Self> {
        let f = File::open(path).with_context(|| format!("failed to open GGUF {}", path.display()))?;
        let mmap = unsafe { Mmap::map(&f)? };
        let mut cur = Cursor::new(&mmap);
        let magic = cur.read_exact(4)?;
        ensure!(magic == b"GGUF", "invalid GGUF magic in {}", path.display());
        let version = cur.read_u32()?;
        ensure!(
            version == 2 || version == 3,
            "unsupported GGUF version {version} in {}",
            path.display()
        );
        let tensor_count = cur.read_u64()? as usize;
        let kv_count = cur.read_u64()? as usize;

        let mut alignment: usize = 32;
        for _ in 0..kv_count {
            let key = cur.read_string()?;
            let vtype = cur.read_u32()?;
            if key == "general.alignment" {
                match vtype {
                    4 => alignment = cur.read_u32()? as usize,
                    10 => alignment = cur.read_u64()? as usize,
                    0 => alignment = cur.read_u8()? as usize,
                    _ => cur.skip_value(vtype)?,
                }
            } else {
                cur.skip_value(vtype)?;
            }
        }

        let mut tensors = HashMap::with_capacity(tensor_count);
        for _ in 0..tensor_count {
            let name = cur.read_string()?;
            let n_dims = cur.read_u32()? as usize;
            let mut dims = Vec::with_capacity(n_dims);
            for _ in 0..n_dims {
                dims.push(cur.read_u64()? as usize);
            }
            let ggml_type = cur.read_u32()?;
            let rel_offset = cur.read_u64()? as usize;
            tensors.insert(
                name.clone(),
                GgufTensorInfo {
                    name,
                    dims,
                    ggml_type,
                    rel_offset,
                },
            );
        }

        let align = alignment.max(1);
        let data_offset = (cur.pos + align - 1) & !(align - 1);
        ensure!(
            data_offset <= mmap.len(),
            "GGUF data_offset {data_offset} exceeds file len {}",
            mmap.len()
        );
        Ok(Self {
            mmap,
            data_offset,
            tensors,
        })
    }

    pub fn contains(&self, name: &str) -> bool {
        self.tensors.contains_key(name)
    }

    pub fn tensor_info(&self, name: &str) -> Result<&GgufTensorInfo> {
        self.tensors
            .get(name)
            .with_context(|| format!("missing tensor '{name}' in GGUF"))
    }

    pub fn tensor_bytes(&self, info: &GgufTensorInfo) -> Result<&[u8]> {
        let (blk_elems, blk_bytes) = ggml_block_info(info.ggml_type)?;
        let numel = info.numel();
        ensure!(
            numel % blk_elems == 0,
            "tensor '{}' numel={numel} not divisible by block size {blk_elems}",
            info.name
        );
        let byte_len = (numel / blk_elems) * blk_bytes;
        let start = self.data_offset + info.rel_offset;
        ensure!(
            start + byte_len <= self.mmap.len(),
            "tensor '{}' [{start}..{}] exceeds GGUF file len {} (incomplete download?)",
            info.name,
            start + byte_len,
            self.mmap.len()
        );
        Ok(&self.mmap[start..start + byte_len])
    }

    /// Reads an entire tensor as FP32 (flattened in C row-major order, matching GGML contiguous layout).
    pub fn read_f32_vec(&self, name: &str) -> Result<Vec<f32>> {
        let info = self.tensor_info(name)?;
        let raw = self.tensor_bytes(info)?;
        let numel = info.numel();
        let mut out = vec![0.0f32; numel];
        let cols = info.dims.first().copied().unwrap_or(numel);
        let rows = numel / cols.max(1);
        let (blk_elems, blk_bytes) = ggml_block_info(info.ggml_type)?;
        if cols % blk_elems == 0 && rows > 1 {
            let row_bytes = (cols / blk_elems) * blk_bytes;
            out.par_chunks_mut(cols)
                .enumerate()
                .try_for_each(|(r, dst_row)| {
                    dequantize_row_ggml(
                        info.ggml_type,
                        &raw[r * row_bytes..(r + 1) * row_bytes],
                        dst_row,
                    )
                })?;
        } else {
            dequantize_row_ggml(info.ggml_type, raw, &mut out)?;
        }
        Ok(out)
    }

    /// Reads a tensor directly into FP16 `u16` bits using parallel row-wise dequantization (no large FP32 intermediate).
    pub fn read_f16_bits(&self, name: &str) -> Result<Vec<u16>> {
        let info = self.tensor_info(name)?;
        let raw = self.tensor_bytes(info)?;
        let numel = info.numel();
        let cols = info.dims.first().copied().unwrap_or(numel);
        let rows = numel / cols.max(1);
        let (blk_elems, blk_bytes) = ggml_block_info(info.ggml_type)?;
        let mut out = vec![0u16; numel];
        if cols % blk_elems == 0 && rows > 1 {
            let row_bytes = (cols / blk_elems) * blk_bytes;
            out.par_chunks_mut(cols)
                .enumerate()
                .try_for_each(|(r, dst_row)| -> Result<()> {
                    let mut tmp = vec![0.0f32; cols];
                    dequantize_row_ggml(
                        info.ggml_type,
                        &raw[r * row_bytes..(r + 1) * row_bytes],
                        &mut tmp,
                    )?;
                    for (d, &v) in dst_row.iter_mut().zip(tmp.iter()) {
                        *d = f16::from_f32(v).to_bits();
                    }
                    Ok(())
                })?;
        } else {
            let mut tmp = vec![0.0f32; numel];
            dequantize_row_ggml(info.ggml_type, raw, &mut tmp)?;
            for (d, &v) in out.iter_mut().zip(tmp.iter()) {
                *d = f16::from_f32(v).to_bits();
            }
        }
        Ok(out)
    }

    /// Streams a row slice `[row_start..row_start+row_count]` of a 2D GGML matrix (`dims = [cols, total_rows]`)
    /// directly into `hs-qwen-metal` Q4G64 (`weights_u32`, `sb_f16x2`) via parallel row-wise ARM64 NEON quantization.
    pub fn read_q4g64_rows<F>(
        &self,
        name: &str,
        row_start: usize,
        row_count: Option<usize>,
        quant_row_fn: F,
    ) -> Result<(usize, usize, Vec<u32>, Vec<u16>)>
    where
        F: Fn(&[f32], &mut [u32], &mut [u16]) + Sync,
    {
        let info = self.tensor_info(name)?;
        ensure!(
            info.dims.len() == 2,
            "expected 2D matrix for '{name}', got dims {:?}",
            info.dims
        );
        let cols = info.dims[0];
        let total_rows = info.dims[1];
        let rows = row_count.unwrap_or(total_rows.saturating_sub(row_start));
        ensure!(
            row_start + rows <= total_rows,
            "row slice {row_start}..{} out of bounds for '{name}' (rows={total_rows})",
            row_start + rows
        );
        ensure!(cols % 64 == 0, "matrix '{name}' cols={cols} not divisible by 64");

        let (blk_elems, blk_bytes) = ggml_block_info(info.ggml_type)?;
        ensure!(
            cols % blk_elems == 0,
            "matrix '{name}' cols={cols} not divisible by GGML block size {blk_elems}"
        );
        let raw = self.tensor_bytes(info)?;
        let row_bytes = (cols / blk_elems) * blk_bytes;
        let words_per_row = cols / 8;
        let sb_per_row = (cols / 64) * 2;
        let mut weights = vec![0u32; rows * words_per_row];
        let mut sb_f16x2 = vec![0u16; rows * sb_per_row];

        weights
            .par_chunks_mut(words_per_row)
            .zip(sb_f16x2.par_chunks_mut(sb_per_row))
            .enumerate()
            .try_for_each(|(r_rel, (w_row, sb_row))| -> Result<()> {
                let r = row_start + r_rel;
                let mut f32_row = vec![0.0f32; cols];
                dequantize_row_ggml(
                    info.ggml_type,
                    &raw[r * row_bytes..(r + 1) * row_bytes],
                    &mut f32_row,
                )?;
                quant_row_fn(&f32_row, w_row, sb_row);
                Ok(())
            })?;

        Ok((rows, cols, weights, sb_f16x2))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_dequant_q8_0_exact() {
        let mut blk = vec![0u8; 34];
        let scale = f16::from_f32(0.5);
        blk[0..2].copy_from_slice(&scale.to_bits().to_le_bytes());
        for i in 0..32 {
            blk[2 + i] = ((i as i8) - 16) as u8;
        }
        let mut out = vec![0.0f32; 32];
        dequantize_row_ggml(GGML_TYPE_Q8_0, &blk, &mut out).unwrap();
        for i in 0..32 {
            let expected = ((i as i32) - 16) as f32 * 0.5;
            assert!((out[i] - expected).abs() < 1e-6);
        }
    }

    #[test]
    fn test_dequant_q4_k_exact() {
        let mut blk = vec![0u8; 144];
        blk[0..2].copy_from_slice(&f16::from_f32(1.0).to_bits().to_le_bytes()); // d = 1
        blk[2..4].copy_from_slice(&f16::from_f32(0.5).to_bits().to_le_bytes()); // dmin = 0.5
        // Set sc=2, m=1 for sub-block 0 and sc=3, m=2 for sub-block 1
        blk[4 + 0] = 2;
        blk[4 + 4] = 1;
        blk[4 + 1] = 3;
        blk[4 + 5] = 2;
        // qs[0..32]: low nibble = 5, high nibble = 7 -> byte = (7 << 4) | 5 = 0x75
        for l in 0..32 {
            blk[16 + l] = 0x75;
        }
        let mut out = vec![0.0f32; 256];
        dequantize_row_ggml(GGML_TYPE_Q4_K, &blk, &mut out).unwrap();
        // sub-block 0: d1=2, m1=0.5, q=5 -> 2*5 - 0.5 = 9.5
        assert!((out[0] - 9.5).abs() < 1e-5);
        assert!((out[31] - 9.5).abs() < 1e-5);
        // sub-block 1: d2=3, m2=1.0, q=7 -> 3*7 - 1.0 = 20.0
        assert!((out[32] - 20.0).abs() < 1e-5);
        assert!((out[63] - 20.0).abs() < 1e-5);
    }

    #[test]
    fn test_dequant_q6_k_exact() {
        let mut blk = vec![0u8; 210];
        // d = 0.25
        blk[208..210].copy_from_slice(&f16::from_f32(0.25).to_bits().to_le_bytes());
        // scales[0..8] = [2, 2, -1, -1, 3, 3, 4, 4]
        blk[192] = 2u8;
        blk[194] = (-1i8) as u8;
        blk[196] = 3u8;
        blk[198] = 4u8;
        // For l=0: q1=33 (33-32=+1 -> low=1, hi=2<<4), q2=30 (30-32=-2 -> low=14, hi=1<<4),
        // q3=35 (35-32=+3 -> high_nib=3, hi=2<<4), q4=32 (32-32=0 -> high_nib=0, hi=2<<4)
        blk[0] = (3 << 4) | 1; // ql[0]: q1_lo=1, q3_lo=3
        blk[32] = (0 << 4) | 14; // ql[32]: q2_lo=14, q4_lo=0
        blk[128] = (2 << 0) | (1 << 2) | (2 << 4) | (2 << 6); // qh[0]
        let mut out = vec![0.0f32; 256];
        dequantize_row_ggml(GGML_TYPE_Q6_K, &blk, &mut out).unwrap();
        assert!((out[0] - 0.25 * 2.0 * 1.0).abs() < 1e-5);
        assert!((out[32] - 0.25 * (-1.0) * (-2.0)).abs() < 1e-5);
        assert!((out[64] - 0.25 * 3.0 * 3.0).abs() < 1e-5);
        assert!((out[96] - 0.25 * 4.0 * 0.0).abs() < 1e-5);
    }
}
