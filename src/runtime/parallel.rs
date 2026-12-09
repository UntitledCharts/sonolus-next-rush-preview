//! Parallel updates shared out between runtimes that hold the same chart, each in its own worker.
//!
//! Every runtime works out each frame in full, except the parallel updates: the active entities with one are
//! dealt out in turn, and each runtime runs its own share of them. The runtimes then hand each other what their
//! share did, which is all a parallel update can change: its own entity's memory, the entities it spawned and
//! the draws, sounds and particles it sent. One runtime puts every share's output together into the frame, in
//! the order a single runtime would have made it, while the others only take in the changes to stay in step.
//!
//! Only handles and random numbers come out unlike a single runtime's: each share takes handles of its own and
//! random numbers from a stream of its own, as parallel updates in Sonolus have no order either.

use super::{Audio, Draw, Frame, MAX_ENTITIES, PARTICLE_HANDLES, Particle, Phase, Result, Runtime};

// what draws, sounds and particles are, by their place in these lists
const EDGES: [&str; 7] = ["", "B", "BT", "L", "LR", "R", "T"];
const SOUNDS: [&str; 3] = ["play", "loop", "stop"];
const PARTICLES: [&str; 3] = ["spawn", "move", "destroy"];
const MAX_DRAWS: usize = 65_536;
const MAX_PARTICLES: usize = 8192;
// blocks a parallel update can write to: its entity's memory and its row of level entity memory
const ENTITY_MEMORY: u32 = 0;
const LEVEL_MEMORY: u32 = 4;

/// The share of the parallel updates a runtime is running, and the handles it took.
#[derive(Clone, Copy)]
pub(super) struct Slicing {
    pub index: u32,
    pub count: u32,
    pub audio_base: u32,
    pub particle_base: u32,
    pub audio_allocs: u32,
    pub particle_allocs: u32,
}

/// What one share of the parallel updates did.
#[derive(Default)]
struct Share {
    index: u32,
    random: u32,
    audio_allocs: u32,
    particle_allocs: u32,
    // entity, block, offset and value of each memory cell that changed
    writes: Vec<(u32, u32, u32, f32)>,
    // the entity that spawned each, its archetype and memory
    pending: Vec<(usize, usize, Vec<f32>)>,
    draws: Vec<Draw>,
    audio: Vec<Audio>,
    particles: Vec<Particle>,
}

/// A frame whose parallel updates wait for the other shares.
pub(super) struct ShareFrame {
    time: f32,
    skip: bool,
    // how much the frame had before the parallel updates
    draws: usize,
    audio: usize,
    particles: usize,
    pending: usize,
    audio_handle: u32,
    particle_handle: u32,
    random: u32,
    own: Share,
}

// the random numbers of a share: the first share goes on from where they were, the others from streams of
// their own
pub(super) fn random_stream(state: u32, index: u32) -> u32 {
    let mixed = state ^ index.wrapping_mul(0x9e37_79b9);
    if mixed == 0 { 0x8914_3a9d } else { mixed }
}

impl Runtime {
    /// Runs share `index` of `count` of the parallel updates from now on, or all of them where `count` is 1.
    pub fn set_parallel(&mut self, index: u32, count: u32) -> Result<()> {
        if count == 0 || index >= count || count > 64 {
            return Err("Invalid parallel share".into());
        }
        self.share = (count > 1).then_some((index, count));
        self.share_frame = None;
        Ok(())
    }

    /// Works out the frame at `time` with this runtime's share of the parallel updates, and returns what the
    /// share did for the other runtimes. `merge_shares` then completes it.
    pub fn frame_share(&mut self, time: f32, seek: bool) -> Result<Vec<u8>> {
        if self.share.is_none() {
            return Err("The runtime has no parallel share".into());
        }
        self.share_frame = None;
        self.frame_start(time, seek, true)?;
        let mut out = Vec::new();
        if let Some(frame) = &self.share_frame {
            encode(&frame.own, &mut out);
        }
        Ok(out)
    }

    /// Takes in the other shares of the frame `frame_share` started, from `shares`, one after another as they
    /// returned them. With `finish`, puts the frame together and returns it.
    pub fn merge_shares(&mut self, shares: &[u8], finish: bool) -> Result<Option<Frame<'_>>> {
        let frame = self
            .share_frame
            .take()
            .ok_or("No frame is waiting for its parallel updates")?;
        let mut others = Vec::new();
        let mut at = 0;
        while at < shares.len() {
            others.push(decode(shares, &mut at, self.archetypes.len())?);
        }
        let count = self.share.map_or(1, |(_, count)| count);
        if others
            .iter()
            .any(|share| share.index >= count || share.index == frame.own.index)
        {
            return Err("A parallel share does not belong to this frame".into());
        }
        let state = &mut self.state;
        for share in &others {
            for &(entity, block, offset, value) in &share.writes {
                let entity = entity as usize;
                let Some(memory) = (match block {
                    ENTITY_MEMORY => state
                        .entities
                        .get_mut(entity)
                        .map(|e| e.memory.as_mut_slice()),
                    _ => {
                        let row = &mut state.arrays[LEVEL_MEMORY as usize];
                        let start = entity * row.stride;
                        row.values.get_mut(start..start + row.stride)
                    }
                }) else {
                    continue;
                };
                if let Some(cell) = memory.get_mut(offset as usize) {
                    *cell = value;
                }
            }
        }
        let mut shares = others;
        shares.push(frame.own);
        shares.sort_by_key(|share| share.index);
        // spawns in the order the entities that spawned them would have run in
        let mut pending: Vec<_> = shares
            .iter_mut()
            .flat_map(|share| share.pending.drain(..))
            .collect();
        pending.sort_by_key(|&(entity, _, _)| entity);
        state.pending.truncate(frame.pending);
        for (_, archetype, memory) in pending {
            if state.entities.len() + state.pending.len() < MAX_ENTITIES {
                state.pending.push((archetype, memory));
            }
        }
        let audio_allocs = shares
            .iter()
            .map(|share| share.audio_allocs)
            .max()
            .unwrap_or(0);
        let particle_allocs = shares
            .iter()
            .map(|share| u64::from(share.particle_allocs))
            .max()
            .unwrap_or(0);
        state.audio_handle = frame.audio_handle + count * audio_allocs;
        if particle_allocs > 0 {
            let taken = u64::from(frame.particle_handle) + u64::from(count) * particle_allocs - 1;
            state.particle_handle = (taken % PARTICLE_HANDLES + 1) as u32;
        }
        let mut random = 0;
        for share in &shares {
            random ^= share.random.rotate_left(share.index);
        }
        state.random_state = if random == 0 { frame.random } else { random };
        if !finish {
            return Ok(None);
        }
        state.draws.truncate(frame.draws);
        state.audio.truncate(frame.audio);
        state.particles.truncate(frame.particles);
        let mut audio = Vec::new();
        let mut particles = Vec::new();
        for share in &mut shares {
            state.draws.append(&mut share.draws);
            audio.append(&mut share.audio);
            particles.append(&mut share.particles);
        }
        state.draws.truncate(MAX_DRAWS);
        // sounds and particles in the order of the entities that sent them, as each share sent its own in order
        audio.sort_by_key(|sound| sound.entity);
        particles.sort_by_key(|particle| particle.entity);
        state.audio.append(&mut audio);
        state.particles.append(&mut particles);
        state.particles.truncate(MAX_PARTICLES);
        Ok(Some(self.frame_finish(frame.time, frame.skip)))
    }

    // runs this runtime's share of the parallel updates of the active entities, and keeps what it did
    pub(super) fn run_share(&mut self, active: &[usize], time: f32, skip: bool) -> Result<()> {
        let (index, count) = self.share.ok_or("The runtime has no parallel share")?;
        let entries: Vec<_> = active
            .iter()
            .filter_map(|&i| {
                Some((
                    i,
                    Phase::Parallel.callback(&self.archetypes[self.state.entities[i].archetype])?,
                ))
            })
            .collect();
        let state = &mut self.state;
        let mut frame = ShareFrame {
            time,
            skip,
            draws: state.draws.len(),
            audio: state.audio.len(),
            particles: state.particles.len(),
            pending: state.pending.len(),
            audio_handle: state.audio_handle,
            particle_handle: state.particle_handle,
            random: state.random_state,
            own: Share {
                index,
                ..Share::default()
            },
        };
        state.slicing = Some(Slicing {
            index,
            count,
            audio_base: state.audio_handle,
            particle_base: state.particle_handle,
            audio_allocs: 0,
            particle_allocs: 0,
        });
        state.random_state = random_stream(state.random_state, index);
        let mut memory = Vec::new();
        let mut row = Vec::new();
        let result: Result<()> = (|| {
            for (j, (entity, callback)) in entries.into_iter().enumerate() {
                if j % count as usize != index as usize {
                    continue;
                }
                let level = self.state.entities[entity].level;
                memory.clone_from(&self.state.entities[entity].memory);
                let levels = &self.state.arrays[LEVEL_MEMORY as usize];
                row.clear();
                if level {
                    row.extend_from_slice(
                        &levels.values[entity * levels.stride..(entity + 1) * levels.stride],
                    );
                }
                let spawned = self.state.pending.len();
                self.run(Phase::Parallel, Some(entity), callback.index)?;
                let own = &mut frame.own;
                for (offset, (&before, &after)) in memory
                    .iter()
                    .zip(&self.state.entities[entity].memory)
                    .enumerate()
                {
                    if before.to_bits() != after.to_bits() {
                        own.writes
                            .push((entity as u32, ENTITY_MEMORY, offset as u32, after));
                    }
                }
                if level {
                    let levels = &self.state.arrays[LEVEL_MEMORY as usize];
                    let now = &levels.values[entity * levels.stride..(entity + 1) * levels.stride];
                    for (offset, (&before, &after)) in row.iter().zip(now).enumerate() {
                        if before.to_bits() != after.to_bits() {
                            own.writes
                                .push((entity as u32, LEVEL_MEMORY, offset as u32, after));
                        }
                    }
                }
                for (archetype, memory) in &self.state.pending[spawned..] {
                    own.pending.push((entity, *archetype, memory.clone()));
                }
            }
            Ok(())
        })();
        let slicing = self.state.slicing.take();
        result?;
        let state = &mut self.state;
        let own = &mut frame.own;
        if let Some(slicing) = slicing {
            own.audio_allocs = slicing.audio_allocs;
            own.particle_allocs = slicing.particle_allocs;
        }
        own.random = state.random_state;
        own.draws = state.draws[frame.draws..].to_vec();
        own.audio = state.audio[frame.audio..].to_vec();
        own.particles = state.particles[frame.particles..].to_vec();
        self.share_frame = Some(frame);
        Ok(())
    }
}

fn put(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn put_f32(out: &mut Vec<u8>, value: f32) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn put_all(out: &mut Vec<u8>, values: &[f32]) {
    for &value in values {
        put_f32(out, value);
    }
}

// a share is what it changed, then what it sent, each after its length in bytes, so a runtime that does not
// draw the frame can be handed the first part alone
fn encode(share: &Share, out: &mut Vec<u8>) {
    let start = out.len();
    put(out, 0);
    put(out, share.index);
    put(out, share.random);
    put(out, share.audio_allocs);
    put(out, share.particle_allocs);
    put(out, share.writes.len() as u32);
    for &(entity, block, offset, value) in &share.writes {
        put(out, entity);
        put(out, block);
        put(out, offset);
        put_f32(out, value);
    }
    put(out, share.pending.len() as u32);
    for (entity, archetype, memory) in &share.pending {
        put(out, *entity as u32);
        put(out, *archetype as u32);
        put(out, memory.len() as u32);
        put_all(out, memory);
    }
    let length = (out.len() - start - 4) as u32;
    out[start..start + 4].copy_from_slice(&length.to_le_bytes());
    let start = out.len();
    put(out, 0);
    put(out, share.draws.len() as u32);
    for draw in &share.draws {
        put(out, draw.sprite as u32);
        put_all(out, &draw.quad);
        put_all(out, &draw.z);
        put_f32(out, draw.alpha);
        match draw.curve {
            Some((edge, segments, control)) => {
                put(
                    out,
                    EDGES.iter().position(|&e| e == edge).unwrap_or(0) as u32,
                );
                put(out, u32::from(segments));
                put_all(out, &control);
            }
            None => put(out, 0),
        }
        put(out, draw.entity as u32);
    }
    put(out, share.audio.len() as u32);
    for sound in &share.audio {
        put(
            out,
            SOUNDS.iter().position(|&op| op == sound.op).unwrap_or(0) as u32,
        );
        put(out, sound.clip as u32);
        put_all(out, &[sound.time, sound.distance, sound.handle]);
        put(out, sound.entity as u32);
    }
    put(out, share.particles.len() as u32);
    for particle in &share.particles {
        put(
            out,
            PARTICLES
                .iter()
                .position(|&op| op == particle.op)
                .unwrap_or(0) as u32,
        );
        put(out, particle.effect as u32);
        put_f32(out, particle.handle);
        put_all(out, &particle.quad);
        put_f32(out, particle.duration);
        put(out, u32::from(particle.looped));
        put(out, particle.entity as u32);
    }
    let length = (out.len() - start - 4) as u32;
    out[start..start + 4].copy_from_slice(&length.to_le_bytes());
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: &'a mut usize,
}

impl Reader<'_> {
    fn u32(&mut self) -> Result<u32> {
        let end = *self.at + 4;
        let bytes = self
            .bytes
            .get(*self.at..end)
            .ok_or("A parallel share is cut short")?;
        *self.at = end;
        Ok(u32::from_le_bytes(bytes.try_into().unwrap()))
    }

    fn f32(&mut self) -> Result<f32> {
        self.u32().map(f32::from_bits)
    }

    fn array<const N: usize>(&mut self) -> Result<[f32; N]> {
        let mut values = [0.0; N];
        for value in &mut values {
            *value = self.f32()?;
        }
        Ok(values)
    }

    // a count of items of at least `size` bytes each, no more than are left
    fn count(&mut self, size: usize) -> Result<usize> {
        let count = self.u32()? as usize;
        if count.saturating_mul(size) > self.bytes.len() - *self.at {
            return Err("A parallel share is cut short".into());
        }
        Ok(count)
    }

    fn pick(&mut self, names: &[&'static str]) -> Result<&'static str> {
        names
            .get(self.u32()? as usize)
            .copied()
            .ok_or_else(|| "A parallel share has an unknown operation".into())
    }
}

// a part of a share: its length, then what is in it
fn part<'a>(bytes: &'a [u8], at: &mut usize) -> Result<&'a [u8]> {
    let mut read = Reader { bytes, at };
    let length = read.count(1)?;
    let part = &bytes[*at..*at + length];
    *at += length;
    Ok(part)
}

fn decode(bytes: &[u8], at: &mut usize, archetypes: usize) -> Result<Share> {
    let changes = part(bytes, at)?;
    let sent = part(bytes, at)?;
    let mut position = 0;
    let mut read = Reader {
        bytes: changes,
        at: &mut position,
    };
    let mut share = Share {
        index: read.u32()?,
        random: read.u32()?,
        audio_allocs: read.u32()?,
        particle_allocs: read.u32()?,
        ..Share::default()
    };
    for _ in 0..read.count(16)? {
        share
            .writes
            .push((read.u32()?, read.u32()?, read.u32()?, read.f32()?));
    }
    for _ in 0..read.count(12)? {
        let entity = read.u32()? as usize;
        let archetype = read.u32()? as usize;
        if archetype >= archetypes {
            return Err("A parallel share spawns an unknown archetype".into());
        }
        let length = read.count(4)?;
        let mut memory = Vec::with_capacity(length);
        for _ in 0..length {
            memory.push(read.f32()?);
        }
        share.pending.push((entity, archetype, memory));
    }
    if sent.is_empty() {
        return Ok(share);
    }
    let mut position = 0;
    let mut read = Reader {
        bytes: sent,
        at: &mut position,
    };
    for _ in 0..read.count(64)? {
        let sprite = read.u32()? as usize;
        let quad = read.array::<8>()?;
        let z = read.array::<4>()?;
        let alpha = read.f32()?;
        let edge = read.pick(&EDGES)?;
        let curve = if edge.is_empty() {
            None
        } else {
            Some((edge, read.u32()? as u16, read.array::<4>()?))
        };
        let entity = read.u32()? as usize;
        share.draws.push(Draw {
            sprite,
            quad,
            z,
            alpha,
            curve,
            entity,
        });
    }
    for _ in 0..read.count(24)? {
        let op = read.pick(&SOUNDS)?;
        let clip = read.u32()? as usize;
        let [time, distance, handle] = read.array::<3>()?;
        let entity = read.u32()? as usize;
        share.audio.push(Audio {
            op,
            clip,
            time,
            distance,
            handle,
            entity,
        });
    }
    for _ in 0..read.count(56)? {
        let op = read.pick(&PARTICLES)?;
        let effect = read.u32()? as usize;
        let handle = read.f32()?;
        let quad = read.array::<8>()?;
        let duration = read.f32()?;
        let looped = read.u32()? != 0;
        let entity = read.u32()? as usize;
        share.particles.push(Particle {
            op,
            effect,
            handle,
            quad,
            duration,
            looped,
            entity,
        });
    }
    Ok(share)
}
