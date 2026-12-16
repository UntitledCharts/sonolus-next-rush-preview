//! Parallel updates run by threads that share the runtime's memory, where the page is cross-origin isolated.
//!
//! The runtime's own thread and the threads the page started take chunks of the active entities' parallel
//! updates from a shared counter until none are left, so the runtime's thread finishes any chunks no other
//! thread got to. Each thread runs its chunks on a copy of the runtime's state that shares the entities and
//! every block with it but keeps its own temporary memory and its own lists of draws, sounds, particles and
//! spawned entities. A parallel update writes only its own entity's memory, which no other thread touches.
//! The chunks' lists then go back together in chunk order, which is the order a single thread runs the
//! entities in.
//!
//! Only handles and random numbers come out unlike a single thread's: threads take handles from shared
//! counters as they go, and each chunk draws random numbers from a stream of its own.

use super::{
    Archetype, Audio, Draw, PARTICLE_HANDLES, Particle, Phase, Result, Runtime, State,
    parallel::random_stream,
};
use crate::vm::Program;
use std::mem::ManuallyDrop;
use std::sync::atomic::{AtomicI32, AtomicPtr, AtomicU32, AtomicUsize, Ordering::SeqCst};

/// The draw and particle limits of a frame, as one thread keeps them.
const MAX_DRAWS: usize = 65_536;
const MAX_PARTICLES: usize = 8192;
// a thread waits this long at most for the others to finish a frame's chunks, then gives up on them
const WAIT_NS: i64 = 100_000_000;
const MAX_WAITS: u32 = 100;

/// A frame's parallel updates, as every thread reads them.
struct Job {
    program: *const Program,
    archetypes: *const Archetype,
    // the state the threads' copies are made from, with lists of its own that start empty
    template: *const State,
    // the entities with a parallel update and the node of each one's callback
    entries: *const (usize, usize),
    len: usize,
    chunk: usize,
    chunks: usize,
    random: u32,
    next: AtomicUsize,
    done: AtomicI32,
    outputs: *mut Chunk,
}

/// What a chunk of parallel updates did.
#[derive(Default)]
struct Chunk {
    draws: Vec<Draw>,
    audio: Vec<Audio>,
    particles: Vec<Particle>,
    pending: Vec<(usize, Vec<f32>)>,
    random: u32,
    error: Option<String>,
}

static JOB: AtomicPtr<Job> = AtomicPtr::new(std::ptr::null_mut());
// counts up for each frame's job, which the waiting threads wait on
static EPOCH: AtomicI32 = AtomicI32::new(0);
// how many threads have a job in hand
static INSIDE: AtomicI32 = AtomicI32::new(0);
// whether a thread stopped in the middle of a job, after which the runtime's thread runs every update alone
static BROKEN: AtomicI32 = AtomicI32::new(0);
// the handles taken so far, across threads
pub(super) static AUDIO_HANDLE: AtomicU32 = AtomicU32::new(0);
pub(super) static PARTICLE_HANDLE: AtomicU32 = AtomicU32::new(0);

#[cfg(target_feature = "atomics")]
fn wait(at: &AtomicI32, expected: i32, timeout_ns: i64) -> bool {
    // SAFETY: the address is an aligned i32 in the shared memory
    unsafe { core::arch::wasm32::memory_atomic_wait32(at.as_ptr(), expected, timeout_ns) != 2 }
}

#[cfg(target_feature = "atomics")]
fn notify(at: &AtomicI32) {
    // SAFETY: as for `wait`
    unsafe { core::arch::wasm32::memory_atomic_notify(at.as_ptr(), u32::MAX) };
}

// without threads, nothing waits
#[cfg(not(target_feature = "atomics"))]
fn wait(_: &AtomicI32, _: i32, _: i64) -> bool {
    false
}

#[cfg(not(target_feature = "atomics"))]
fn notify(_: &AtomicI32) {}

/// Whether this build can run parallel updates on threads.
pub const SUPPORTED: bool = cfg!(target_feature = "atomics");

/// Runs on a thread the page started for parallel updates: waits for each frame's job and takes chunks of
/// it, for as long as the page keeps the thread's worker.
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
pub fn thread_run() {
    let mut seen = EPOCH.load(SeqCst);
    loop {
        wait(&EPOCH, seen, -1);
        let epoch = EPOCH.load(SeqCst);
        if epoch == seen {
            continue;
        }
        seen = epoch;
        INSIDE.fetch_add(1, SeqCst);
        let job = JOB.load(SeqCst);
        if !job.is_null() {
            // SAFETY: the runtime's thread keeps the job until no thread is inside it
            work(unsafe { &*job });
        }
        INSIDE.fetch_sub(1, SeqCst);
    }
}

fn work(job: &Job) {
    loop {
        let chunk = job.next.fetch_add(1, SeqCst);
        if chunk >= job.chunks {
            return;
        }
        let output = run_chunk(job, chunk);
        // SAFETY: each chunk's output is written by the one thread that took the chunk
        unsafe { *job.outputs.add(chunk) = output };
        if job.done.fetch_add(1, SeqCst) + 1 == job.chunks as i32 {
            notify(&job.done);
        }
    }
}

fn run_chunk(job: &Job, chunk: usize) -> Chunk {
    // SAFETY: the job's pointers stay valid while a thread is inside it, and the copy shares only what a
    // parallel update reads, or writes for its own entity alone. It is never dropped, so it frees nothing
    // of the runtime's.
    let (program, template, entries) = unsafe {
        (
            &*job.program,
            &*job.template,
            std::slice::from_raw_parts(job.entries, job.len),
        )
    };
    let mut state = ManuallyDrop::new(unsafe { std::ptr::read(template) });
    state.random_state = random_stream(job.random, chunk as u32);
    let mut output = Chunk::default();
    let start = chunk * job.chunk;
    for &(entity, node) in &entries[start..(start + job.chunk).min(job.len)] {
        if let Err(error) = run_on(program, &mut state, entity, node) {
            // SAFETY: as above
            let archetype = unsafe { &*job.archetypes.add(state.entities[entity].archetype) };
            output.error = Some(format!("{} at node {node}: {error}", archetype.name));
            break;
        }
    }
    output.draws = std::mem::take(&mut state.draws);
    output.audio = std::mem::take(&mut state.audio);
    output.particles = std::mem::take(&mut state.particles);
    output.pending = std::mem::take(&mut state.pending);
    output.random = state.random_state;
    output
}

// runs an entity's parallel update on a thread's copy of the state, as `Runtime::run` does
fn run_on(program: &Program, state: &mut State, entity: usize, node: usize) -> Result<f32> {
    state.entity = Some(entity);
    state.phase = Phase::Parallel;
    if program.jit_active() {
        state.locate_blocks();
    }
    state.temporary[..state.temp_end].fill(0.0);
    state.temp_end = 0;
    state.instructions = 0;
    program.run(node, state)
}

impl Runtime {
    /// Runs parallel updates on `count` threads from now on, the runtime's own included, or on its own with
    /// a count of 1. The page starts the other threads with `thread_run`.
    pub fn set_threads(&mut self, count: u32) -> Result<()> {
        if count > 1 && !SUPPORTED {
            return Err("This build cannot run parallel updates on threads".into());
        }
        if count > 1 && BROKEN.load(SeqCst) != 0 {
            return Err("A parallel update thread stopped".into());
        }
        self.threads = count.clamp(1, 64);
        Ok(())
    }

    /// Whether parallel updates run on threads.
    pub(super) fn threaded(&self) -> bool {
        self.threads > 1 && BROKEN.load(SeqCst) == 0
    }

    // runs the parallel updates of the active entities on the threads, then puts what they did together
    pub(super) fn run_threads(&mut self, active: &[usize]) -> Result<()> {
        let entries: Vec<(usize, usize)> = active
            .iter()
            .filter_map(|&i| {
                Phase::Parallel
                    .callback(&self.archetypes[self.state.entities[i].archetype])
                    .map(|callback| (i, callback.index))
            })
            .collect();
        if entries.is_empty() {
            return Ok(());
        }
        let state = &mut self.state;
        // SAFETY: the copy is never dropped, and its own lists are written without dropping the runtime's
        let mut template = Box::new(ManuallyDrop::new(unsafe { std::ptr::read(&*state) }));
        unsafe {
            std::ptr::write(&mut template.draws, Vec::new());
            std::ptr::write(&mut template.audio, Vec::new());
            std::ptr::write(&mut template.particles, Vec::new());
            std::ptr::write(&mut template.pending, Vec::new());
            std::ptr::write(&mut template.execution_error, None);
            std::ptr::write(&mut template.slicing, None);
        }
        template.shared_handles = true;
        template.jit_blocks_fresh = false;
        AUDIO_HANDLE.store(state.audio_handle, SeqCst);
        PARTICLE_HANDLE.store(state.particle_handle, SeqCst);
        // chunks small enough that the threads end close together, large enough to cost little to take
        let chunk = entries.len().div_ceil(self.threads as usize * 8).max(4);
        let chunks = entries.len().div_ceil(chunk);
        let mut outputs: Vec<Chunk> = (0..chunks).map(|_| Chunk::default()).collect();
        let job = Box::new(Job {
            program: &*self.program,
            archetypes: self.archetypes.as_ptr(),
            template: &**template,
            entries: entries.as_ptr(),
            len: entries.len(),
            chunk,
            chunks,
            random: state.random_state,
            next: AtomicUsize::new(0),
            done: AtomicI32::new(0),
            outputs: outputs.as_mut_ptr(),
        });
        let job = Box::into_raw(job);
        JOB.store(job, SeqCst);
        EPOCH.fetch_add(1, SeqCst);
        notify(&EPOCH);
        // SAFETY: the job lives until no thread is inside it
        let shared = unsafe { &*job };
        work(shared);
        let mut waits = 0;
        loop {
            let done = shared.done.load(SeqCst);
            if done >= chunks as i32 {
                break;
            }
            if !wait(&shared.done, done, WAIT_NS) {
                waits += 1;
            }
            if waits > MAX_WAITS {
                break;
            }
        }
        JOB.store(std::ptr::null_mut(), SeqCst);
        // threads that took the job finish with it before it goes; one that never does is given up on
        let mut spins = 0u32;
        while INSIDE.load(SeqCst) != 0 && waits <= MAX_WAITS {
            spins += 1;
            if spins > 1 << 16 {
                waits += 1;
                spins = 0;
                wait(&INSIDE, INSIDE.load(SeqCst), WAIT_NS / 10);
            }
        }
        if waits > MAX_WAITS {
            // what a stopped thread may still hold stays, and the runtime's thread goes on alone
            BROKEN.store(1, SeqCst);
            Box::leak(template);
            std::mem::forget(entries);
            std::mem::forget(outputs);
            return Err("A parallel update thread stopped".into());
        }
        // SAFETY: no thread holds the job any more
        drop(unsafe { Box::from_raw(job) });
        let state = &mut self.state;
        let mut random = 0;
        for (index, output) in outputs.iter_mut().enumerate() {
            if let Some(error) = output.error.take() {
                return Err(error);
            }
            state.draws.append(&mut output.draws);
            state.audio.append(&mut output.audio);
            state.particles.append(&mut output.particles);
            state.pending.append(&mut output.pending);
            random ^= output.random.rotate_left(index as u32);
        }
        state.draws.truncate(MAX_DRAWS);
        state.particles.truncate(MAX_PARTICLES);
        state.audio_handle = AUDIO_HANDLE.load(SeqCst);
        state.particle_handle = PARTICLE_HANDLE.load(SeqCst);
        if random != 0 {
            state.random_state = random;
        }
        Ok(())
    }
}

/// The next looped sound handle, taken from the counter every thread shares.
pub(super) fn next_audio_handle() -> f32 {
    (AUDIO_HANDLE.fetch_add(1, SeqCst) + 1) as f32
}

/// The next particle handle, as `State::next_particle_handle` takes one, from the shared counter.
pub(super) fn next_particle_handle() -> f32 {
    let mut taken = PARTICLE_HANDLE.load(SeqCst);
    loop {
        let handle = (u64::from(taken) % PARTICLE_HANDLES + 1) as u32;
        match PARTICLE_HANDLE.compare_exchange_weak(taken, handle, SeqCst, SeqCst) {
            Ok(_) => return handle as f32,
            Err(now) => taken = now,
        }
    }
}
