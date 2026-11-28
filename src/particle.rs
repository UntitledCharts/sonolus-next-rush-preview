use crate::{
    data::{self, Result},
    math::{Ease, lerp},
    runtime::Particle,
};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, f32::consts::TAU};

const CORNERS: [&str; 8] = ["x1", "y1", "x2", "y2", "x3", "y3", "x4", "y4"];
const PROPERTIES: [&str; 6] = ["x", "y", "w", "h", "r", "a"];
const MAX_PARTICLES: usize = 8192;

#[derive(Default, Deserialize)]
#[serde(default)]
struct Data {
    effects: Vec<Effect>,
}

type Expression = HashMap<String, f32>;

#[derive(Deserialize)]
struct Effect {
    transform: Option<HashMap<String, Expression>>,
    groups: Vec<Group>,
}

#[derive(Deserialize)]
struct Group {
    count: usize,
    particles: Vec<Item>,
}

#[derive(Deserialize)]
struct Item {
    sprite: usize,
    color: Option<String>,
    start: f32,
    duration: f32,
    #[serde(flatten)]
    properties: HashMap<String, Property>,
}

#[derive(Deserialize)]
struct Property {
    from: Option<Expression>,
    to: Option<Expression>,
    ease: Option<String>,
}

struct Instance {
    handle: f32,
    effect: usize,
    quad: [f32; 8],
    duration: f32,
    looped: bool,
    particles: Vec<Animated>,
}

struct Animated {
    start: f32,
    duration: f32,
    sprite: usize,
    color: [f32; 4],
    from: [f32; 6],
    to: [f32; 6],
    ease: [Option<Ease>; 6],
}

#[derive(Serialize)]
pub struct ParticleDraw {
    pub sprite: usize,
    pub quad: [f32; 8],
    pub color: [f32; 3],
    pub alpha: f32,
}

pub struct ParticleSystem {
    data: Data,
    random: u32,
    instances: Vec<Instance>,
    draws: Vec<ParticleDraw>,
}

impl ParticleSystem {
    pub fn new(bytes: &[u8]) -> Result<Self> {
        let data = data::json(bytes, 32 * 1024 * 1024).map_err(|e| format!("ParticleData: {e}"))?;
        Ok(Self {
            data,
            random: 0x159badef,
            instances: Vec::new(),
            draws: Vec::new(),
        })
    }

    pub fn clear(&mut self) {
        self.instances.clear();
        self.draws.clear();
        self.random = 0x159badef;
    }

    pub fn frame(&mut self, time: f32, skip: bool, commands: &[Particle]) -> &[ParticleDraw] {
        if skip {
            self.instances.retain(|item| item.looped);
        }
        let mut count: usize = self.instances.iter().map(|item| item.particles.len()).sum();
        for command in commands {
            match command.op {
                "spawn" if count < MAX_PARTICLES && command.effect < self.data.effects.len() => {
                    let effect = &self.data.effects[command.effect];
                    let terms = Terms::new(command.quad, &mut self.random);
                    let quad = effect_quad(effect, terms);
                    let mut particles = Vec::new();
                    'groups: for group in &effect.groups {
                        if group.particles.is_empty() {
                            continue;
                        }
                        for _ in 0..group.count {
                            let terms = Terms::new([0.0; 8], &mut self.random);
                            for item in &group.particles {
                                let get = |i: usize| item.properties.get(PROPERTIES[i]);
                                particles.push(Animated {
                                    start: time + item.start * command.duration,
                                    duration: item.duration * command.duration,
                                    sprite: item.sprite,
                                    color: color(item.color.as_deref()),
                                    from: std::array::from_fn(|i| {
                                        terms.eval(get(i).and_then(|p| p.from.as_ref()))
                                    }),
                                    to: std::array::from_fn(|i| {
                                        terms.eval(get(i).and_then(|p| p.to.as_ref()))
                                    }),
                                    ease: std::array::from_fn(|i| {
                                        get(i)
                                            .and_then(|p| p.ease.as_deref())
                                            .and_then(Ease::particle)
                                    }),
                                });
                                count += 1;
                                if count >= MAX_PARTICLES {
                                    break 'groups;
                                }
                            }
                        }
                    }
                    if !particles.is_empty() {
                        self.instances.push(Instance {
                            handle: command.handle,
                            effect: command.effect,
                            quad,
                            duration: command.duration,
                            looped: command.looped,
                            particles,
                        });
                    }
                }
                "move" => {
                    let terms = Terms::new(command.quad, &mut self.random);
                    for item in self
                        .instances
                        .iter_mut()
                        .filter(|item| item.handle == command.handle)
                    {
                        item.quad = effect_quad(&self.data.effects[item.effect], terms);
                    }
                }
                "destroy" => self.instances.retain(|item| item.handle != command.handle),
                _ => {}
            }
        }

        for instance in &mut self.instances {
            if !instance.looped {
                instance.particles.retain(|p| time < p.start + p.duration);
            }
        }
        self.instances.retain(|item| !item.particles.is_empty());
        self.draws.clear();
        for instance in &self.instances {
            for p in &instance.particles {
                let mut elapsed = time - p.start;
                if elapsed < 0.0 || p.duration <= 0.0 {
                    continue;
                }
                if instance.looped {
                    elapsed %= instance.duration;
                }
                let t = elapsed / p.duration;
                if t >= 1.0 {
                    continue;
                }
                let [x, y, w, h, rotation, alpha] = std::array::from_fn(|i| {
                    lerp(p.from[i], p.to[i], p.ease[i].map_or(t, |e| e.at(t)))
                });
                if alpha <= 0.0 {
                    continue;
                }
                let (sin, cos) = rotation.sin_cos();
                let mut quad = [0.0; 8];
                for (i, (dx, dy)) in [(-w, -h), (-w, h), (w, h), (w, -h)].into_iter().enumerate() {
                    let u = (x + dx * cos - dy * sin + 1.0) * 0.5;
                    let v = (y + dy * cos + dx * sin + 1.0) * 0.5;
                    for axis in 0..2 {
                        let q = instance.quad;
                        quad[2 * i + axis] = lerp(
                            lerp(q[axis], q[axis + 2], v),
                            lerp(q[axis + 6], q[axis + 4], v),
                            u,
                        );
                    }
                }
                self.draws.push(ParticleDraw {
                    sprite: p.sprite,
                    quad,
                    color: [p.color[0], p.color[1], p.color[2]],
                    alpha: (alpha * p.color[3]).min(1.0),
                });
            }
        }
        &self.draws
    }
}

fn color(value: Option<&str>) -> [f32; 4] {
    let mut rgba = [1.0; 4];
    let Some(hex) = value
        .and_then(|s| s.strip_prefix('#'))
        .filter(|s| s.is_ascii())
    else {
        return rgba;
    };
    let stride = match hex.len() {
        3 | 4 => 1,
        6 | 8 => 2,
        _ => return rgba,
    };
    for (i, channel) in rgba.iter_mut().enumerate().take(hex.len() / stride) {
        let bytes = &hex[i * stride..(i + 1) * stride];
        if let Ok(value) = u8::from_str_radix(bytes, 16) {
            *channel = f32::from(value) / if stride == 1 { 15.0 } else { 255.0 };
        }
    }
    rgba
}

#[derive(Clone, Copy)]
struct Terms {
    quad: [f32; 8],
    random: [[f32; 3]; 8],
}

impl Terms {
    fn new(quad: [f32; 8], seed: &mut u32) -> Self {
        let random = std::array::from_fn(|_| {
            *seed ^= *seed << 13;
            *seed ^= *seed >> 17;
            *seed ^= *seed << 5;
            let value = (*seed >> 9) as f32 / 8_388_608.0;
            let (sin, cos) = (value * TAU).sin_cos();
            [value, sin, cos]
        });
        Self { quad, random }
    }

    fn eval(self, expression: Option<&Expression>) -> f32 {
        let Some(expression) = expression else {
            return 0.0;
        };
        let get = |name| expression.get(name).copied().unwrap_or(0.0);
        let mut value = get("c");
        for (i, name) in CORNERS.into_iter().enumerate() {
            value += get(name) * self.quad[i];
        }
        for (i, [r, sin, cos]) in self.random.into_iter().enumerate() {
            const R: [&str; 8] = ["r1", "r2", "r3", "r4", "r5", "r6", "r7", "r8"];
            const SIN: [&str; 8] = [
                "sinr1", "sinr2", "sinr3", "sinr4", "sinr5", "sinr6", "sinr7", "sinr8",
            ];
            const COS: [&str; 8] = [
                "cosr1", "cosr2", "cosr3", "cosr4", "cosr5", "cosr6", "cosr7", "cosr8",
            ];
            value += get(R[i]) * r + get(SIN[i]) * sin + get(COS[i]) * cos;
        }
        value
    }
}

fn effect_quad(effect: &Effect, terms: Terms) -> [f32; 8] {
    effect.transform.as_ref().map_or(terms.quad, |transform| {
        std::array::from_fn(|i| terms.eval(transform.get(CORNERS[i])))
    })
}
