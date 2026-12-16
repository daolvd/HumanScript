//! Tiered SSD-Paged KV Cache (`KvPage64` = exact `9 × 16 KB` pages) + RAM `Block-MinMax` Sparse Index
//! + Persistent Zero-Copy `.hskv` (`HSKV0001`) Workspace Context Snapshot.
//!
//! Geometry per 64-token `KvPage64` per GQA layer (`4` KV heads, `head_dim = 256`, `Q8_0` group-32):
//! - `k_q`: `[64, 4, 256]` `i8`  = `65,536` B (`4.0 × 16 KB`)
//! - `v_q`: `[64, 4, 256]` `i8`  = `65,536` B (`4.0 × 16 KB`)
//! - `k_s`: `[64, 4, 8]`   `f32` =  `8,192` B (`0.5 × 16 KB`)
//! - `v_s`: `[64, 4, 8]`   `f32` =  `8,192` B (`0.5 × 16 KB`)
//! Total `KV_PAGE_BYTES`         = `147,456` B = **exact `9 × 16,384` B** (`0` bytes padding!).

use crate::format::{APPLE_PAGE_SIZE, align_up};
use crate::metal::{MetalBuffer, MetalDevice};
use anyhow::{Context, Result, bail, ensure};
use clap::ValueEnum;
use memmap2::{Mmap, MmapMut, MmapOptions};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

pub const KV_PAGE_TOKENS: usize = 64;
pub const KV_SUBCENTROIDS_PER_PAGE: usize = 8; // 8 x 8-token variance-free sub-centroids (`half`) per 64-token SSD page!

pub const SINK_PAGES: usize = 2; // First 128 tokens always pinned
pub const HOT_WINDOW_PAGES: usize = 64; // Recent 4,096 tokens always pinned in hot tier
pub const SPARSE_COLD_TOPK: usize = 32; // Top-32 cold pages (2,048 tokens) retrieved via Block-MinMax
pub const AUTO_SPARSE_THRESHOLD_TOKENS: usize = 32_768; // Exact full <= 32K, sparse-32 > 32K!
pub const SLAB_GROW_PAGES: usize = 64; // Grow sparse mmap in 4,096-token (64-page) slabs

pub const HSKV_MAGIC: &[u8; 8] = b"HSKV0001";

#[derive(Copy, Clone, Debug, PartialEq, Eq, ValueEnum)]
pub enum KvBudgetMode {
    /// Exact full attention up to `32,768` tokens (`512` pages); automatically switches to
    /// `sparse-32` (`2` Sink + `Top-32` Block-MinMax Cold + `64` Hot pages) + NVMe cold-page eviction above `32K`.
    Auto,
    /// Activate `sparse-32` + NVMe cold-page eviction immediately after `4,224` tokens (`66` pages).
    Sparse32,
    /// Always attend 100% of committed pages (`0..num_pages`) at every sequence length.
    Full,
}

impl KvBudgetMode {
    #[inline]
    pub fn use_sparse(self, prefix_len: usize) -> bool {
        let total_pages = prefix_len.div_ceil(KV_PAGE_TOKENS);
        let min_sparse_pages = SINK_PAGES + HOT_WINDOW_PAGES + SPARSE_COLD_TOPK; // 98 pages (6,272 tokens)
        match self {
            KvBudgetMode::Full => false,
            KvBudgetMode::Sparse32 => total_pages > min_sparse_pages,
            KvBudgetMode::Auto => {
                prefix_len > AUTO_SPARSE_THRESHOLD_TOKENS && total_pages > min_sparse_pages
            }
        }
    }

    #[inline]
    pub fn should_evict_cold_ssd(self, cur_pos: usize) -> bool {
        match self {
            KvBudgetMode::Full => false,
            KvBudgetMode::Sparse32 => cur_pos > (SINK_PAGES + HOT_WINDOW_PAGES) * KV_PAGE_TOKENS,
            KvBudgetMode::Auto => cur_pos > AUTO_SPARSE_THRESHOLD_TOKENS,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct HskvHeader {
    version: u32,
    context_hash: String,
    num_tokens: usize,
    frozen_full_pages: usize,
    rem_tokens: usize,
    num_slots: usize,
    use_mtp: bool,
    tokens_offset: usize,
    tokens_byte_len: usize,
    delta_conv_offset: usize,
    delta_conv_byte_len: usize,
    delta_state_offset: usize,
    delta_state_byte_len: usize,
    bounds_offset: usize,
    bounds_byte_len: usize,
    tail_superpage_offset: usize,
    tail_superpage_byte_len: usize,
    kv_pages_offset: usize,
    kv_pages_byte_len: usize,
}

pub struct MountedHskvBase {
    pub path: PathBuf,
    pub context_hash: String,
    pub tokens: Vec<u32>,
    pub use_mtp: bool,
    pub frozen_full_pages: usize,
    pub rem_tokens: usize,
    pub kv_pages_offset: usize,
    pub delta_conv_all: Vec<u8>,
    pub delta_state_all: Vec<u8>,
    pub frozen_bounds: Vec<u8>,
    pub tail_superpage: Vec<u8>,
    pub base_kv_buf: Option<MetalBuffer>,
    _mmap: Arc<Mmap>,
}

/// Manages the 16KB-aligned APFS sparse-file `mmap` KV pool, optional read-only `.hskv` frozen base,
/// private Branch-B speculative scratch page, and RAM-resident 8-sub-centroid (`half`) index.
pub struct SsdPagedKvPool {
    pub num_gqa_layers: usize,
    pub num_slots: usize, // `num_gqa_layers` (+ 1 if Native MTP is present)
    pub kv_vq_off: usize,
    pub kv_ks_off: usize,
    pub kv_vs_off: usize,
    pub kv_page_bytes: usize,
    pub bound_layer_bytes: usize,
    pub max_pages: usize,
    pub budget_mode: KvBudgetMode,

    // Mutable sparse-file session pool (holds pages `>= base_frozen_pages`)
    session_file: File,
    session_cap_pages: usize,
    session_mmap: Arc<MmapMut>,
    pub session_kv_buf: MetalBuffer,
    evicted_up_to_sess_page: usize,

    // Optional read-only `.hskv` base prefix (`0 .. base_frozen_pages`)
    pub mounted_base: Option<MountedHskvBase>,

    // Dedicated GPU-private scratch super-page (`num_slots * KV_PAGE_BYTES` = 1.27 MiB) for Branch-B speculative tokens (`0` SSD writes!)
    pub branch_b_scratch_buf: MetalBuffer,

    // RAM-resident `Block-MinMax` (`[alloc_bound_pages, 8, 4, 256]` `half2`) + active page table
    alloc_bound_pages: usize,
    pub page_bounds_buf: MetalBuffer,
    /// Temporary per-page scores `[4096]` `f32` for `fa4_score_cold_pages`
    pub page_scores_buf: MetalBuffer,
    /// Selected active page IDs `[max_active_pages]` `u32` + count `[1]` `u32`
    pub active_pages_buf: MetalBuffer,
}

fn create_unlinked_sparse_temp_file() -> Result<File> {
    let dir = std::env::temp_dir();
    let pid = std::process::id();
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp_path = dir.join(format!("hs-qwen-paged-kv-{pid}-{nanos}.hskv.tmp"));
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(true)
        .open(&tmp_path)
        .with_context(|| format!("failed to create sparse KV file {}", tmp_path.display()))?;
    // Unlink immediately so POSIX kernel reclaims disk blocks automatically on process exit/crash!
    let _ = fs::remove_file(&tmp_path);
    Ok(file)
}

impl SsdPagedKvPool {
    pub fn new(
        device: &MetalDevice,
        max_seq_len: usize,
        num_gqa_layers: usize,
        num_kv_heads: usize,
        head_dim: usize,
        has_mtp: bool,
        budget_mode: KvBudgetMode,
    ) -> Result<Self> {
        ensure!(num_gqa_layers > 0 && num_kv_heads > 0 && head_dim > 0 && head_dim % 32 == 0,
            "invalid GQA KV geometry (layers={num_gqa_layers}, kv_heads={num_kv_heads}, head_dim={head_dim})");
        let num_slots = num_gqa_layers + usize::from(has_mtp);
        let kq_bytes = KV_PAGE_TOKENS * num_kv_heads * head_dim;
        let ks_bytes = KV_PAGE_TOKENS * num_kv_heads * (head_dim / 32) * 4;
        let kv_vq_off = kq_bytes;
        let kv_ks_off = kq_bytes * 2;
        let kv_vs_off = kv_ks_off + ks_bytes;
        let kv_page_bytes = align_up(kv_vs_off + ks_bytes, APPLE_PAGE_SIZE);
        let bound_layer_bytes = KV_SUBCENTROIDS_PER_PAGE * num_kv_heads * head_dim * 2;

        // Always allow at least 16 extra tokens headroom for speculative drafts
        let max_pages = (max_seq_len + 16).div_ceil(KV_PAGE_TOKENS).max(4);
        let init_pages = SLAB_GROW_PAGES.min(max_pages).max(4);

        let session_file = create_unlinked_sparse_temp_file()?;
        let super_bytes = num_slots * kv_page_bytes;
        let init_bytes = init_pages * super_bytes;
        session_file.set_len(init_bytes as u64)?;
        let session_mmap = Arc::new(unsafe { MmapOptions::new().len(init_bytes).map_mut(&session_file)? });
        let session_kv_buf = device.wrap_mmap_mut_page_aligned(&session_mmap, 0, init_bytes)?;

        let branch_b_scratch_buf = device.alloc_private(super_bytes)?;
        let bound_super_bytes = num_slots * bound_layer_bytes;
        let page_bounds_buf = device.alloc_shared(init_pages * bound_super_bytes)?;
        let page_scores_buf = device.alloc_private(max_pages.max(64) * 4)?;
        // In `Full` mode up to `max_pages` page IDs may be listed; `[max_pages]` u32 at 256K is only 16 KiB!
        let active_pages_buf = device.alloc_shared((max_pages + 16) * 4)?;

        Ok(Self {
            num_gqa_layers,
            num_slots,
            kv_vq_off,
            kv_ks_off,
            kv_vs_off,
            kv_page_bytes,
            bound_layer_bytes,
            max_pages,
            budget_mode,
            session_file,
            session_cap_pages: init_pages,
            session_mmap,
            session_kv_buf,
            evicted_up_to_sess_page: 0,
            mounted_base: None,
            branch_b_scratch_buf,
            alloc_bound_pages: init_pages,
            page_bounds_buf,
            page_scores_buf,
            active_pages_buf,
        })
    }

    #[inline]
    pub fn base_frozen_pages(&self) -> usize {
        self.mounted_base
            .as_ref()
            .map(|b| b.frozen_full_pages)
            .unwrap_or(0)
    }

    #[inline]
    pub fn base_kv_buffer(&self) -> &MetalBuffer {
        self.mounted_base
            .as_ref()
            .and_then(|b| b.base_kv_buf.as_ref())
            .unwrap_or(&self.session_kv_buf)
    }

    pub fn reset_session(&mut self) {
        self.evicted_up_to_sess_page = 0;
    }

    pub fn unmount_base(&mut self) {
        self.mounted_base = None;
        self.evicted_up_to_sess_page = 0;
    }

    /// Grows the sparse `MmapMut` session pool and `page_bounds_buf` in `64`-page (`4,096`-token) slabs
    /// only when `needed_total_tokens` actually reaches them (`0` upfront RAM for unused 256K capacity!).
    /// Must be called between GPU command buffers (never while a command buffer is encoding).
    pub fn ensure_token_capacity(
        &mut self,
        device: &MetalDevice,
        needed_total_tokens: usize,
    ) -> Result<()> {
        let total_logical_pages = needed_total_tokens
            .div_ceil(KV_PAGE_TOKENS)
            .max(1)
            .min(self.max_pages);
        let frozen = self.base_frozen_pages();
        let needed_sess_pages = total_logical_pages.saturating_sub(frozen).max(1);

        if needed_sess_pages > self.session_cap_pages {
            let new_sess_pages = align_up(needed_sess_pages, SLAB_GROW_PAGES)
                .min(self.max_pages)
                .max(needed_sess_pages);
            let super_bytes = self.num_slots * self.kv_page_bytes;
            let new_bytes = new_sess_pages * super_bytes;

            // Drop previous MetalBuffer + MmapMut references before extending & remapping sparse file
            self.session_file.set_len(new_bytes as u64)?;
            let new_mmap =
                Arc::new(unsafe { MmapOptions::new().len(new_bytes).map_mut(&self.session_file)? });
            let new_buf = device.wrap_mmap_mut_page_aligned(&new_mmap, 0, new_bytes)?;
            self.session_kv_buf = new_buf;
            self.session_mmap = new_mmap;
            self.session_cap_pages = new_sess_pages;
        }

        if total_logical_pages > self.alloc_bound_pages {
            let new_bound_pages = align_up(total_logical_pages, SLAB_GROW_PAGES)
                .min(self.max_pages)
                .max(total_logical_pages);
            let bound_super_bytes = self.num_slots * self.bound_layer_bytes;
            let new_bounds = device.alloc_shared(new_bound_pages * bound_super_bytes)?;
            let copy_bytes = self.alloc_bound_pages * bound_super_bytes;
            new_bounds.as_mut_bytes()[..copy_bytes]
                .copy_from_slice(&self.page_bounds_buf.as_bytes()[..copy_bytes]);
            self.page_bounds_buf = new_bounds;
            self.alloc_bound_pages = new_bound_pages;
        }

        Ok(())
    }

    /// Flushes newly cooled session KV pages outside `[0..SINK_PAGES)` and `[cur_page - HOT_WINDOW_PAGES ..]`
    /// asynchronously to APFS NVMe SSD and marks their VM pages reclaimable (`MADV_DONTNEED`).
    pub fn maybe_evict_cold_pages(&mut self, cur_pos: usize) {
        if !self.budget_mode.should_evict_cold_ssd(cur_pos) {
            return;
        }
        let cur_logical_page = cur_pos / KV_PAGE_TOKENS;
        let cold_end_logical = cur_logical_page.saturating_sub(HOT_WINDOW_PAGES);
        if cold_end_logical <= SINK_PAGES {
            return;
        }
        let frozen = self.base_frozen_pages();
        // If frozen base pages exist in read-only `.hskv`, advise cold frozen pages > SINK_PAGES too!
        if let Some(ref base) = self.mounted_base {
            if let Some(ref bbuf) = base.base_kv_buf {
                let base_cold_end = cold_end_logical.min(base.frozen_full_pages);
                if base_cold_end > SINK_PAGES {
                    let super_bytes = self.num_slots * self.kv_page_bytes;
                    let off = SINK_PAGES * super_bytes;
                    let len = (base_cold_end - SINK_PAGES) * super_bytes;
                    if off + len <= bbuf.len() {
                        unsafe {
                            let ptr = base._mmap.as_ptr().add(base.kv_pages_offset + off)
                                as *mut libc::c_void;
                            let _ = libc::madvise(ptr, len, libc::MADV_DONTNEED);
                        }
                    }
                }
            }
        }

        if cold_end_logical <= frozen {
            return;
        }
        let target_sess_end = (cold_end_logical - frozen).min(self.session_cap_pages);
        let min_sess_start = SINK_PAGES.saturating_sub(frozen);
        let start_sess = self.evicted_up_to_sess_page.max(min_sess_start);

        // Evict in >= 8-page (10 MiB) batches to avoid excessive syscalls per decode sweep
        if target_sess_end >= start_sess + 8 {
            let super_bytes = self.num_slots * self.kv_page_bytes;
            let byte_off = start_sess * super_bytes;
            let byte_len = (target_sess_end - start_sess) * super_bytes;
            unsafe {
                let ptr = self.session_mmap.as_ptr().add(byte_off) as *mut libc::c_void;
                let _ = libc::msync(ptr, byte_len, libc::MS_ASYNC);
                let _ = libc::madvise(ptr, byte_len, libc::MADV_FREE_REUSABLE);
            }
            self.evicted_up_to_sess_page = target_sess_end;
        }
    }

    /// Populates `active_pages_buf` with consecutive `[0 .. num_pages)` for exact `Full` mode (`<= 32K` in `Auto`),
    /// returning `num_active_pages`.
    pub fn fill_dense_active_pages(&mut self, max_token_pos_excl: usize) -> usize {
        let n_pages = max_token_pos_excl.div_ceil(KV_PAGE_TOKENS).max(1);
        let dst = self.active_pages_buf.as_mut_slice::<u32>();
        for (i, slot) in dst[..n_pages].iter_mut().enumerate() {
            *slot = i as u32;
        }
        n_pages
    }

    /// Reads a logical super-page (`num_slots * kv_page_bytes`) from either `mounted_base` or `session_mmap`.
    fn read_logical_superpage_bytes(&self, logical_page: usize) -> &[u8] {
        let super_bytes = self.num_slots * self.kv_page_bytes;
        let frozen = self.base_frozen_pages();
        if logical_page < frozen {
            let base = self.mounted_base.as_ref().unwrap();
            let start = base.kv_pages_offset + logical_page * super_bytes;
            &base._mmap[start..start + super_bytes]
        } else {
            let sess_p = logical_page - frozen;
            let start = sess_p * super_bytes;
            &self.session_mmap[start..start + super_bytes]
        }
    }

    /// Atomically writes a persistent `.hskv` (`HSKV0001`) 16KB-page-aligned workspace context snapshot to SSD.
    #[allow(clippy::too_many_arguments)]
    pub fn save_hskv_snapshot(
        &self,
        path: &Path,
        context_hash: &str,
        tokens: &[u32],
        use_mtp: bool,
        delta_conv_slices: &[&[u8]],
        delta_state_slices: &[&[u8]],
    ) -> Result<()> {
        ensure!(!tokens.is_empty(), "cannot save empty .hskv snapshot");
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let num_tokens = tokens.len();
        let frozen_full_pages = num_tokens / KV_PAGE_TOKENS;
        let rem_tokens = num_tokens % KV_PAGE_TOKENS;
        let super_bytes = self.num_slots * self.kv_page_bytes;

        let tokens_byte_len = std::mem::size_of_val(tokens);
        let delta_conv_byte_len: usize = delta_conv_slices.iter().map(|s| s.len()).sum();
        let delta_state_byte_len: usize = delta_state_slices.iter().map(|s| s.len()).sum();
        let bounds_pages_to_save = num_tokens.div_ceil(KV_PAGE_TOKENS);
        let bounds_byte_len = bounds_pages_to_save * self.num_slots * self.bound_layer_bytes;
        let tail_superpage_byte_len = if rem_tokens > 0 { super_bytes } else { 0 };
        let kv_pages_byte_len = frozen_full_pages * super_bytes;

        let mut cur_off = APPLE_PAGE_SIZE; // Page 0 reserved for JSON header
        let tokens_offset = cur_off;
        cur_off = align_up(cur_off + tokens_byte_len, 64);
        let delta_conv_offset = cur_off;
        cur_off = align_up(cur_off + delta_conv_byte_len, 64);
        let delta_state_offset = cur_off;
        cur_off = align_up(cur_off + delta_state_byte_len, 64);
        let bounds_offset = cur_off;
        cur_off = align_up(cur_off + bounds_byte_len, 64);
        let tail_superpage_offset = cur_off;
        cur_off = align_up(cur_off + tail_superpage_byte_len, APPLE_PAGE_SIZE);
        let kv_pages_offset = cur_off;
        let total_file_bytes = align_up(kv_pages_offset + kv_pages_byte_len, APPLE_PAGE_SIZE);

        let hdr = HskvHeader {
            version: 1,
            context_hash: context_hash.to_string(),
            num_tokens,
            frozen_full_pages,
            rem_tokens,
            num_slots: self.num_slots,
            use_mtp,
            tokens_offset,
            tokens_byte_len,
            delta_conv_offset,
            delta_conv_byte_len,
            delta_state_offset,
            delta_state_byte_len,
            bounds_offset,
            bounds_byte_len,
            tail_superpage_offset,
            tail_superpage_byte_len,
            kv_pages_offset,
            kv_pages_byte_len,
        };
        let hdr_json = serde_json::to_vec(&hdr)?;
        ensure!(
            16 + hdr_json.len() <= APPLE_PAGE_SIZE,
            ".hskv header exceeded 16KB page"
        );

        let tmp_path = path.with_extension(format!("hskv.tmp.{}", std::process::id()));
        let mut f = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(true)
            .open(&tmp_path)?;
        f.set_len(total_file_bytes as u64)?;

        // Page 0: Magic (8B) + version (4B) + json_len (4B) + JSON
        let mut page0 = vec![0u8; APPLE_PAGE_SIZE];
        page0[..8].copy_from_slice(HSKV_MAGIC);
        page0[8..12].copy_from_slice(&1u32.to_le_bytes());
        page0[12..16].copy_from_slice(&(hdr_json.len() as u32).to_le_bytes());
        page0[16..16 + hdr_json.len()].copy_from_slice(&hdr_json);
        f.seek(SeekFrom::Start(0))?;
        f.write_all(&page0)?;

        let tok_bytes = unsafe {
            std::slice::from_raw_parts(tokens.as_ptr().cast::<u8>(), tokens_byte_len)
        };
        f.seek(SeekFrom::Start(tokens_offset as u64))?;
        f.write_all(tok_bytes)?;

        f.seek(SeekFrom::Start(delta_conv_offset as u64))?;
        for s in delta_conv_slices {
            f.write_all(s)?;
        }

        f.seek(SeekFrom::Start(delta_state_offset as u64))?;
        for s in delta_state_slices {
            f.write_all(s)?;
        }

        f.seek(SeekFrom::Start(bounds_offset as u64))?;
        f.write_all(&self.page_bounds_buf.as_bytes()[..bounds_byte_len])?;

        if rem_tokens > 0 {
            f.seek(SeekFrom::Start(tail_superpage_offset as u64))?;
            f.write_all(self.read_logical_superpage_bytes(frozen_full_pages))?;
        }

        if frozen_full_pages > 0 {
            f.seek(SeekFrom::Start(kv_pages_offset as u64))?;
            for p in 0..frozen_full_pages {
                f.write_all(self.read_logical_superpage_bytes(p))?;
            }
        }
        f.flush()?;
        drop(f);
        fs::rename(&tmp_path, path)?;
        Ok(())
    }

    /// Mounts a persistent `.hskv` file Zero-Copy via read-only `mmap` (`< 1.5 ms`, `0` GPU prefill sweeps!)
    /// if `path` exists and matches `(expected_hash, use_mtp, num_slots)`.
    /// Also stages `frozen_bounds` and any partial tail page (`rem_tokens > 0`) into `session_kv_buf` page `0`.
    pub fn try_mount_hskv_snapshot(
        &mut self,
        device: &MetalDevice,
        path: &Path,
        expected_hash: &str,
        use_mtp: bool,
    ) -> Result<bool> {
        // Fast path: already mounted in this daemon process!
        if let Some(ref base) = self.mounted_base {
            if base.path == path && base.context_hash == expected_hash && base.use_mtp == use_mtp {
                self.restore_mounted_tail_into_session()?;
                return Ok(true);
            }
        }
        if !path.exists() {
            return Ok(false);
        }
        let file = File::open(path)?;
        let mmap = Arc::new(unsafe { MmapOptions::new().map(&file)? });
        if mmap.len() < APPLE_PAGE_SIZE || &mmap[..8] != HSKV_MAGIC {
            return Ok(false);
        }
        let hdr_len = u32::from_le_bytes([mmap[12], mmap[13], mmap[14], mmap[15]]) as usize;
        if 16 + hdr_len > APPLE_PAGE_SIZE {
            return Ok(false);
        }
        let hdr: HskvHeader = match serde_json::from_slice(&mmap[16..16 + hdr_len]) {
            Ok(h) => h,
            Err(_) => return Ok(false),
        };
        let super_bytes = self.num_slots * self.kv_page_bytes;
        let expected_bounds_len = hdr
            .num_tokens
            .div_ceil(KV_PAGE_TOKENS)
            .saturating_mul(self.num_slots)
            .saturating_mul(self.bound_layer_bytes);
        let expected_tail_len = if hdr.rem_tokens > 0 { super_bytes } else { 0 };
        let expected_kv_len = hdr.frozen_full_pages.saturating_mul(super_bytes);
        let range_ok = |off: usize, len: usize| off.checked_add(len).is_some_and(|e| e <= mmap.len());

        if hdr.version != 1
            || hdr.context_hash != expected_hash
            || hdr.use_mtp != use_mtp
            || hdr.num_slots != self.num_slots
            || hdr.num_tokens == 0
            || hdr.num_tokens + 16 > self.max_pages * KV_PAGE_TOKENS
            || hdr.tokens_byte_len != hdr.num_tokens.saturating_mul(4)
            || hdr.bounds_byte_len != expected_bounds_len
            || hdr.tail_superpage_byte_len != expected_tail_len
            || hdr.kv_pages_byte_len != expected_kv_len
            || !range_ok(hdr.tokens_offset, hdr.tokens_byte_len)
            || !range_ok(hdr.delta_conv_offset, hdr.delta_conv_byte_len)
            || !range_ok(hdr.delta_state_offset, hdr.delta_state_byte_len)
            || !range_ok(hdr.bounds_offset, hdr.bounds_byte_len)
            || !range_ok(hdr.tail_superpage_offset, hdr.tail_superpage_byte_len)
            || !range_ok(hdr.kv_pages_offset, hdr.kv_pages_byte_len)
        {
            return Ok(false);
        }

        let mut tokens = vec![0u32; hdr.num_tokens];
        unsafe {
            std::ptr::copy_nonoverlapping(
                mmap.as_ptr().add(hdr.tokens_offset),
                tokens.as_mut_ptr().cast::<u8>(),
                hdr.tokens_byte_len,
            );
        }
        let delta_conv_all =
            mmap[hdr.delta_conv_offset..hdr.delta_conv_offset + hdr.delta_conv_byte_len].to_vec();
        let delta_state_all = mmap
            [hdr.delta_state_offset..hdr.delta_state_offset + hdr.delta_state_byte_len]
            .to_vec();
        let frozen_bounds =
            mmap[hdr.bounds_offset..hdr.bounds_offset + hdr.bounds_byte_len].to_vec();
        let tail_superpage = if hdr.rem_tokens > 0 {
            mmap[hdr.tail_superpage_offset
                ..hdr.tail_superpage_offset + hdr.tail_superpage_byte_len]
                .to_vec()
        } else {
            Vec::new()
        };

        let base_kv_buf = if hdr.frozen_full_pages > 0 {
            if hdr.kv_pages_offset % APPLE_PAGE_SIZE != 0
                || hdr.kv_pages_byte_len % APPLE_PAGE_SIZE != 0
            {
                bail!("corrupt .hskv page alignment");
            }
            Some(device.wrap_mmap_page_aligned(&mmap, hdr.kv_pages_offset, hdr.kv_pages_byte_len)?)
        } else {
            None
        };

        self.mounted_base = Some(MountedHskvBase {
            path: path.to_path_buf(),
            context_hash: hdr.context_hash,
            tokens,
            use_mtp,
            frozen_full_pages: hdr.frozen_full_pages,
            rem_tokens: hdr.rem_tokens,
            kv_pages_offset: hdr.kv_pages_offset,
            delta_conv_all,
            delta_state_all,
            frozen_bounds,
            tail_superpage,
            base_kv_buf,
            _mmap: mmap,
        });

        let num_toks = self.mounted_base.as_ref().unwrap().tokens.len();
        self.ensure_token_capacity(device, num_toks + 256)?;
        self.restore_mounted_tail_into_session()?;
        Ok(true)
    }

    pub fn restore_mounted_tail_into_session(&mut self) -> Result<()> {
        let Some(ref base) = self.mounted_base else {
            return Ok(());
        };
        let b_len = base.frozen_bounds.len();
        ensure!(
            b_len <= self.page_bounds_buf.len(),
            "mounted .hskv bounds ({b_len} B) exceed allocated page_bounds_buf ({} B)",
            self.page_bounds_buf.len()
        );
        self.page_bounds_buf.as_mut_bytes()[..b_len].copy_from_slice(&base.frozen_bounds);
        if base.rem_tokens > 0 {
            let t_len = base.tail_superpage.len();
            ensure!(
                t_len <= self.session_mmap.len(),
                "mounted .hskv tail superpage ({t_len} B) exceeds session_mmap ({} B)",
                self.session_mmap.len()
            );
            unsafe {
                std::ptr::copy_nonoverlapping(
                    base.tail_superpage.as_ptr(),
                    self.session_mmap.as_ptr() as *mut u8,
                    t_len,
                );
            }
        }
        self.evicted_up_to_sess_page = 0;
        Ok(())
    }
}
