use std::f32::consts::{FRAC_PI_2, TAU};

pub fn lerp(a: f32, b: f32, t: f32) -> f32 {
    a + (b - a) * t
}

pub fn clamp(value: f32, min: f32, max: f32) -> f32 {
    value.max(min).min(max)
}

#[derive(Clone, Copy)]
pub struct Ease {
    direction: u8,
    curve: u8,
}

impl Ease {
    pub fn parse(s: &str) -> Option<Self> {
        let s = s.strip_prefix("Ease")?;
        let (direction, name) = ["InOut", "OutIn", "In", "Out"]
            .iter()
            .enumerate()
            .find_map(|(i, prefix)| s.strip_prefix(prefix).map(|name| (i as u8, name)))?;
        let curve = [
            "Sine", "Quad", "Cubic", "Quart", "Quint", "Expo", "Circ", "Back", "Elastic",
        ]
        .iter()
        .position(|&curve| curve == name)? as u8;
        Some(Self { direction, curve })
    }

    pub fn at(self, t: f32) -> f32 {
        let input = |t: f32| match self.curve {
            0 => 1.0 - (t * FRAC_PI_2).cos(),
            1..=4 => t.powi(i32::from(self.curve) + 1),
            5 if t == 0.0 => 0.0,
            5 => 2.0_f32.powf(10.0 * (t - 1.0)),
            6 => 1.0 - (1.0 - t * t).sqrt(),
            7 => (2.70158 * t - 1.70158) * t * t,
            _ if t == 0.0 || t == 1.0 => t,
            _ => -2.0_f32.powf(10.0 * (t - 1.0)) * ((10.0 * t - 10.75) * (TAU / 3.0)).sin(),
        };
        let output = |t| 1.0 - input(1.0 - t);
        match self.direction {
            0 if self.curve == 0 => (1.0 - (t * std::f32::consts::PI).cos()) * 0.5,
            0 if self.curve == 7 => {
                let t = t * 2.0;
                let c = 1.70158 * 1.525;
                if t < 1.0 {
                    t * t * ((c + 1.0) * t - c) * 0.5
                } else {
                    let x = t - 2.0;
                    (x * x * ((c + 1.0) * x + c) + 2.0) * 0.5
                }
            }
            0 if self.curve == 8 && t > 0.0 && t < 1.0 => {
                let x = 20.0 * t - 10.0;
                let wave = ((20.0 * t - 11.125) * (TAU / 4.5)).sin() * 0.5;
                if t < 0.5 {
                    -2.0_f32.powf(x) * wave
                } else {
                    2.0_f32.powf(-x) * wave + 1.0
                }
            }
            0 if t < 0.5 => input(t * 2.0) * 0.5,
            0 => 0.5 + output(t * 2.0 - 1.0) * 0.5,
            1 if t < 0.5 => output(t * 2.0) * 0.5,
            1 => 0.5 + input(t * 2.0 - 1.0) * 0.5,
            2 => input(t),
            _ => output(t),
        }
    }
}

impl Ease {
    pub fn particle(name: &str) -> Option<Self> {
        let mut chars = name.chars();
        let first = chars.next()?;
        let mut op = String::from("Ease");
        op.extend(first.to_uppercase());
        op.push_str(chars.as_str());
        Self::parse(&op)
    }
}
