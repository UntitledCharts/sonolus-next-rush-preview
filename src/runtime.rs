use crate::{
    data::{self, Archetype, Callback, Configuration, Level, Options, Resource, Result, Watch},
    particle::{ParticleDraw, ParticleSystem},
    replay::{Replay, ReplayArchive, ReplayConfiguration, ReplaySource},
    timing::Timing,
    touch::{Fit, TouchDraw, TouchSettings},
    vm::Program,
};
use serde::Serialize;
use std::collections::HashMap;
use std::hash::{BuildHasherDefault, Hasher};
use std::{cell::RefCell, rc::Rc};

mod parallel;
mod threads;
#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
pub use threads::thread_run;

pub(crate) const OPTION_BLOCK: i32 = 2002;
pub(crate) const TEMPORARY_BLOCK: i32 = 10000;
const MAX_ENTITIES: usize = 1_000_000;
const ENTITIES_PER_SPAWN_RANGE: usize = 128;
const MAX_ENTITY_MEMORY: usize = 128_000_000;
const MAX_JSON: usize = 160 * 1024 * 1024;
const BASE_INSTRUCTIONS: usize = 25_000_000;
const INSTRUCTIONS_PER_ENTITY: usize = 5_000;
const ASPECT_LOCK: &str = "#STAGE_ASPECTRATIO_LOCK";
const STAGE_TRANSFORM: &str = "StageTransformChange";
const SPEED: &str = "#SPEED";
const MIRROR: &str = "#MIRROR";
const IDENTITY: [f32; 16] = [
    1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 1.0,
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Preprocess,
    SpawnTime,
    DespawnTime,
    Initialize,
    Sequential,
    Parallel,
    Terminate,
    UpdateSpawn,
}

impl Phase {
    fn callback(self, archetype: &Archetype) -> Option<Callback> {
        match self {
            Self::Preprocess => archetype.preprocess,
            Self::SpawnTime => archetype.spawn_time,
            Self::DespawnTime => archetype.despawn_time,
            Self::Initialize => archetype.initialize,
            Self::Sequential => archetype.update_sequential,
            Self::Parallel => archetype.update_parallel,
            Self::Terminate => archetype.terminate,
            Self::UpdateSpawn => None,
        }
    }
}

#[derive(Serialize, Clone)]
pub struct Draw {
    pub sprite: usize,
    pub quad: [f32; 8],
    pub z: [f32; 4],
    pub alpha: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub curve: Option<(&'static str, u16, [f32; 4])>,
    #[serde(skip)]
    entity: usize,
}

#[derive(Serialize, Clone)]
pub struct Audio {
    pub op: &'static str,
    pub clip: usize,
    pub time: f32,
    pub distance: f32,
    pub handle: f32,
    // the entity that played it, plus one
    #[serde(skip)]
    entity: usize,
}

#[derive(Serialize, Clone)]
pub struct Particle {
    pub op: &'static str,
    pub effect: usize,
    pub handle: f32,
    pub quad: [f32; 8],
    pub duration: f32,
    pub looped: bool,
    // the entity that sent it, plus one
    #[serde(skip)]
    entity: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame<'a> {
    pub draws: &'a [Draw],
    pub particles: &'a [Particle],
    pub particle_draws: &'a [ParticleDraw],
    pub audio: &'a [Audio],
    pub skin_transform: &'a [f32],
    pub particle_transform: &'a [f32],
    pub background: &'a [f32],
    pub projective: bool,
    pub touches: &'a [TouchDraw],
}

/// Floats before the variable sections of an encoded frame.
pub const FRAME_HEADER: usize = 16;
pub const DRAW_STRIDE: usize = 20;
pub const PARTICLE_DRAW_STRIDE: usize = 13;
pub const AUDIO_STRIDE: usize = 5;
pub const PARTICLE_STRIDE: usize = 13;
const EDGES: [&str; 6] = ["B", "BT", "L", "LR", "R", "T"];

impl Frame<'_> {
    /// Writes the frame as little-endian float32 values, so the page can read it without parsing
    /// JSON or allocating objects per draw. `web/frame.ts` reads this layout.
    pub fn encode(&self, out: &mut Vec<u8>) {
        let touch_len: usize = self.touches.iter().map(|t| 5 + t.trail.len() * 3).sum();
        let header = [
            1.0,
            if self.projective { 1.0 } else { 0.0 },
            self.draws.len() as f32,
            self.particle_draws.len() as f32,
            self.audio.len() as f32,
            self.particles.len() as f32,
            self.touches.len() as f32,
            touch_len as f32,
            self.background.len() as f32,
            self.skin_transform.len() as f32,
            self.particle_transform.len() as f32,
            0.0,
            0.0,
            0.0,
            0.0,
            0.0,
        ];
        let count = FRAME_HEADER
            + self.background.len()
            + self.skin_transform.len()
            + self.particle_transform.len()
            + self.draws.len() * DRAW_STRIDE
            + self.particle_draws.len() * PARTICLE_DRAW_STRIDE
            + self.audio.len() * AUDIO_STRIDE
            + self.particles.len() * PARTICLE_STRIDE
            + touch_len;
        out.clear();
        out.reserve(count * 4);
        let mut push = |values: &[f32]| {
            for value in values {
                out.extend_from_slice(&value.to_le_bytes());
            }
        };
        push(&header);
        push(self.background);
        push(self.skin_transform);
        push(self.particle_transform);
        for draw in self.draws {
            let (edge, segments, control) =
                draw.curve
                    .map_or((0.0, 0.0, [0.0; 4]), |(edge, segments, control)| {
                        let code = EDGES
                            .iter()
                            .position(|&name| name == edge)
                            .map_or(0, |i| i + 1);
                        (code as f32, f32::from(segments), control)
                    });
            push(&[draw.sprite as f32, draw.alpha]);
            push(&draw.quad);
            push(&draw.z);
            push(&[edge, segments]);
            push(&control);
        }
        for draw in self.particle_draws {
            push(&[draw.sprite as f32]);
            push(&draw.quad);
            push(&draw.color);
            push(&[draw.alpha]);
        }
        for audio in self.audio {
            let op = match audio.op {
                "play" => 0.0,
                "loop" => 1.0,
                _ => 2.0,
            };
            push(&[
                op,
                audio.clip as f32,
                audio.time,
                audio.distance,
                audio.handle,
            ]);
        }
        for particle in self.particles {
            let op = match particle.op {
                "spawn" => 0.0,
                "move" => 1.0,
                _ => 2.0,
            };
            push(&[op, particle.effect as f32, particle.handle]);
            push(&particle.quad);
            push(&[particle.duration, if particle.looped { 1.0 } else { 0.0 }]);
        }
        for touch in self.touches {
            push(&[
                touch.x,
                touch.y,
                touch.alpha,
                touch.scale,
                touch.trail.len() as f32,
            ]);
            for point in &touch.trail {
                push(point);
            }
        }
    }
}

#[derive(Clone)]
struct Entity {
    archetype: usize,
    memory: Vec<f32>,
    first: f32,
    last: f32,
    active: bool,
    level: bool,
}

impl Entity {
    fn new(archetype: usize, memory: Vec<f32>, level: bool) -> Self {
        Self {
            archetype,
            memory,
            first: 0.0,
            last: 0.0,
            active: false,
            level,
        }
    }

    fn active_at(&self, time: f32) -> bool {
        time >= self.first && time < self.last
    }
}

#[derive(Clone)]
struct SpawnRange {
    first: f32,
    last: f32,
}

impl SpawnRange {
    fn from_entities(entities: &[Entity]) -> Self {
        let mut range = Self {
            first: f32::INFINITY,
            last: f32::NEG_INFINITY,
        };
        for entity in entities {
            if entity.first < entity.last {
                range.first = range.first.min(entity.first);
                range.last = range.last.max(entity.last);
            }
        }
        range
    }

    fn contains(&self, time: f32) -> bool {
        time >= self.first && time < self.last
    }
}

#[derive(Clone)]
struct Block {
    stride: usize,
    values: Vec<f32>,
}

#[derive(Default)]
struct IdHasher(u64);

impl Hasher for IdHasher {
    fn finish(&self) -> u64 {
        self.0
    }

    fn write(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            self.0 = (self.0.rotate_left(8) ^ u64::from(byte)).wrapping_mul(0x9e37_79b9_7f4a_7c15);
        }
    }

    fn write_i32(&mut self, value: i32) {
        self.0 = u64::from(value as u32).wrapping_mul(0x9e37_79b9_7f4a_7c15);
    }
}

type IdMap<V> = HashMap<i32, V, BuildHasherDefault<IdHasher>>;

pub(crate) struct State {
    pub timing: Timing,
    pub replay: Option<Replay>,
    globals: IdMap<Vec<f32>>,
    level_options: Vec<f32>,
    update_values: [f32; 4],
    arrays: [Block; 7],
    entities: Vec<Entity>,
    level_count: usize,
    archetype_count: usize,
    memory_length: usize,
    entity: Option<usize>,
    phase: Phase,
    pending: Vec<(usize, Vec<f32>)>,
    temporary: [f32; TEMPORARY_LENGTH],
    temp_end: usize,
    pub instructions: usize,
    pub instructions_remaining: usize,
    pub instruction_limit: usize,
    pub execution_error: Option<String>,
    pub loaded: u64,
    pub load_estimate: u64,
    sprites: IdMap<usize>,
    effects: IdMap<usize>,
    clips: IdMap<usize>,
    draws: Vec<Draw>,
    audio: Vec<Audio>,
    particles: Vec<Particle>,
    audio_handle: u32,
    particle_handle: u32,
    random_state: u32,
    // what compiled callbacks hand over: the arguments of a runtime call, and the steps and status of a callback
    pub(crate) jit_args: [f32; 32],
    pub(crate) jit_steps: i32,
    pub(crate) jit_status: i32,
    // while this runtime runs its share of the parallel updates: which share it is and the handles it took
    slicing: Option<parallel::Slicing>,
    // on a thread running parallel updates alongside others: handles come from counters they share
    shared_handles: bool,
    // where each block of JIT_BLOCKS is, for compiled callbacks to read in place, and whether those that are not
    // the entity's are up to date
    jit_blocks: [[u32; 2]; JIT_BLOCKS.len()],
    jit_blocks_fresh: bool,
    jit_blocks_at: usize,
}

// the temporary memory of a callback, in values
const TEMPORARY_LENGTH: usize = 4096;
// particle handles go from 1 up to this and around again
const PARTICLE_HANDLES: u64 = 16_777_215;

/// The blocks compiled callbacks read in place, being where callbacks read the most. Their storage stays where
/// it is once loaded; which entity's memory the 4000s are changes with each callback.
pub(crate) const JIT_BLOCKS: [i32; 20] = [
    1000,
    1001,
    2000,
    2001,
    2002,
    2003,
    3000,
    4000,
    4001,
    4002,
    4003,
    4004,
    4005,
    4006,
    4101,
    4102,
    4103,
    4105,
    4106,
    TEMPORARY_BLOCK,
];

impl State {
    pub(crate) fn jit_layout() -> crate::vm::JitLayout {
        crate::vm::JitLayout {
            arguments: std::mem::offset_of!(State, jit_args) as u32,
            steps: std::mem::offset_of!(State, jit_steps) as u32,
            status: std::mem::offset_of!(State, jit_status) as u32,
            temporary: std::mem::offset_of!(State, temporary) as u32,
            temporary_length: TEMPORARY_LENGTH as u32,
            temporary_end: std::mem::offset_of!(State, temp_end) as u32,
            blocks: std::mem::offset_of!(State, jit_blocks) as u32,
            shared: threads::SUPPORTED,
        }
    }

    // where the blocks of JIT_BLOCKS are now: those of the entity only, unless the rest may have moved
    fn locate_blocks(&mut self) {
        // the temporary memory and update values move with the state
        let at = std::ptr::from_ref(self) as usize;
        let all = !self.jit_blocks_fresh || at != self.jit_blocks_at;
        self.jit_blocks_fresh = true;
        self.jit_blocks_at = at;
        for (slot, &id) in JIT_BLOCKS.iter().enumerate() {
            if all || (4000..=4006).contains(&id) {
                let block = self.block(id);
                // pointers are 32 bits where compiled callbacks run
                self.jit_blocks[slot] = [block.as_ptr() as usize as u32, block.len() as u32];
            }
        }
    }

    fn block(&self, id: i32) -> &[f32] {
        if id == OPTION_BLOCK {
            return &self.level_options;
        }
        if id == 1001 {
            return &self.update_values;
        }
        if id == TEMPORARY_BLOCK {
            return &self.temporary;
        }
        if id == 4000 {
            return self.entity.map_or(&[], |i| &self.entities[i].memory);
        }
        let index = if (4001..=4006).contains(&id) {
            let Some(entity) = self.entity.filter(|&i| self.entities[i].level) else {
                return &[];
            };
            let block = &self.arrays[(id - 4000) as usize];
            return &block.values[entity * block.stride..(entity + 1) * block.stride];
        } else if (4101..=4106).contains(&id) && id != 4104 {
            Some((id - 4100) as usize)
        } else {
            None
        };
        if let Some(index) = index {
            &self.arrays[index].values
        } else {
            self.globals.get(&id).map_or(&[], Vec::as_slice)
        }
    }

    pub fn read(&self, id: i32, offset: i64) -> f32 {
        usize::try_from(offset)
            .ok()
            .and_then(|i| self.block(id).get(i))
            .copied()
            .unwrap_or(0.0)
    }

    #[inline(always)]
    pub(crate) fn read_temporary(&self, offset: i32) -> f32 {
        self.temporary.get(offset as usize).copied().unwrap_or(0.0)
    }

    #[inline(always)]
    pub(crate) fn write_temporary(&mut self, offset: i32, value: f32) {
        let offset = offset as usize;
        if let Some(cell) = self.temporary.get_mut(offset) {
            *cell = value;
            self.temp_end = self.temp_end.max(offset + 1);
        }
    }

    fn writable(&mut self, id: i32) -> &mut [f32] {
        use Phase::*;
        if id == TEMPORARY_BLOCK {
            return &mut self.temporary;
        }
        if id == 4000 && self.phase != UpdateSpawn {
            return self
                .entity
                .map_or(&mut [], |i| &mut self.entities[i].memory);
        }
        if (4001..=4006).contains(&id) {
            let Some(entity) = self.entity.filter(|&i| self.entities[i].level) else {
                return &mut [];
            };
            let allowed = match id {
                4001 | 4005 | 4006 => self.phase == Preprocess,
                4002 => matches!(self.phase, Preprocess | Sequential),
                4004 => self.phase != UpdateSpawn,
                _ => false,
            };
            if allowed {
                let block = &mut self.arrays[(id - 4000) as usize];
                return &mut block.values[entity * block.stride..(entity + 1) * block.stride];
            }
            return &mut [];
        }
        let allowed = match id {
            1000 | 1005 | 1006 | 2001 | 2003..=2005 | 5000 | 5001 | 4101 | 4105 | 4106 => {
                self.phase == Preprocess
            }
            1002..=1004 | 2000 | 4102 => matches!(self.phase, Preprocess | Sequential),
            _ => false,
        };
        if !allowed {
            return &mut [];
        }
        if (4101..=4106).contains(&id) {
            &mut self.arrays[(id - 4100) as usize].values
        } else {
            self.globals.get_mut(&id).map_or(&mut [], Vec::as_mut_slice)
        }
    }

    pub fn write(&mut self, id: i32, offset: i64, value: f32) {
        if let Ok(offset) = usize::try_from(offset)
            && let Some(cell) = self.writable(id).get_mut(offset)
        {
            *cell = value;
            if id == TEMPORARY_BLOCK {
                self.temp_end = self.temp_end.max(offset + 1);
            }
        }
    }

    pub fn copy(&mut self, src: i32, si: i64, dst: i32, di: i64, count: i64) {
        let start = di.max(0);
        let end = di
            .saturating_add(count)
            .min(self.writable(dst).len() as i64);
        if start >= end {
            return;
        }
        // every value is read before any is written, as the blocks may overlap; most copies are small enough
        // not to need the heap, which threads would wait on each other for
        let length = (end - start) as usize;
        let mut small = [0.0; 64];
        let mut large;
        let values = if length <= small.len() {
            &mut small[..length]
        } else {
            large = vec![0.0; length];
            &mut large[..]
        };
        let source = self.block(src);
        let first = si.saturating_add(start.saturating_sub(di));
        let skip = first.saturating_neg().clamp(0, length as i64) as usize;
        let offset = first.clamp(0, source.len() as i64) as usize;
        let available = (length - skip).min(source.len() - offset);
        values[skip..skip + available].copy_from_slice(&source[offset..offset + available]);
        self.writable(dst)[start as usize..end as usize].copy_from_slice(values);
        if dst == TEMPORARY_BLOCK {
            self.temp_end = self.temp_end.max(end as usize);
        }
    }

    pub fn enqueue(&mut self, archetype: usize, memory: Vec<f32>) -> Result<()> {
        if archetype >= self.archetype_count {
            return Err(format!("Spawn references unknown archetype {archetype}"));
        }
        let count = self.entities.len() + self.pending.len() + 1;
        if count > MAX_ENTITIES || count * self.memory_length > MAX_ENTITY_MEMORY {
            return Err("Watch entity limit exceeded".into());
        }
        self.pending.push((archetype, memory));
        Ok(())
    }

    fn next_audio_handle(&mut self) -> f32 {
        if self.shared_handles {
            return threads::next_audio_handle();
        }
        if let Some(slicing) = &mut self.slicing {
            // a share of the parallel updates takes every count-th handle after those taken before them
            let handle =
                slicing.audio_base + 1 + slicing.index + slicing.count * slicing.audio_allocs;
            slicing.audio_allocs += 1;
            return handle as f32;
        }
        self.audio_handle += 1;
        self.audio_handle as f32
    }

    fn next_particle_handle(&mut self) -> f32 {
        if self.shared_handles {
            return threads::next_particle_handle();
        }
        if let Some(slicing) = &mut self.slicing {
            let taken = u64::from(slicing.index)
                + u64::from(slicing.count) * u64::from(slicing.particle_allocs);
            slicing.particle_allocs += 1;
            return ((u64::from(slicing.particle_base) + taken) % PARTICLE_HANDLES + 1) as f32;
        }
        self.particle_handle = self.particle_handle % PARTICLE_HANDLES as u32 + 1;
        self.particle_handle as f32
    }

    pub fn random(&mut self) -> f32 {
        let mut value = self.random_state;
        value ^= value << 13;
        value ^= value >> 17;
        value ^= value << 5;
        self.random_state = value;
        (value >> 8) as f32 / 16_777_216.0
    }

    fn resource(resources: &IdMap<usize>, id: f32) -> Option<usize> {
        let i = id as i32;
        (id == i as f32)
            .then(|| resources.get(&i).copied())
            .flatten()
    }

    pub fn has_skin(&self, id: f32) -> bool {
        Self::resource(&self.sprites, id).is_some()
    }

    pub fn has_audio(&self, id: f32) -> bool {
        Self::resource(&self.clips, id).is_some()
    }

    pub fn has_particle(&self, id: f32) -> bool {
        Self::resource(&self.effects, id).is_some()
    }

    pub fn draw(&mut self, a: &[f32], edge: &'static str) {
        let Some(sprite) = Self::resource(&self.sprites, a[0]) else {
            return;
        };
        if self.draws.len() >= 65_536 || a[1..].iter().any(|v| !v.is_finite()) || a[10] <= 0.0 {
            return;
        }
        let control_count = edge.len() * 2;
        let curve = (!edge.is_empty()).then(|| {
            let mut control = [0.0; 4];
            control[..control_count].copy_from_slice(&a[12..12 + control_count]);
            (edge, (a[11] as u16).clamp(1, 128), control)
        });
        let at = if curve.is_some() {
            12 + control_count
        } else {
            11
        };
        let mut z = [a[9], 0.0, 0.0, 0.0];
        for (i, &value) in a[at..].iter().enumerate() {
            z[i + 1] = value;
        }
        self.draws.push(Draw {
            sprite,
            quad: a[1..9].try_into().unwrap(),
            z,
            alpha: a[10].min(1.0),
            curve,
            entity: self.entity.map_or(0, |i| i + 1),
        });
    }

    pub fn schedule(&mut self, op: &'static str, id: f32, time: f32, distance: f32) -> f32 {
        if !time.is_finite() || (op == "play" && self.phase != Phase::Preprocess) {
            return 0.0;
        }
        let (clip, handle) = if op == "stop" {
            (0, id)
        } else {
            let Some(clip) = Self::resource(&self.clips, id) else {
                return 0.0;
            };
            let handle = if op == "loop" {
                self.next_audio_handle()
            } else {
                0.0
            };
            (clip, handle)
        };
        if handle.is_finite() && distance.is_finite() {
            self.audio.push(Audio {
                op,
                clip,
                time,
                distance,
                handle,
                entity: self.entity.map_or(0, |i| i + 1),
            });
        }
        if op == "loop" { handle } else { 0.0 }
    }

    pub fn spawn_particle(&mut self, a: &[f32]) -> f32 {
        let Some(effect) = Self::resource(&self.effects, a[0]) else {
            return 0.0;
        };
        if self.particles.len() >= 8192 || a[1..11].iter().any(|v| !v.is_finite()) || a[9] <= 0.0 {
            return 0.0;
        }
        let handle = self.next_particle_handle();
        self.particles.push(Particle {
            op: "spawn",
            effect,
            handle,
            quad: a[1..9].try_into().unwrap(),
            duration: a[9],
            looped: a[10] != 0.0,
            entity: self.entity.map_or(0, |i| i + 1),
        });
        handle
    }

    pub fn move_particle(&mut self, handle: f32, quad: &[f32]) {
        if handle.is_finite() && handle != 0.0 && quad.iter().all(|v| v.is_finite()) {
            self.particles.push(Particle {
                op: "move",
                effect: 0,
                handle,
                quad: quad.try_into().unwrap(),
                duration: 0.0,
                looped: false,
                entity: self.entity.map_or(0, |i| i + 1),
            });
        }
    }

    pub fn destroy_particle(&mut self, handle: f32) {
        if handle.is_finite() && handle != 0.0 {
            self.particles.push(Particle {
                op: "destroy",
                effect: 0,
                handle,
                quad: [0.0; 8],
                duration: 0.0,
                looped: false,
                entity: self.entity.map_or(0, |i| i + 1),
            });
        }
    }
}

// The state preprocessing leaves, kept so that going back to earlier options or an earlier
// aspect ratio, as a replay's override and a video export do, skips preprocessing.
struct Prepared {
    key: Vec<u32>,
    globals: IdMap<Vec<f32>>,
    level_options: Vec<f32>,
    timing: Timing,
    touch_scale: [f32; 2],
    entities: Vec<Entity>,
    arrays: [Block; 7],
    spawn_ranges: Vec<SpawnRange>,
    prep_audio: Vec<Audio>,
    haptic_times: Vec<f32>,
    duration: f32,
    handles: (u32, u32),
    random_state: u32,
}

const PREPARED_CACHE: usize = 2;

// The last engine read, so loading another chart with it skips reading and compiling it again.
struct ParsedEngine {
    bytes: Vec<u8>,
    program: Rc<Program>,
    watch: Watch,
}

thread_local! {
    static ENGINE: RefCell<Option<ParsedEngine>> = const { RefCell::new(None) };
}

fn parse_engine(bytes: &[u8]) -> Result<(Rc<Program>, Watch)> {
    let cached = ENGINE.with_borrow(|engine| {
        engine
            .as_ref()
            .filter(|engine| engine.bytes == bytes)
            .map(|engine| (engine.program.clone(), engine.watch.clone()))
    });
    if let Some(cached) = cached {
        return Ok(cached);
    }
    let mut watch = data::watch(bytes, MAX_JSON).map_err(|e| format!("EngineWatchData: {e}"))?;
    let program = Rc::new(Program::new(std::mem::take(&mut watch.nodes))?);
    ENGINE.set(Some(ParsedEngine {
        bytes: bytes.to_vec(),
        program: program.clone(),
        watch: watch.clone(),
    }));
    Ok((program, watch))
}

pub struct Runtime {
    prepared: Vec<Prepared>,
    program: Rc<Program>,
    state: State,
    archetypes: Vec<Archetype>,
    update_spawn: usize,
    level: Level,
    configuration: Configuration,
    options: Options,
    rom: Vec<f32>,
    projective: bool,
    duration: f32,
    last_time: Option<f32>,
    prep_audio: Vec<Audio>,
    haptic_times: Vec<f32>,
    option_usage: Vec<bool>,
    recorded_options: Option<Vec<f32>>,
    spawn_ranges: Vec<SpawnRange>,
    active_entities: Vec<usize>,
    particle_system: Option<ParticleSystem>,
    touch_settings: TouchSettings,
    touch_scale: [f32; 2],
    touch_draws: Vec<TouchDraw>,
    // which share of the parallel updates this runtime runs, of how many, and the frame waiting for the others
    share: Option<(u32, u32)>,
    // how many threads run the parallel updates, this one included
    threads: u32,
    share_frame: Option<parallel::ShareFrame>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Metadata<'a> {
    pub duration: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay_options: Option<&'a [f32]>,
    pub bgm_offset: f32,
    pub audio: &'a [Audio],
    pub haptic_times: &'a [f32],
    pub option_usage: &'a [bool],
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recorded_options: Option<&'a [f32]>,
    pub touches: bool,
}

fn resource_ids(resources: &[Resource], provided: &[String]) -> IdMap<usize> {
    let names: HashMap<_, _> = provided
        .iter()
        .enumerate()
        .rev()
        .map(|(i, name)| (name.as_str(), i))
        .collect();
    resources
        .iter()
        .filter_map(|resource| Some((resource.id, *names.get(resource.name.as_str())?)))
        .collect()
}

fn load_estimate(entities: usize) -> u64 {
    let entities = entities.max(1) as f64;
    (entities * (2_100.0 * entities.ln() - 2_700.0).max(8_000.0)) as u64
}

impl Runtime {
    pub fn new(
        watch: &[u8],
        level: &[u8],
        configuration: &[u8],
        rom: &[u8],
        options: &[u8],
    ) -> Result<Self> {
        Self::open(watch, level, configuration, rom, options, None)
    }

    pub fn open(
        watch: &[u8],
        level_bytes: &[u8],
        configuration: &[u8],
        rom: &[u8],
        options: &[u8],
        replay: Option<ReplaySource<'_>>,
    ) -> Result<Self> {
        let (program, mut watch) = parse_engine(watch)?;
        let level: Level =
            data::json(level_bytes, MAX_JSON).map_err(|e| format!("LevelData: {e}"))?;
        let archive = replay
            .as_ref()
            .filter(|source| source.data.starts_with(b"PK"))
            .map(|source| ReplayArchive::read(source.data, source.name, level_bytes, &level))
            .transpose()
            .map_err(|e| format!("Replay collection: {e}"))?;
        let configuration: Configuration = if configuration.is_empty() {
            Configuration::default()
        } else {
            data::json(configuration, MAX_JSON).map_err(|e| format!("EngineConfiguration: {e}"))?
        };
        let mut options: Options = if options.is_empty() {
            Options::default()
        } else {
            data::json(options, MAX_JSON).map_err(|e| format!("Preview options: {e}"))?
        };
        let rom = data::unpack(rom, 32 * 1024 * 1024).map_err(|e| format!("EngineRom: {e}"))?;
        if rom.len() % 4 != 0 {
            return Err("EngineRom must contain little-endian float32 values".into());
        }
        let rom = rom
            .as_chunks::<4>()
            .0
            .iter()
            .map(|&bytes| f32::from_le_bytes(bytes))
            .collect();
        if level.entities.len() > MAX_ENTITIES {
            return Err("Level entity limit exceeded".into());
        }
        let lengths = [
            watch.entity_memory_length.unwrap_or(64),
            watch.entity_data_length.unwrap_or(32),
            watch.entity_shared_memory_length.unwrap_or(32),
        ];
        if lengths.iter().any(|&length| length > 4096)
            || lengths.iter().sum::<usize>() * level.entities.len() > MAX_ENTITY_MEMORY
        {
            return Err("Watch memory limit exceeded".into());
        }
        let count = level.entities.len();
        let mut recorded_options = None;
        let replay = replay
            .map(|source| -> Result<Replay> {
                if archive.is_none() && source.name.is_some() {
                    return Err("Replay names can only select items from a collection".into());
                }
                let replay =
                    Replay::read(archive.as_ref().map_or(source.data, |zip| &zip.data), count)
                        .map_err(|e| format!("ReplayData: {e}"))?;
                let config = if source.configuration.is_empty() {
                    archive
                        .as_ref()
                        .and_then(|zip| zip.configuration.as_deref())
                } else {
                    Some(source.configuration)
                };
                if let Some(config) = config {
                    let recorded = ReplayConfiguration::read(config)?.options(&configuration);
                    recorded_options = Some(
                        configuration
                            .options
                            .iter()
                            .map(|option| {
                                recorded
                                    .get(&option.name)
                                    .or_else(|| options.options.get(&option.name))
                                    .copied()
                                    .unwrap_or(option.def)
                            })
                            .collect(),
                    );
                    if options.override_replay {
                        // the recorded times only line up at the recorded speed
                        if let Some(&speed) = recorded.get(SPEED) {
                            options.options.insert(SPEED.into(), speed);
                        }
                    } else {
                        options.options.extend(recorded);
                    }
                }
                Ok(replay)
            })
            .transpose()?;
        let state = State {
            timing: Timing::default(),
            replay,
            globals: IdMap::from_iter([
                (2003, vec![0.0; watch.buckets.len() * 6]),
                (5000, vec![0.0; watch.archetypes.len() * 4]),
                (5001, vec![1.0; watch.archetypes.len()]),
            ]),
            level_options: Vec::new(),
            update_values: [0.0; 4],
            arrays: [0, lengths[1], lengths[2], 3, 3, 1, 4].map(|stride| Block {
                stride,
                values: vec![0.0; stride * count],
            }),
            entities: Vec::new(),
            level_count: count,
            archetype_count: watch.archetypes.len(),
            memory_length: lengths[0],
            entity: None,
            phase: Phase::Preprocess,
            pending: Vec::new(),
            temporary: [0.0; TEMPORARY_LENGTH],
            temp_end: 0,
            instructions: 0,
            instructions_remaining: 0,
            instruction_limit: BASE_INSTRUCTIONS + INSTRUCTIONS_PER_ENTITY * count,
            execution_error: None,
            loaded: 0,
            load_estimate: 0,
            sprites: resource_ids(&watch.skin.sprites, &options.skin),
            effects: resource_ids(&watch.particle.effects, &options.particle),
            clips: resource_ids(&watch.effect.clips, &options.effect),
            draws: Vec::new(),
            audio: Vec::new(),
            particles: Vec::new(),
            audio_handle: 0,
            particle_handle: 0,
            random_state: 0x89143a9d,
            jit_args: [0.0; 32],
            jit_steps: 0,
            jit_status: 0,
            slicing: None,
            shared_handles: false,
            jit_blocks: [[0; 2]; JIT_BLOCKS.len()],
            jit_blocks_fresh: false,
            jit_blocks_at: 0,
        };
        let archetype_ids: HashMap<_, _> = watch
            .archetypes
            .iter()
            .enumerate()
            .map(|(i, a)| (a.name.as_str(), i))
            .collect();
        let inactive = watch.archetypes.len();
        let ids: Vec<_> = level
            .entities
            .iter()
            .map(|entity| {
                archetype_ids
                    .get(entity.archetype.as_str())
                    .copied()
                    .unwrap_or(inactive)
            })
            .collect();
        if ids.contains(&inactive) {
            watch.archetypes.push(Archetype::default());
        }
        let mut option_usage = program.option_usage(configuration.options.len());
        if let Some(speed) = configuration.options.iter().position(|o| o.name == SPEED) {
            option_usage[speed] = true;
        }
        let mut runtime = Self {
            prepared: Vec::new(),
            program,
            state,
            archetypes: watch.archetypes,
            update_spawn: watch.update_spawn,
            level,
            configuration,
            options,
            rom,
            projective: watch.skin.render_mode == "lightweight",
            duration: 0.0,
            last_time: None,
            prep_audio: Vec::new(),
            haptic_times: Vec::new(),
            option_usage,
            recorded_options,
            spawn_ranges: Vec::new(),
            active_entities: Vec::new(),
            share: None,
            threads: 1,
            share_frame: None,
            particle_system: None,
            touch_settings: TouchSettings::default(),
            touch_scale: [1.0, 1.0],
            touch_draws: Vec::new(),
        };
        runtime.prepare(runtime.options.aspect.unwrap_or(16.0 / 9.0), &ids)?;
        Ok(runtime)
    }

    // everything preprocessing reads that can change after the chart is loaded
    fn prepare_key(&self, aspect: f32) -> Vec<u32> {
        let mut key = vec![
            aspect.to_bits(),
            self.options.audio_offset.to_bits(),
            self.options.input_offset.to_bits(),
            self.options.duration.map_or(u32::MAX, f32::to_bits),
            u32::from(self.options.duration.is_some()),
        ];
        key.extend(self.configuration.options.iter().map(|o| {
            self.options
                .options
                .get(&o.name)
                .unwrap_or(&o.def)
                .to_bits()
        }));
        key
    }

    fn prepare(&mut self, aspect: f32, ids: &[usize]) -> Result<()> {
        if !aspect.is_finite() || aspect <= 0.0 {
            return Err("Aspect ratio must be finite and positive".into());
        }
        let key = self.prepare_key(aspect);
        if let Some(index) = self
            .prepared
            .iter()
            .position(|prepared| prepared.key == key)
        {
            let prepared = self.prepared.remove(index);
            self.restore(&prepared);
            self.prepared.push(prepared);
            return Ok(());
        }
        self.preprocess(aspect, ids)?;
        if self.prepared.len() >= PREPARED_CACHE {
            self.prepared.remove(0);
        }
        let state = &self.state;
        self.prepared.push(Prepared {
            key,
            globals: state.globals.clone(),
            level_options: state.level_options.clone(),
            timing: state.timing.clone(),
            touch_scale: self.touch_scale,
            entities: state.entities.clone(),
            arrays: state.arrays.clone(),
            spawn_ranges: self.spawn_ranges.clone(),
            prep_audio: self.prep_audio.clone(),
            haptic_times: self.haptic_times.clone(),
            duration: self.duration,
            handles: (state.audio_handle, state.particle_handle),
            random_state: state.random_state,
        });
        Ok(())
    }

    // puts the state back as preprocessing left it, before any frame ran
    fn restore(&mut self, prepared: &Prepared) {
        let state = &mut self.state;
        state.jit_blocks_fresh = false;
        state.globals.clone_from(&prepared.globals);
        state.update_values = [0.0; 4];
        state.level_options.clone_from(&prepared.level_options);
        state.timing = prepared.timing.clone();
        state.entities.clone_from(&prepared.entities);
        state.arrays.clone_from(&prepared.arrays);
        state.pending.clear();
        state.audio.clear();
        state.particles.clear();
        state.draws.clear();
        (state.audio_handle, state.particle_handle) = prepared.handles;
        state.random_state = prepared.random_state;
        state.loaded = 0;
        state.load_estimate = 0;
        self.touch_scale = prepared.touch_scale;
        self.spawn_ranges.clone_from(&prepared.spawn_ranges);
        self.active_entities.clear();
        self.prep_audio.clone_from(&prepared.prep_audio);
        self.haptic_times.clone_from(&prepared.haptic_times);
        self.duration = prepared.duration;
        self.last_time = None;
    }

    fn preprocess(&mut self, aspect: f32, ids: &[usize]) -> Result<()> {
        let state = &mut self.state;
        for id in [2003, 5000, 5001] {
            state
                .globals
                .get_mut(&id)
                .unwrap()
                .fill(if id == 5001 { 1.0 } else { 0.0 });
        }
        state.globals.extend([
            (
                1000,
                vec![
                    0.0,
                    aspect,
                    self.options.audio_offset,
                    state
                        .replay
                        .as_ref()
                        .map_or(self.options.input_offset, |replay| replay.input_offset),
                    if state.replay.is_some() { 1.0 } else { 0.0 },
                    -aspect,
                    aspect,
                    -1.0,
                    1.0,
                ],
            ),
            (1002, IDENTITY.to_vec()),
            (1003, IDENTITY.to_vec()),
            (
                1004,
                vec![-aspect, -1.0, -aspect, 1.0, aspect, 1.0, aspect, -1.0],
            ),
            (1005, vec![0.0; 100]),
            (1006, vec![0.0; 12]),
            (2000, vec![0.0; 4096]),
            (2001, vec![0.0; 4096]),
            (2004, vec![0.0; 12]),
            (2005, vec![0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1000.0, 1000.0]),
            (3000, self.rom.clone()),
        ]);
        state.update_values = [0.0; 4];
        state.jit_blocks_fresh = false;
        state.level_options = self
            .configuration
            .options
            .iter()
            .map(|o| *self.options.options.get(&o.name).unwrap_or(&o.def))
            .collect();
        let speed = self
            .configuration
            .options
            .iter()
            .zip(&state.level_options)
            .find_map(|(option, &value)| (option.name == SPEED).then_some(value))
            .unwrap_or(1.0);
        if !speed.is_finite() || speed <= 0.0 {
            return Err("#SPEED must be finite and positive".into());
        }
        state.timing = Timing::new(&self.level, &self.archetypes, ids, speed)?;
        if let Some(touches) = state
            .replay
            .as_ref()
            .and_then(|replay| replay.touches.as_ref())
        {
            // only Next RUSH, which declares the aspect ratio lock or moves its stage, refits its field to the screen;
            // any other engine places a touch where it was recorded, in screen height units from the centre, as Sonolus does
            let transformed = self
                .level
                .entities
                .iter()
                .any(|entity| entity.archetype == STAGE_TRANSFORM);
            let lock = self
                .configuration
                .options
                .iter()
                .zip(&state.level_options)
                .find_map(|(option, &value)| (option.name == ASPECT_LOCK).then_some(value != 0.0));
            let fit = match (lock, transformed) {
                (Some(true), _) | (_, true) => Fit::Locked,
                (Some(false), false) => Fit::Stretched,
                (None, false) => Fit::Recorded,
            };
            let mut scale = touches.scale(aspect, fit);
            // the lanes flip around the middle of the screen, so a replay watched mirrored the other way flips its touches too
            let mirrored = |values: &[f32]| {
                self.configuration
                    .options
                    .iter()
                    .zip(values)
                    .any(|(option, &value)| option.name == MIRROR && value != 0.0)
            };
            if self
                .recorded_options
                .as_deref()
                .is_some_and(|recorded| mirrored(recorded) != mirrored(&state.level_options))
            {
                scale[0] = -scale[0];
            }
            self.touch_scale = scale;
        }
        for (i, ui) in self.configuration.ui.entries().into_iter().enumerate() {
            if let Some(ui) = ui {
                let config = state.globals.get_mut(&1006).unwrap();
                config[i * 2] = ui.scale;
                config[i * 2 + 1] = ui.alpha;
            }
        }
        state.entities.clear();
        state.pending.clear();
        self.spawn_ranges.clear();
        self.active_entities.clear();
        state.audio.clear();
        state.particles.clear();
        state.draws.clear();
        state.audio_handle = 0;
        state.particle_handle = 0;
        state.random_state = 0x89143a9d;
        for array in &mut state.arrays {
            array.values.fill(0.0);
        }

        let mut names = HashMap::new();
        for (i, entity) in self.level.entities.iter().enumerate() {
            if let Some(name) = &entity.name
                && names.insert(name.as_str(), i).is_some()
            {
                return Err(format!("Duplicate level entity name {name}"));
            }
        }
        for (i, (&archetype, entity)) in ids.iter().zip(&self.level.entities).enumerate() {
            state
                .entities
                .push(Entity::new(archetype, vec![0.0; state.memory_length], true));
            state.arrays[3].values[i * 3..i * 3 + 3].copy_from_slice(&[
                i as f32,
                archetype as f32,
                0.0,
            ]);
            state.arrays[4].values[i * 3 + 1] = -1.0;
            let block = &mut state.arrays[1];
            for import in &self.archetypes[archetype].imports {
                if import.index >= block.stride {
                    return Err(format!("Import {} is outside EntityData", import.name));
                }
                if let Some(value) = state
                    .replay
                    .as_ref()
                    .and_then(|replay| replay.import(i, &import.name))
                {
                    block.values[i * block.stride + import.index] = value;
                    continue;
                }
                let datum = entity.data.iter().find(|datum| datum.name == import.name);
                let value = match datum {
                    Some(datum) if datum.reference.is_some() => {
                        let reference = datum.reference.as_deref().unwrap();
                        *names
                            .get(reference)
                            .ok_or_else(|| format!("Unknown level entity reference {reference}"))?
                            as f32
                    }
                    Some(datum) => datum.value.unwrap_or(import.def),
                    None => import.def,
                };
                block.values[i * block.stride + import.index] = value;
            }
        }
        self.state.loaded = 0;
        self.state.load_estimate = load_estimate(self.state.level_count);
        let prepared = self
            .run_phase(Phase::Preprocess, 0..self.state.level_count)
            .and_then(|()| self.admit(0));
        self.state.load_estimate = 0;
        prepared?;
        self.last_time = None;
        self.prep_audio = std::mem::take(&mut self.state.audio);
        let from_beat = self
            .level
            .entities
            .iter()
            .flat_map(|entity| entity.data.iter())
            .filter(|datum| datum.name == "#BEAT")
            .filter_map(|datum| datum.value)
            .map(|beat| self.state.timing.beat_time(beat) as f32);
        let from_input = self.state.arrays[4]
            .values
            .as_chunks::<3>()
            .0
            .iter()
            .filter(|input| input[1] >= 0.0)
            .map(|input| input[0]);
        self.haptic_times.clear();
        if self
            .configuration
            .options
            .iter()
            .any(|option| option.name == "#HAPTIC")
        {
            self.haptic_times.extend(
                from_input
                    .clone()
                    .filter(|time| time.is_finite() && *time >= 0.0),
            );
            self.haptic_times.sort_unstable_by(f32::total_cmp);
            self.haptic_times.dedup();
        }
        let last_chart_time = from_beat
            .chain(from_input)
            .filter(|t| t.is_finite())
            .reduce(f32::max);
        let last = last_chart_time.unwrap_or_else(|| {
            self.state
                .entities
                .iter()
                .map(|entity| entity.last)
                .filter(|t| t.is_finite())
                .fold(0.0_f32, f32::max)
        });
        self.duration = self
            .options
            .duration
            .filter(|t| t.is_finite() && *t > 0.0)
            .unwrap_or_else(|| {
                self.state
                    .replay
                    .as_ref()
                    .map_or(last.max(0.0) + 1.0, |replay| replay.duration)
            });
        Ok(())
    }

    fn run_phase(&mut self, phase: Phase, entities: impl IntoIterator<Item = usize>) -> Result<()> {
        let mut entries: Vec<_> = entities
            .into_iter()
            .filter_map(|i| {
                Some((
                    i,
                    phase.callback(&self.archetypes[self.state.entities[i].archetype])?,
                ))
            })
            .collect();
        if matches!(
            phase,
            Phase::Preprocess | Phase::SpawnTime | Phase::DespawnTime | Phase::Sequential
        ) {
            entries.sort_by(|a, b| a.1.order.total_cmp(&b.1.order).then_with(|| a.0.cmp(&b.0)));
        }
        for (entity, callback) in entries {
            let result = self.run(phase, Some(entity), callback.index)?;
            match phase {
                Phase::SpawnTime => self.state.entities[entity].first = result,
                Phase::DespawnTime => self.state.entities[entity].last = result,
                _ => {}
            }
        }
        Ok(())
    }

    fn run(&mut self, phase: Phase, entity: Option<usize>, node: usize) -> Result<f32> {
        let state = &mut self.state;
        state.entity = entity;
        state.phase = phase;
        // the program, and its compiled callbacks, may have come from an earlier runtime
        if self.program.jit_active() {
            state.locate_blocks();
        }
        state.temporary[..state.temp_end].fill(0.0);
        state.temp_end = 0;
        state.instructions = 0;
        let result = self.program.run(node, state);
        if state.load_estimate > 0 {
            let step = crate::vm::PROGRESS_STEP as u64;
            let before = state.loaded;
            state.loaded += state.instructions as u64;
            if before / step != state.loaded / step {
                crate::report_progress(state.loaded as f64 / state.load_estimate as f64);
            }
        }
        result.map_err(|e| {
            let name = entity.map_or("updateSpawn", |i| {
                self.archetypes[state.entities[i].archetype].name.as_str()
            });
            format!("{name} at node {node}: {e}")
        })
    }

    fn admit(&mut self, first: usize) -> Result<()> {
        let state = &mut self.state;
        let pending = std::mem::take(&mut state.pending);
        for (archetype, mut values) in pending {
            values.resize(state.memory_length, 0.0);
            state.entities.push(Entity::new(archetype, values, false));
        }
        let range = first..state.entities.len();
        let result = self
            .run_phase(Phase::SpawnTime, range.clone())
            .and_then(|()| self.run_phase(Phase::DespawnTime, range));
        let first_range = first / ENTITIES_PER_SPAWN_RANGE;
        self.spawn_ranges.truncate(first_range);
        self.spawn_ranges.extend(
            self.state.entities[first_range * ENTITIES_PER_SPAWN_RANGE..]
                .chunks(ENTITIES_PER_SPAWN_RANGE)
                .map(SpawnRange::from_entities),
        );
        result
    }

    pub fn load_particles(&mut self, data: &[u8]) -> Result<()> {
        self.particle_system = if data.is_empty() {
            None
        } else {
            Some(ParticleSystem::new(data)?)
        };
        Ok(())
    }

    pub fn set_options(&mut self, options: HashMap<String, f32>) -> Result<()> {
        let previous = self.options.options.clone();
        self.options.options.extend(options);
        let aspect = self.options.aspect.unwrap_or(16.0 / 9.0);
        let ids: Vec<_> = self.state.entities[..self.state.level_count]
            .iter()
            .map(|entity| entity.archetype)
            .collect();
        let result = self.prepare(aspect, &ids);
        if result.is_err() {
            self.options.options = previous;
            self.prepare(aspect, &ids)?;
        }
        if let Some(system) = &mut self.particle_system {
            system.clear();
        }
        result
    }

    /// Lays the stage out again for another screen aspect ratio, as for a video export.
    pub fn set_aspect(&mut self, aspect: f32) -> Result<()> {
        if !aspect.is_finite() || aspect <= 0.0 {
            return Err("Aspect ratio must be finite and positive".into());
        }
        let previous = self.options.aspect;
        self.options.aspect = Some(aspect);
        let ids: Vec<_> = self.state.entities[..self.state.level_count]
            .iter()
            .map(|entity| entity.archetype)
            .collect();
        let result = self.prepare(aspect, &ids);
        if result.is_err() {
            self.options.aspect = previous;
            self.prepare(previous.unwrap_or(16.0 / 9.0), &ids)?;
        }
        if let Some(system) = &mut self.particle_system {
            system.clear();
        }
        result
    }

    /// The engine's callbacks that run during frames, compiled to WebAssembly, or empty where that was done
    /// already for this engine.
    pub fn jit_module(&self) -> Vec<u8> {
        let mut roots: Vec<usize> = self
            .archetypes
            .iter()
            .flat_map(|archetype| {
                [
                    archetype.spawn_time,
                    archetype.despawn_time,
                    archetype.initialize,
                    archetype.update_sequential,
                    archetype.update_parallel,
                    archetype.terminate,
                ]
            })
            .flatten()
            .map(|callback| callback.index)
            .collect();
        roots.push(self.update_spawn);
        self.program.jit_module(&roots, State::jit_layout())
    }

    /// Runs the compiled callbacks from the function table, from `base` on.
    pub fn jit_attach(&self, base: u32) {
        self.program.jit_attach(base);
    }

    pub fn metadata(&self) -> Metadata<'_> {
        Metadata {
            duration: self.duration,
            replay_options: self
                .state
                .replay
                .as_ref()
                .map(|_| self.state.level_options.as_slice()),
            bgm_offset: self.level.bgm_offset,
            audio: &self.prep_audio,
            haptic_times: &self.haptic_times,
            option_usage: &self.option_usage,
            recorded_options: self.recorded_options.as_deref(),
            touches: self.has_touches(),
        }
    }

    fn has_touches(&self) -> bool {
        self.state
            .replay
            .as_ref()
            .is_some_and(|replay| replay.touches.is_some())
    }

    fn draw_touches(&mut self, time: Option<f32>) {
        self.touch_draws.clear();
        let touches = self
            .state
            .replay
            .as_ref()
            .and_then(|replay| replay.touches.as_ref());
        if let (Some(touches), Some(time)) = (touches, time)
            && self.touch_settings.enabled
        {
            touches.draw(
                time,
                &self.touch_settings,
                self.touch_scale,
                &mut self.touch_draws,
            );
        }
    }

    // redraws the touches of the last frame so a paused player can show the change
    pub fn set_touches(&mut self, settings: TouchSettings) -> &[TouchDraw] {
        self.touch_settings = settings;
        self.draw_touches(self.last_time);
        &self.touch_draws
    }

    pub fn frame(&mut self, time: f32, seek: bool) -> Result<Frame<'_>> {
        let skip = self.frame_start(time, seek, false)?;
        Ok(self.frame_finish(time, skip))
    }

    // everything of a frame up to drawing it, the parallel updates only this runtime's share of them where
    // `shared`; whether it skipped ahead
    fn frame_start(&mut self, time: f32, seek: bool, shared: bool) -> Result<bool> {
        if !time.is_finite() {
            return Err("Preview time must be finite".into());
        }
        let skip = seek || self.last_time.is_none_or(|last| time < last);
        let delta = if skip {
            0.0
        } else {
            time - self.last_time.unwrap()
        };
        let scaled = self.state.timing.scale(time).0;
        self.state.update_values = [time, delta, scaled, if skip { 1.0 } else { 0.0 }];
        // the runtime may have moved since the last frame, and its blocks with it
        self.state.jit_blocks_fresh = false;
        self.state.draws.clear();
        self.state.audio.clear();
        self.state.particles.clear();
        self.last_time = Some(time);
        if !self.state.pending.is_empty() {
            self.admit(self.state.entities.len())?;
        }
        let at = self.run(Phase::UpdateSpawn, None, self.update_spawn)?;
        let mut entering = Vec::new();
        let mut active = Vec::new();
        for (range_id, range) in self.spawn_ranges.iter().enumerate() {
            if !range.contains(at) {
                continue;
            }
            let start = range_id * ENTITIES_PER_SPAWN_RANGE;
            let end = (start + ENTITIES_PER_SPAWN_RANGE).min(self.state.entities.len());
            for (offset, entity) in self.state.entities[start..end].iter().enumerate() {
                if entity.active_at(at) {
                    let index = start + offset;
                    active.push(index);
                    if !entity.active {
                        entering.push(index);
                    }
                }
            }
        }
        let leaving: Vec<_> = self
            .active_entities
            .iter()
            .copied()
            .filter(|&index| !self.state.entities[index].active_at(at))
            .collect();
        self.run_phase(Phase::Terminate, leaving.iter().copied())?;
        for (list, on) in [(&leaving, false), (&entering, true)] {
            for &i in list {
                let e = &mut self.state.entities[i];
                e.active = on;
                if e.level {
                    self.state.arrays[3].values[i * 3 + 2] = if on { 1.0 } else { 0.0 };
                }
            }
        }
        self.active_entities.clone_from(&active);
        self.run_phase(Phase::Initialize, entering)?;
        self.run_phase(Phase::Sequential, active.iter().copied())?;
        if shared {
            self.run_share(&active, time, skip)?;
        } else if self.threaded() {
            self.run_threads(&active)?;
        } else {
            self.run_phase(Phase::Parallel, active)?;
        }
        Ok(skip)
    }

    fn frame_finish(&mut self, time: f32, skip: bool) -> Frame<'_> {
        self.state.draws.sort_by(|a, b| {
            a.z.iter()
                .zip(&b.z)
                .map(|(x, y)| x.total_cmp(y))
                .find(|order| order.is_ne())
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.entity.cmp(&b.entity))
        });
        self.draw_touches(Some(time));
        let particle_draws = self.particle_system.as_mut().map_or(&[][..], |system| {
            system.frame(time, skip, &self.state.particles)
        });
        Frame {
            draws: &self.state.draws,
            particles: &self.state.particles,
            particle_draws,
            audio: &self.state.audio,
            skin_transform: self.state.block(1002),
            particle_transform: self.state.block(1003),
            background: self.state.block(1004),
            projective: self.projective,
            touches: &self.touch_draws,
        }
    }
}
