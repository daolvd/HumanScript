//! Pure Rust Apple Metal 4.0 / 3.1 compute wrapper via `objc2`.
//! Zero C/C++ shims, zero Python/MLX runtime dependencies.

#![allow(dead_code)]

use anyhow::{Context, Result, bail, ensure};
use memmap2::{Mmap, MmapMut};
use objc2::{
    Encode, Encoding, class, msg_send,
    rc::Retained,
    runtime::{AnyClass, AnyObject, Sel},
    sel,
};
use std::{
    ffi::{CStr, CString, c_char, c_void},
    marker::PhantomData,
    ptr, slice,
    sync::Arc,
};

pub const MTL_RESOURCE_STORAGE_MODE_SHARED: usize = 0 << 4;
pub const MTL_RESOURCE_STORAGE_MODE_PRIVATE: usize = 2 << 4;
pub const MTL_BARRIER_SCOPE_BUFFERS: usize = 1 << 0;

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct MtlSize {
    pub width: usize,
    pub height: usize,
    pub depth: usize,
}

impl MtlSize {
    #[inline]
    pub const fn new(width: usize, height: usize, depth: usize) -> Self {
        Self {
            width,
            height,
            depth,
        }
    }

    #[inline]
    pub const fn d1(width: usize) -> Self {
        Self::new(width, 1, 1)
    }

    #[inline]
    pub const fn d2(width: usize, height: usize) -> Self {
        Self::new(width, height, 1)
    }

    #[inline]
    pub const fn d3(width: usize, height: usize, depth: usize) -> Self {
        Self::new(width, height, depth)
    }
}

unsafe impl Encode for MtlSize {
    const ENCODING: Encoding = Encoding::Struct(
        "?",
        &[usize::ENCODING, usize::ENCODING, usize::ENCODING],
    );
}

unsafe extern "C" {
    fn MTLCreateSystemDefaultDevice() -> *mut AnyObject;
    fn dispatch_data_create(
        buffer: *const c_void,
        size: usize,
        queue: *mut c_void,
        destructor: *const c_void,
    ) -> *mut AnyObject;
    fn dispatch_release(object: *mut AnyObject);
}

fn ns_string(s: &str) -> Result<Retained<AnyObject>> {
    let c = CString::new(s)?;
    let obj: Option<Retained<AnyObject>> =
        unsafe { msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()] };
    obj.context("failed to create NSString")
}

fn ns_error_string(err: *mut AnyObject) -> String {
    if err.is_null() {
        return "unknown Metal error".to_string();
    }
    unsafe {
        let desc: *mut AnyObject = msg_send![err, localizedDescription];
        if desc.is_null() {
            return "unknown Metal error".to_string();
        }
        let cstr: *const c_char = msg_send![desc, UTF8String];
        if cstr.is_null() {
            return "unknown Metal error".to_string();
        }
        CStr::from_ptr(cstr).to_string_lossy().into_owned()
    }
}

pub struct MetalDevice {
    raw: Retained<AnyObject>,
}

impl MetalDevice {
    pub fn system_default() -> Result<Self> {
        let ptr = unsafe { MTLCreateSystemDefaultDevice() };
        let raw = unsafe { Retained::from_raw(ptr) }.context("no Metal GPU device available")?;
        Ok(Self { raw })
    }

    pub fn name(&self) -> String {
        unsafe {
            let s: *mut AnyObject = msg_send![&*self.raw, name];
            if s.is_null() {
                return "Apple GPU".to_string();
            }
            let cstr: *const c_char = msg_send![s, UTF8String];
            if cstr.is_null() {
                "Apple GPU".to_string()
            } else {
                CStr::from_ptr(cstr).to_string_lossy().into_owned()
            }
        }
    }

    pub fn current_allocated_size(&self) -> usize {
        unsafe { msg_send![&*self.raw, currentAllocatedSize] }
    }

    pub fn recommended_max_working_set_size(&self) -> u64 {
        unsafe { msg_send![&*self.raw, recommendedMaxWorkingSetSize] }
    }

    pub fn max_buffer_length(&self) -> usize {
        unsafe { msg_send![&*self.raw, maxBufferLength] }
    }

    pub fn new_command_queue(&self) -> Result<CommandQueue> {
        let raw: Option<Retained<AnyObject>> = unsafe { msg_send![&*self.raw, newCommandQueue] };
        Ok(CommandQueue {
            raw: raw.context("failed to create MTLCommandQueue")?,
        })
    }

    pub fn new_library_from_bytes(&self, metallib: &[u8]) -> Result<MetalLibrary> {
        let dispatch_data = unsafe {
            dispatch_data_create(
                metallib.as_ptr().cast(),
                metallib.len(),
                ptr::null_mut(),
                ptr::null(),
            )
        };
        ensure!(!dispatch_data.is_null(), "dispatch_data_create failed");
        let mut err: *mut AnyObject = ptr::null_mut();
        let lib: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                &*self.raw,
                newLibraryWithData: dispatch_data,
                error: &mut err
            ]
        };
        unsafe { dispatch_release(dispatch_data) };
        match lib {
            Some(raw) => Ok(MetalLibrary {
                device: self.raw.clone(),
                raw,
            }),
            None => bail!("newLibraryWithData failed: {}", ns_error_string(err)),
        }
    }

    pub fn alloc_shared(&self, len: usize) -> Result<MetalBuffer> {
        self.alloc(len, MTL_RESOURCE_STORAGE_MODE_SHARED)
    }

    pub fn alloc_private(&self, len: usize) -> Result<MetalBuffer> {
        self.alloc(len, MTL_RESOURCE_STORAGE_MODE_PRIVATE)
    }

    fn alloc(&self, len: usize, options: usize) -> Result<MetalBuffer> {
        let actual_len = len.max(256);
        let raw: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                &*self.raw,
                newBufferWithLength: actual_len,
                options: options
            ]
        };
        let raw = raw.with_context(|| format!("MTLBuffer allocation failed ({actual_len} B)"))?;
        Ok(MetalBuffer {
            raw,
            len: actual_len,
            _backing: None,
        })
    }

    pub fn buffer_with_slice<T: Copy>(&self, data: &[T]) -> Result<MetalBuffer> {
        let byte_len = std::mem::size_of_val(data);
        let buf = self.alloc_shared(byte_len.max(256))?;
        if byte_len > 0 {
            let src = unsafe { slice::from_raw_parts(data.as_ptr().cast::<u8>(), byte_len) };
            buf.as_mut_bytes()[..byte_len].copy_from_slice(src);
        }
        Ok(buf)
    }

    /// Wraps an already 16KB-page-aligned `[offset .. offset + len)` slice of `mmap`
    /// via `newBufferWithBytesNoCopy` (0 bytes heap copy!).
    pub fn wrap_mmap_page_aligned(
        &self,
        mmap: &Arc<Mmap>,
        offset: usize,
        len: usize,
    ) -> Result<MetalBuffer> {
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
        ensure!(
            offset % page == 0 && len % page == 0 && len > 0,
            "wrap_mmap_page_aligned requires page-aligned offset ({offset}) and len ({len}), page={page}"
        );
        ensure!(
            offset + len <= mmap.len(),
            "mmap slice [{}..{}) exceeds file len {}",
            offset,
            offset + len,
            mmap.len()
        );
        let ptr = unsafe { mmap.as_ptr().add(offset) } as *mut c_void;
        let raw: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                &*self.raw,
                newBufferWithBytesNoCopy: ptr,
                length: len,
                options: MTL_RESOURCE_STORAGE_MODE_SHARED,
                deallocator: ptr::null::<c_void>()
            ]
        };
        let raw = raw.with_context(|| format!("newBufferWithBytesNoCopy failed ({len} B)"))?;
        Ok(MetalBuffer {
            raw,
            len,
            _backing: Some(Arc::clone(mmap) as Arc<dyn Send + Sync>),
        })
    }

    /// Wraps a 16KB-page-aligned `[offset .. offset + len)` slice of a mutable sparse-file `MmapMut`
    /// via `newBufferWithBytesNoCopy` so Metal kernels read/write directly to file-backed VM pages.
    pub fn wrap_mmap_mut_page_aligned(
        &self,
        mmap: &Arc<MmapMut>,
        offset: usize,
        len: usize,
    ) -> Result<MetalBuffer> {
        let page = unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as usize;
        ensure!(
            offset % page == 0 && len % page == 0 && len > 0,
            "wrap_mmap_mut_page_aligned requires page-aligned offset ({offset}) and len ({len}), page={page}"
        );
        ensure!(
            offset + len <= mmap.len(),
            "mmap_mut slice [{}..{}) exceeds file len {}",
            offset,
            offset + len,
            mmap.len()
        );
        let ptr = unsafe { mmap.as_ptr().add(offset) } as *mut c_void;
        let raw: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                &*self.raw,
                newBufferWithBytesNoCopy: ptr,
                length: len,
                options: MTL_RESOURCE_STORAGE_MODE_SHARED,
                deallocator: ptr::null::<c_void>()
            ]
        };
        let raw = raw.with_context(|| format!("newBufferWithBytesNoCopy(mut) failed ({len} B)"))?;
        Ok(MetalBuffer {
            raw,
            len,
            _backing: Some(Arc::clone(mmap) as Arc<dyn Send + Sync>),
        })
    }

    /// Creates a Metal 3.2 / 4.0 `MTLResidencySet` if supported by the current macOS kernel/driver.
    pub fn try_new_residency_set(&self, initial_capacity: usize) -> Option<ResidencySet> {
        let cls = AnyClass::get(c"MTLResidencySetDescriptor")?;
        let new_sel: Sel = sel!(newResidencySetWithDescriptor:error:);
        let responds: bool = unsafe { msg_send![&*self.raw, respondsToSelector: new_sel] };
        if !responds {
            return None;
        }
        unsafe {
            let desc: Option<Retained<AnyObject>> = msg_send![cls, new];
            let desc = desc?;
            let _: () = msg_send![&*desc, setInitialCapacity: initial_capacity];
            let mut err: *mut AnyObject = ptr::null_mut();
            let set: Option<Retained<AnyObject>> = msg_send![
                &*self.raw,
                newResidencySetWithDescriptor: &*desc,
                error: &mut err
            ];
            set.map(|raw| ResidencySet { raw })
        }
    }
}

pub struct ResidencySet {
    raw: Retained<AnyObject>,
}

impl ResidencySet {
    pub fn add_buffer(&self, buf: &MetalBuffer) {
        unsafe {
            let _: () = msg_send![&*self.raw, addAllocation: &*buf.raw];
        }
    }

    pub fn remove_buffer(&self, buf: &MetalBuffer) {
        unsafe {
            let _: () = msg_send![&*self.raw, removeAllocation: &*buf.raw];
        }
    }

    pub fn commit(&self) {
        unsafe {
            let _: () = msg_send![&*self.raw, commit];
        }
    }

    pub fn request_residency(&self) {
        unsafe {
            let _: () = msg_send![&*self.raw, requestResidency];
        }
    }

    pub fn end_residency(&self) {
        unsafe {
            let _: () = msg_send![&*self.raw, endResidency];
        }
    }
}

pub struct MetalLibrary {
    device: Retained<AnyObject>,
    raw: Retained<AnyObject>,
}

impl MetalLibrary {
    pub fn pipeline(&self, name: &str) -> Result<ComputePipeline> {
        let ns_name = ns_string(name)?;
        let func: Option<Retained<AnyObject>> =
            unsafe { msg_send![&*self.raw, newFunctionWithName: &*ns_name] };
        let func = func.with_context(|| format!("Metal kernel '{name}' not found in metallib"))?;
        let mut err: *mut AnyObject = ptr::null_mut();
        let pso: Option<Retained<AnyObject>> = unsafe {
            msg_send![
                &*self.device,
                newComputePipelineStateWithFunction: &*func,
                error: &mut err
            ]
        };
        match pso {
            Some(raw) => {
                let max_threads_per_tg: usize =
                    unsafe { msg_send![&*raw, maxTotalThreadsPerThreadgroup] };
                Ok(ComputePipeline {
                    raw,
                    name: name.to_string(),
                    max_threads_per_tg,
                })
            }
            None => bail!(
                "newComputePipelineStateWithFunction({name}) failed: {}",
                ns_error_string(err)
            ),
        }
    }
}

pub struct ComputePipeline {
    raw: Retained<AnyObject>,
    name: String,
    max_threads_per_tg: usize,
}

impl ComputePipeline {
    #[inline]
    pub fn name(&self) -> &str {
        &self.name
    }

    #[inline]
    pub fn max_total_threads_per_threadgroup(&self) -> usize {
        self.max_threads_per_tg
    }

    pub fn thread_execution_width(&self) -> usize {
        unsafe { msg_send![&*self.raw, threadExecutionWidth] }
    }
}

/// Drop order ensures `raw` (`MTLBuffer`) is released BEFORE `_backing` (`Arc<Mmap>` / `Arc<MmapMut>`).
pub struct MetalBuffer {
    pub(crate) raw: Retained<AnyObject>,
    len: usize,
    _backing: Option<Arc<dyn Send + Sync>>,
}

impl MetalBuffer {
    #[inline]
    pub fn len(&self) -> usize {
        self.len
    }

    pub fn contents_ptr(&self) -> *mut c_void {
        unsafe { msg_send![&*self.raw, contents] }
    }

    pub fn as_bytes(&self) -> &[u8] {
        let ptr = self.contents_ptr();
        assert!(!ptr.is_null(), "Private MTLBuffer has no CPU contents");
        unsafe { slice::from_raw_parts(ptr.cast::<u8>(), self.len) }
    }

    pub fn as_mut_bytes(&self) -> &mut [u8] {
        let ptr = self.contents_ptr();
        assert!(!ptr.is_null(), "Private MTLBuffer has no CPU contents");
        unsafe { slice::from_raw_parts_mut(ptr.cast::<u8>(), self.len) }
    }

    pub fn as_slice<T: Copy>(&self) -> &[T] {
        let bytes = self.as_bytes();
        let n = bytes.len() / std::mem::size_of::<T>();
        unsafe { slice::from_raw_parts(bytes.as_ptr().cast::<T>(), n) }
    }

    pub fn as_mut_slice<T: Copy>(&self) -> &mut [T] {
        let bytes = self.as_mut_bytes();
        let n = bytes.len() / std::mem::size_of::<T>();
        unsafe { slice::from_raw_parts_mut(bytes.as_mut_ptr().cast::<T>(), n) }
    }
}

pub struct CommandQueue {
    raw: Retained<AnyObject>,
}

impl CommandQueue {
    pub fn command_buffer(&self) -> Result<CommandBuffer> {
        let raw: Option<Retained<AnyObject>> = unsafe { msg_send![&*self.raw, commandBuffer] };
        Ok(CommandBuffer {
            raw: raw.context("failed to create MTLCommandBuffer")?,
        })
    }

    pub fn attach_residency_set(&self, set: &ResidencySet) {
        let sel_add: Sel = sel!(addResidencySet:);
        unsafe {
            let responds: bool = msg_send![&*self.raw, respondsToSelector: sel_add];
            if responds {
                let _: () = msg_send![&*self.raw, addResidencySet: &*set.raw];
            }
        }
    }
}

pub struct CommandBuffer {
    raw: Retained<AnyObject>,
}

impl CommandBuffer {
    pub fn compute_encoder(&self) -> Result<ComputeEncoder<'static>> {
        let raw: Option<Retained<AnyObject>> =
            unsafe { msg_send![&*self.raw, computeCommandEncoder] };
        Ok(ComputeEncoder {
            raw: raw.context("failed to create MTLComputeCommandEncoder")?,
            ended: false,
            cur_max_tg: std::cell::Cell::new(usize::MAX),
            _marker: PhantomData,
        })
    }

    pub fn blit_copy(&self, src: &MetalBuffer, src_off: usize, dst: &MetalBuffer, dst_off: usize, size: usize) -> Result<()> {
        let enc: Option<Retained<AnyObject>> = unsafe { msg_send![&*self.raw, blitCommandEncoder] };
        let enc = enc.context("failed to create MTLBlitCommandEncoder")?;
        unsafe {
            let _: () = msg_send![
                &*enc,
                copyFromBuffer: &*src.raw,
                sourceOffset: src_off,
                toBuffer: &*dst.raw,
                destinationOffset: dst_off,
                size: size
            ];
            let _: () = msg_send![&*enc, endEncoding];
        }
        Ok(())
    }

    pub fn blit_fill(&self, dst: &MetalBuffer, value: u8) -> Result<()> {
        #[repr(C)]
        #[derive(Clone, Copy)]
        struct NsRange {
            location: usize,
            length: usize,
        }
        unsafe impl Encode for NsRange {
            const ENCODING: Encoding =
                Encoding::Struct("_NSRange", &[usize::ENCODING, usize::ENCODING]);
        }
        let enc: Option<Retained<AnyObject>> = unsafe { msg_send![&*self.raw, blitCommandEncoder] };
        let enc = enc.context("failed to create MTLBlitCommandEncoder")?;
        let range = NsRange {
            location: 0,
            length: dst.len,
        };
        unsafe {
            let _: () = msg_send![
                &*enc,
                fillBuffer: &*dst.raw,
                range: range,
                value: value
            ];
            let _: () = msg_send![&*enc, endEncoding];
        }
        Ok(())
    }

    pub fn use_residency_set(&self, set: &ResidencySet) {
        let sel_use: Sel = sel!(useResidencySet:);
        unsafe {
            let responds: bool = msg_send![&*self.raw, respondsToSelector: sel_use];
            if responds {
                let _: () = msg_send![&*self.raw, useResidencySet: &*set.raw];
            }
        }
    }

    pub fn commit(&self) {
        unsafe {
            let _: () = msg_send![&*self.raw, commit];
        }
    }

    pub fn wait_until_completed(&self) -> Result<()> {
        unsafe {
            let _: () = msg_send![&*self.raw, waitUntilCompleted];
            let err: *mut AnyObject = msg_send![&*self.raw, error];
            if !err.is_null() {
                bail!("Metal command buffer failed: {}", ns_error_string(err));
            }
        }
        Ok(())
    }

    pub fn commit_and_wait(&self) -> Result<()> {
        self.commit();
        self.wait_until_completed()
    }

    pub fn gpu_duration_ms(&self) -> f64 {
        unsafe {
            let start: f64 = msg_send![&*self.raw, GPUStartTime];
            let end: f64 = msg_send![&*self.raw, GPUEndTime];
            (end - start) * 1000.0
        }
    }
}

pub struct ComputeEncoder<'a> {
    raw: Retained<AnyObject>,
    ended: bool,
    cur_max_tg: std::cell::Cell<usize>,
    _marker: PhantomData<&'a ()>,
}

impl ComputeEncoder<'_> {
    #[inline]
    pub fn set_pipeline(&self, pipeline: &ComputePipeline) {
        self.cur_max_tg.set(pipeline.max_threads_per_tg);
        unsafe {
            let _: () = msg_send![&*self.raw, setComputePipelineState: &*pipeline.raw];
        }
    }

    #[inline]
    pub fn set_buffer(&self, index: usize, buffer: &MetalBuffer, offset: usize) {
        unsafe {
            let _: () = msg_send![
                &*self.raw,
                setBuffer: &*buffer.raw,
                offset: offset,
                atIndex: index
            ];
        }
    }

    #[inline]
    pub fn set_bytes<T: Copy>(&self, index: usize, value: &T) {
        unsafe {
            let _: () = msg_send![
                &*self.raw,
                setBytes: (value as *const T).cast::<c_void>(),
                length: std::mem::size_of::<T>(),
                atIndex: index
            ];
        }
    }

    #[inline]
    pub fn set_threadgroup_memory(&self, index: usize, length: usize) {
        unsafe {
            let _: () = msg_send![
                &*self.raw,
                setThreadgroupMemoryLength: length,
                atIndex: index
            ];
        }
    }

    #[inline]
    pub fn dispatch_threadgroups(&self, grid: MtlSize, threads_per_tg: MtlSize) {
        let total_tg_threads = threads_per_tg
            .width
            .saturating_mul(threads_per_tg.height)
            .saturating_mul(threads_per_tg.depth);
        let max_tg = self.cur_max_tg.get();
        assert!(
            total_tg_threads <= max_tg,
            "Metal dispatch threadsPerThreadgroup ({}x{}x{} = {}) exceeds PSO maxTotalThreadsPerThreadgroup ({})!",
            threads_per_tg.width,
            threads_per_tg.height,
            threads_per_tg.depth,
            total_tg_threads,
            max_tg
        );
        unsafe {
            let _: () = msg_send![
                &*self.raw,
                dispatchThreadgroups: grid,
                threadsPerThreadgroup: threads_per_tg
            ];
        }
    }

    #[inline]
    pub fn memory_barrier_buffers(&self) {
        unsafe {
            let _: () = msg_send![
                &*self.raw,
                memoryBarrierWithScope: MTL_BARRIER_SCOPE_BUFFERS
            ];
        }
    }

    #[inline]
    pub fn end(mut self) {
        if !self.ended {
            unsafe {
                let _: () = msg_send![&*self.raw, endEncoding];
            }
            self.ended = true;
        }
    }
}

impl Drop for ComputeEncoder<'_> {
    fn drop(&mut self) {
        if !self.ended {
            unsafe {
                let _: () = msg_send![&*self.raw, endEncoding];
            }
            self.ended = true;
        }
    }
}

pub static HS_QWEN35_METALLIB: &[u8] =
    include_bytes!(concat!(env!("OUT_DIR"), "/hs_qwen35.metallib"));
