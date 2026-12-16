//! Layer-Split Super-Block Streaming Engine for Qwen 3.5 4B (`8 x 4-layer` Super-Blocks).
//!
//! Supports three runtime modes:
//! 1. `LayerMode::UmaRing` (default, max speed `>= 120 tok/s`):
//!    8 page-aligned `newBufferWithBytesNoCopy` sub-range buffers over `.hsw` `mmap` pre-faulted
//!    into unified memory with `MTLResidencySet` attached to the `MTLCommandQueue` so GPU UAT
//!    page tables never re-fault during token generation.
//! 2. `LayerMode::Strict2Slot` (bounded 2-slot physical GPU buffer ring, ~480 MiB layer allocation):
//!    Allocates ONLY TWO reusable physical `MTLBuffer` slots (`slot[0]`, `slot[1]`, ~240 MiB each).
//! 3. `LayerMode::SsdStream` (extreme low-RSS `< 90 MiB` RSS streaming mode via `POSIX_MADV_SEQUENTIAL`):
//!    Streams the 8 Super-Blocks through OS page cache without retaining pages in RAM.

use crate::format::{APPLE_PAGE_SIZE, SuperBlockSegment};
use crate::metal::{CommandQueue, MetalBuffer, MetalDevice, ResidencySet};
use anyhow::Result;
use clap::ValueEnum;
use memmap2::Mmap;
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum LayerMode {
    /// IOGPU superpage-backed `MTLResourceStorageModePrivate` 8-segment ring (~96-110 GB/s max GPU BW, evicts mmap cache after blit).
    MetalPrivate,
    /// Zero-copy 8-segment UMA ring with CommandQueue ResidencySet (zero anonymous RAM, ~390 MiB phys_footprint).
    UmaRing,
    /// Strict 2-slot physical buffer ping-pong (~480 MiB total layer GPU buffer allocation).
    Strict2Slot,
    /// Extreme low-RSS streaming (`POSIX_MADV_SEQUENTIAL`, ~75 MiB RSS / ~390 MiB footprint).
    SsdStream,
}

#[allow(dead_code)]
pub enum LayerRing {
    UmaRing {
        blocks: Vec<MetalBuffer>,
        residency_set: Option<ResidencySet>,
        mode: LayerMode,
    },
    Strict2Slot {
        slots: [MetalBuffer; 2],
        slot_loaded_block: [Option<usize>; 2],
        residency_set: Option<ResidencySet>,
        mmap: Arc<Mmap>,
        segments: Vec<SuperBlockSegment>,
    },
}

impl LayerRing {
    pub fn new(
        device: &MetalDevice,
        queue: &CommandQueue,
        shared_gpu_buf: &MetalBuffer,
        mmap: &Arc<Mmap>,
        segments: &[SuperBlockSegment],
        mode: LayerMode,
    ) -> Result<Self> {
        match mode {
            LayerMode::MetalPrivate => {
                let mut blocks = Vec::with_capacity(segments.len());
                let residency_set = device.try_new_residency_set(segments.len() + 2);
                if let Some(ref rs) = residency_set {
                    rs.add_buffer(shared_gpu_buf);
                }
                for seg in segments {
                    let staging =
                        device.wrap_mmap_page_aligned(mmap, seg.file_offset, seg.byte_len)?;
                    let priv_buf = device.alloc_private(seg.byte_len)?;
                    let cb = queue.command_buffer()?;
                    cb.blit_copy(&staging, 0, &priv_buf, 0, seg.byte_len)?;
                    cb.commit_and_wait()?;
                    drop(staging);
                    // Drop clean file-backed mmap pages immediately so zero RAM is duplicated!
                    unsafe {
                        let _ = libc::madvise(
                            mmap.as_ptr().add(seg.file_offset) as *mut libc::c_void,
                            seg.byte_len,
                            libc::MADV_DONTNEED,
                        );
                    }
                    if let Some(ref rs) = residency_set {
                        rs.add_buffer(&priv_buf);
                    }
                    blocks.push(priv_buf);
                }
                if let Some(ref rs) = residency_set {
                    rs.commit();
                    rs.request_residency();
                    queue.attach_residency_set(rs);
                }
                Ok(Self::UmaRing {
                    blocks,
                    residency_set,
                    mode,
                })
            }
            LayerMode::UmaRing => {
                let mut blocks = Vec::with_capacity(segments.len());
                let residency_set = device.try_new_residency_set(segments.len() + 2);
                if let Some(ref rs) = residency_set {
                    rs.add_buffer(shared_gpu_buf);
                }

                // Pre-fault pages ONCE at load time with `POSIX_MADV_WILLNEED` + `POSIX_MADV_RANDOM`
                // (prevents XNU sequential-eviction behind cursor so GPU hits 150 GB/s DRAM!).
                let mut checksum: u8 = 0;
                for seg in segments {
                    madvise_range(mmap, seg.file_offset, seg.byte_len, libc::POSIX_MADV_WILLNEED);
                    let slice = &mmap[seg.file_offset..seg.file_offset + seg.byte_len];
                    let mut off = 0;
                    while off < slice.len() {
                        checksum = checksum.wrapping_add(unsafe { *slice.get_unchecked(off) });
                        off += APPLE_PAGE_SIZE;
                    }
                    madvise_range(mmap, seg.file_offset, seg.byte_len, libc::POSIX_MADV_RANDOM);
                    let buf =
                        device.wrap_mmap_page_aligned(mmap, seg.file_offset, seg.byte_len)?;
                    if let Some(ref rs) = residency_set {
                        rs.add_buffer(&buf);
                    }
                    blocks.push(buf);
                }
                std::hint::black_box(checksum);

                if let Some(ref rs) = residency_set {
                    rs.commit();
                    rs.request_residency();
                    queue.attach_residency_set(rs);
                }
                Ok(Self::UmaRing {
                    blocks,
                    residency_set,
                    mode,
                })
            }
            LayerMode::SsdStream => {
                let mut blocks = Vec::with_capacity(segments.len());
                for seg in segments {
                    madvise_range(
                        mmap,
                        seg.file_offset,
                        seg.byte_len,
                        libc::POSIX_MADV_SEQUENTIAL,
                    );
                    let buf =
                        device.wrap_mmap_page_aligned(mmap, seg.file_offset, seg.byte_len)?;
                    blocks.push(buf);
                }
                Ok(Self::UmaRing {
                    blocks,
                    residency_set: None,
                    mode,
                })
            }
            LayerMode::Strict2Slot => {
                let max_block_bytes = segments
                    .iter()
                    .map(|s| s.byte_len)
                    .max()
                    .unwrap_or(256 * 1024 * 1024);
                let slot0 = device.alloc_shared(max_block_bytes)?;
                let slot1 = device.alloc_shared(max_block_bytes)?;
                let residency_set = device.try_new_residency_set(4);
                if let Some(ref rs) = residency_set {
                    rs.add_buffer(shared_gpu_buf);
                    rs.add_buffer(&slot0);
                    rs.add_buffer(&slot1);
                    rs.commit();
                    rs.request_residency();
                    queue.attach_residency_set(rs);
                }
                let mut ring = Self::Strict2Slot {
                    slots: [slot0, slot1],
                    slot_loaded_block: [None, None],
                    residency_set,
                    mmap: Arc::clone(mmap),
                    segments: segments.to_vec(),
                };
                ring.stage_slot(0, 0);
                Ok(ring)
            }
        }
    }

    #[inline]
    pub fn mode(&self) -> LayerMode {
        match self {
            Self::UmaRing { mode, .. } => *mode,
            Self::Strict2Slot { .. } => LayerMode::Strict2Slot,
        }
    }

    #[inline]
    pub fn uma_buffer(&self, block_idx: usize) -> &MetalBuffer {
        match self {
            Self::UmaRing { blocks, .. } => &blocks[block_idx],
            Self::Strict2Slot { slots, .. } => &slots[block_idx & 1],
        }
    }

    pub fn stage_slot(&mut self, slot_idx: usize, block_idx: usize) {
        if let Self::Strict2Slot {
            slots,
            slot_loaded_block,
            residency_set: _,
            mmap,
            segments,
        } = self
        {
            if slot_loaded_block[slot_idx] == Some(block_idx) {
                return;
            }
            let seg = &segments[block_idx];
            let src = &mmap[seg.file_offset..seg.file_offset + seg.byte_len];
            slots[slot_idx].as_mut_bytes()[..seg.byte_len].copy_from_slice(src);
            slot_loaded_block[slot_idx] = Some(block_idx);
        }
    }

    pub fn slot_buffer(&self, slot_idx: usize) -> &MetalBuffer {
        match self {
            Self::Strict2Slot { slots, .. } => &slots[slot_idx],
            Self::UmaRing { blocks, .. } => &blocks[slot_idx],
        }
    }
}

#[inline]
pub fn madvise_range(mmap: &Mmap, offset: usize, len: usize, advice: i32) {
    unsafe {
        let _ = libc::posix_madvise(
            mmap.as_ptr().add(offset) as *mut libc::c_void,
            len,
            advice,
        );
    }
}
