use crate::data::{Archetype, Level, Result};

#[derive(Default, Clone)]
pub struct Timing {
    bpms: Vec<Section>,
    scales: Vec<Section>,
}

#[derive(Clone)]
struct Section {
    start: f64,
    value: f32,
    accumulated: f64,
}

impl Timing {
    // sonolus plays a level faster by scaling every bpm, so level time is real time
    pub fn new(level: &Level, archetypes: &[Archetype], ids: &[usize], speed: f32) -> Result<Self> {
        let mut bpm = Vec::new();
        let mut scale = Vec::new();
        for (entity, &id) in level.entities.iter().zip(ids) {
            let get = |name: &str| {
                entity
                    .data
                    .iter()
                    .find(|d| d.name == name)
                    .and_then(|d| d.value)
                    .or_else(|| {
                        archetypes[id]
                            .imports
                            .iter()
                            .find(|d| d.name == name)
                            .map(|d| d.def)
                    })
                    .ok_or_else(|| format!("{} needs {name}", entity.archetype))
            };
            match entity.archetype.as_str() {
                "#BPM_CHANGE" => {
                    let value = get("#BPM")?;
                    if value <= 0.0 {
                        return Err("A BPM change must have positive BPM".into());
                    }
                    bpm.push((get("#BEAT")?, value * speed));
                }
                "#TIMESCALE_CHANGE" => scale.push((get("#BEAT")?, get("#TIMESCALE")?)),
                _ => {}
            }
        }
        bpm.sort_by(|a, b| a.0.total_cmp(&b.0));
        scale.sort_by(|a, b| a.0.total_cmp(&b.0));
        let mut timing = Self::default();
        for (start, value) in bpm {
            let accumulated = timing.bpms.last().map_or(0.0, |last| {
                last.accumulated
                    + f64::from(start - last.start as f32) * 60.0 / f64::from(last.value)
            });
            timing.bpms.push(Section {
                start: f64::from(start),
                value,
                accumulated,
            });
        }
        for (beat, value) in scale {
            let start = timing.beat_time(beat);
            if !start.is_finite() {
                return Err("A time-scale change precedes the first BPM change".into());
            }
            let accumulated = timing.scales.last().map_or(start, |last| {
                last.accumulated + (start - last.start) * f64::from(last.value)
            });
            timing.scales.push(Section {
                start,
                value,
                accumulated,
            });
        }
        Ok(timing)
    }

    fn section(sections: &[Section], start: f64) -> Option<&Section> {
        let i = sections.partition_point(|entry| entry.start <= start);
        i.checked_sub(1).map(|i| &sections[i])
    }

    pub fn beat_time(&self, beat: f32) -> f64 {
        let Some(s) = Self::section(&self.bpms, f64::from(beat)) else {
            return f64::from(beat) / 0.0;
        };
        s.accumulated + f64::from(beat - s.start as f32) * 60.0 / f64::from(s.value)
    }

    pub fn bpm(&self, beat: f32) -> (f32, f32, f32) {
        Self::section(&self.bpms, beat.into()).map_or((0.0, 0.0, 0.0), |s| {
            (s.value, s.start as f32, s.accumulated as f32)
        })
    }

    pub fn scale(&self, time: f32) -> (f32, f32, f32, f32) {
        Self::section(&self.scales, time.into()).map_or((time, 1.0, 0.0, 0.0), |s| {
            let scaled = s.accumulated + (f64::from(time) - s.start) * f64::from(s.value);
            (scaled as f32, s.value, s.start as f32, s.accumulated as f32)
        })
    }
}
