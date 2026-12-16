// the threaded build, on nightly Rust, waits and wakes threads with WebAssembly atomics
#![cfg_attr(target_feature = "atomics", feature(stdarch_wasm_atomic_wait))]
mod data;
mod math;
mod particle;
mod replay;
mod runtime;
mod timing;
mod touch;
mod vm;

pub use particle::ParticleDraw;
pub use replay::ReplaySource;
pub use runtime::{Audio, Draw, Frame, Metadata, Particle, Runtime};
pub use touch::{TouchDraw, TouchSettings};

pub(crate) fn report_progress(value: f64) {
    #[cfg(all(target_family = "wasm", target_os = "unknown"))]
    {
        #[link(wasm_import_module = "env")]
        unsafe extern "C" {
            safe fn progress(value: f32);
        }
        progress(value.clamp(0.0, 1.0) as f32);
    }
    #[cfg(not(all(target_family = "wasm", target_os = "unknown")))]
    let _ = value;
}

#[cfg(all(target_family = "wasm", target_os = "unknown"))]
mod web {
    use super::{ReplaySource, Runtime, data};
    use serde::Serialize;
    use std::{
        cell::RefCell,
        io::{Cursor, Read},
        slice,
    };

    thread_local! {
        static RUNTIME: RefCell<Option<Runtime>> = const { RefCell::new(None) };
        static OUTPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
    }

    fn bytes(ptr: *const u8, len: usize) -> &'static [u8] {
        if len == 0 {
            &[]
        } else {
            unsafe { slice::from_raw_parts(ptr, len) }
        }
    }

    fn output(result: data::Result<Vec<u8>>) -> i32 {
        let (value, status) = match result {
            Ok(value) => (value, 1),
            Err(error) => (error.into_bytes(), 0),
        };
        OUTPUT.set(value);
        status
    }

    fn json<T: Serialize>(value: T) -> data::Result<Vec<u8>> {
        serde_json::to_vec(&value).map_err(|e| e.to_string())
    }

    fn runtime<T>(f: impl FnOnce(&mut Runtime) -> data::Result<T>) -> data::Result<T> {
        RUNTIME.with_borrow_mut(|runtime| f(runtime.as_mut().ok_or("No Watch session loaded")?))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn alloc(len: usize) -> *mut u8 {
        Box::into_raw(vec![0_u8; len].into_boxed_slice()).cast()
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
        unsafe { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len))) };
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn result_ptr() -> *const u8 {
        OUTPUT.with_borrow(|value| value.as_ptr())
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn result_len() -> usize {
        OUTPUT.with_borrow(Vec::len)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn load(
        wp: *const u8,
        wn: usize,
        lp: *const u8,
        ln: usize,
        cp: *const u8,
        cn: usize,
        rp: *const u8,
        rn: usize,
        op: *const u8,
        on: usize,
        pp: *const u8,
        pn: usize,
    ) -> i32 {
        // the previous chart goes first, so two never take memory at once
        RUNTIME.set(None);
        install(
            Runtime::new(
                bytes(wp, wn),
                bytes(lp, ln),
                bytes(cp, cn),
                bytes(rp, rn),
                bytes(op, on),
            ),
            bytes(pp, pn),
        )
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn load_replay(
        wp: *const u8,
        wn: usize,
        lp: *const u8,
        ln: usize,
        cp: *const u8,
        cn: usize,
        rp: *const u8,
        rn: usize,
        op: *const u8,
        on: usize,
        pp: *const u8,
        pn: usize,
        dp: *const u8,
        dn: usize,
        fp: *const u8,
        fl: usize,
        np: *const u8,
        nl: usize,
    ) -> i32 {
        RUNTIME.set(None);
        let runtime = (|| {
            let name = if nl == 0 {
                None
            } else {
                Some(std::str::from_utf8(bytes(np, nl)).map_err(|e| e.to_string())?)
            };
            Runtime::open(
                bytes(wp, wn),
                bytes(lp, ln),
                bytes(cp, cn),
                bytes(rp, rn),
                bytes(op, on),
                Some(ReplaySource {
                    data: bytes(dp, dn),
                    configuration: bytes(fp, fl),
                    name,
                }),
            )
        })();
        install(runtime, bytes(pp, pn))
    }

    fn install(runtime: data::Result<Runtime>, particles: &[u8]) -> i32 {
        output(runtime.and_then(|mut r| {
            r.load_particles(particles)?;
            let metadata = json(r.metadata())?;
            RUNTIME.set(Some(r));
            Ok(metadata)
        }))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn set_options(ptr: *const u8, len: usize) -> i32 {
        output(runtime(|r| {
            r.set_options(data::json(bytes(ptr, len), 1024 * 1024)?)?;
            json(r.metadata())
        }))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn set_touches(ptr: *const u8, len: usize) -> i32 {
        output(runtime(|r| {
            json(r.set_touches(data::json(bytes(ptr, len), 64 * 1024)?))
        }))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn frame(time: f32, seek: i32) -> i32 {
        output(runtime(|r| json(r.frame(time, seek != 0)?)))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn frame_binary(time: f32, seek: i32) -> i32 {
        let mut out = OUTPUT.take();
        let result = runtime(|r| {
            r.frame(time, seek != 0)?.encode(&mut out);
            Ok(())
        });
        match result {
            Ok(()) => {
                OUTPUT.set(out);
                1
            }
            Err(error) => output(Err(error)),
        }
    }

    /// Runs parallel updates on `count` threads that share this runtime's memory, its own included.
    #[unsafe(no_mangle)]
    pub extern "C" fn set_threads(count: u32) -> i32 {
        output(runtime(|r| r.set_threads(count).map(|()| Vec::new())))
    }

    /// On a thread the page started on the runtime's memory: runs parallel updates for as long as it lives.
    #[cfg(target_arch = "wasm32")]
    #[unsafe(no_mangle)]
    pub extern "C" fn thread_run() {
        crate::runtime::thread_run();
    }

    /// Has this runtime run share `index` of `count` of the parallel updates, or all of them with a count of 1.
    #[unsafe(no_mangle)]
    pub extern "C" fn set_parallel(index: u32, count: u32) -> i32 {
        output(runtime(|r| {
            r.set_parallel(index, count).map(|()| Vec::new())
        }))
    }

    /// Works out a frame with this runtime's share of the parallel updates, returning what the share did.
    #[unsafe(no_mangle)]
    pub extern "C" fn frame_share(time: f32, seek: i32) -> i32 {
        output(runtime(|r| r.frame_share(time, seek != 0)))
    }

    /// Takes in the other shares of the frame `frame_share` started. With `finish`, returns the frame as
    /// `frame_binary` does; otherwise nothing.
    #[unsafe(no_mangle)]
    pub extern "C" fn merge_shares(finish: i32, ptr: *const u8, len: usize) -> i32 {
        let mut out = OUTPUT.take();
        out.clear();
        let result = runtime(|r| {
            if let Some(frame) = r.merge_shares(bytes(ptr, len), finish != 0)? {
                frame.encode(&mut out);
            }
            Ok(())
        });
        match result {
            Ok(()) => {
                OUTPUT.set(out);
                1
            }
            Err(error) => output(Err(error)),
        }
    }

    /// The engine's callbacks compiled to WebAssembly, for the page to instantiate, or nothing to do.
    #[cfg(target_arch = "wasm32")]
    #[unsafe(no_mangle)]
    pub extern "C" fn jit_module() -> i32 {
        output(runtime(|r| Ok(r.jit_module())))
    }

    /// The compiled callbacks are in the function table from `base` on.
    #[cfg(target_arch = "wasm32")]
    #[unsafe(no_mangle)]
    pub extern "C" fn jit_attach(base: u32) -> i32 {
        output(runtime(|r| {
            r.jit_attach(base);
            Ok(Vec::new())
        }))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn set_aspect(aspect: f32) -> i32 {
        output(runtime(|r| {
            r.set_aspect(aspect)?;
            json(r.metadata())
        }))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn decode_json(ptr: *const u8, len: usize) -> i32 {
        output(data::unpack(bytes(ptr, len), 32 * 1024 * 1024))
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn zip_file(
        ptr: *const u8,
        len: usize,
        name: *const u8,
        name_len: usize,
    ) -> i32 {
        output((|| {
            const MAX_CLIP: u64 = 32 * 1024 * 1024;
            let name = std::str::from_utf8(bytes(name, name_len)).map_err(|e| e.to_string())?;
            let mut zip =
                zip::ZipArchive::new(Cursor::new(bytes(ptr, len))).map_err(|e| e.to_string())?;
            let entry = zip.by_name(name).map_err(|e| format!("{name}: {e}"))?;
            if entry.size() > MAX_CLIP {
                return Err("Effect clip exceeds its decoded size limit".into());
            }
            let mut clip = Vec::new();
            entry
                .take(MAX_CLIP + 1)
                .read_to_end(&mut clip)
                .map_err(|e| e.to_string())?;
            if clip.len() as u64 > MAX_CLIP {
                return Err("Effect clip exceeds its decoded size limit".into());
            }
            Ok(clip)
        })())
    }
}
