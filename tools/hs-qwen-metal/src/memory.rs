//! Pure Rust macOS `proc_pid_rusage(RUSAGE_INFO_V4)` memory profiler:
//! Reports kernel-tracked `ri_phys_footprint`, `ri_lifetime_max_phys_footprint`,
//! `ri_resident_size`, and Metal GPU `[MTLDevice currentAllocatedSize]`.

use anyhow::{Result, bail};
use serde::Serialize;

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct MemorySnapshot {
    pub phys_footprint_bytes: u64,
    pub peak_phys_footprint_bytes: u64,
    pub resident_bytes: u64,
    pub metal_allocated_bytes: u64,
}

#[allow(dead_code)]
impl MemorySnapshot {
    pub fn footprint_mib(&self) -> f64 {
        self.phys_footprint_bytes as f64 / (1024.0 * 1024.0)
    }

    pub fn peak_footprint_mib(&self) -> f64 {
        self.peak_phys_footprint_bytes as f64 / (1024.0 * 1024.0)
    }

    pub fn rss_mib(&self) -> f64 {
        self.resident_bytes as f64 / (1024.0 * 1024.0)
    }

    pub fn metal_mib(&self) -> f64 {
        self.metal_allocated_bytes as f64 / (1024.0 * 1024.0)
    }
}

pub fn query_memory(metal_allocated_bytes: usize) -> Result<MemorySnapshot> {
    unsafe {
        let mut info: libc::rusage_info_v4 = std::mem::zeroed();
        let rc = libc::proc_pid_rusage(
            libc::getpid(),
            libc::RUSAGE_INFO_V4,
            (&mut info as *mut libc::rusage_info_v4).cast::<libc::rusage_info_t>(),
        );
        if rc != 0 {
            bail!("proc_pid_rusage(RUSAGE_INFO_V4) failed with rc={rc}");
        }
        Ok(MemorySnapshot {
            phys_footprint_bytes: info.ri_phys_footprint,
            peak_phys_footprint_bytes: info.ri_lifetime_max_phys_footprint,
            resident_bytes: info.ri_resident_size,
            metal_allocated_bytes: metal_allocated_bytes as u64,
        })
    }
}
