use crate::{
    data::{self, Configuration, Level, Result},
    touch::{EncodedTouches, Touches},
};
use serde::Deserialize;
use std::{
    collections::HashMap,
    io::{Cursor, Read},
};

const MAX_REPLAY: usize = 160 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplayData {
    duration: f32,
    input_offset: f32,
    entities: Vec<ReplayEntity>,
    inputs: ReplayInputs,
    #[serde(default)]
    streams: Vec<EncodedStream>,
    touches: Option<EncodedTouches>,
    play_area: Option<PlayArea>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct PlayArea {
    width: f32,
    height: f32,
}

#[derive(Deserialize)]
struct ReplayEntity {
    data: Vec<ReplayDatum>,
}

#[derive(Deserialize)]
struct ReplayDatum {
    name: String,
    value: f32,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ReplayInputs {
    entity_index: Vec<i64>,
    judgment: Vec<f32>,
    accuracy: Vec<f32>,
}

#[derive(Deserialize)]
struct EncodedStream {
    id: i32,
    keys: Vec<f64>,
    values: Vec<f64>,
}

pub struct ReplaySource<'a> {
    pub data: &'a [u8],
    pub configuration: &'a [u8],
    pub name: Option<&'a str>,
}

pub(crate) struct Replay {
    pub aspect: Option<f32>,
    pub duration: f32,
    pub input_offset: f32,
    pub streams: HashMap<i32, Stream>,
    pub touches: Option<Touches>,
    entities: Vec<ReplayEntity>,
    inputs: HashMap<usize, (f32, f32)>,
}

impl Replay {
    pub fn read(bytes: &[u8], count: usize) -> Result<Self> {
        let replay: ReplayData = data::json(bytes, MAX_REPLAY)?;
        if replay.entities.len() != count {
            return Err("Replay entity count does not match the level".into());
        }
        if !replay.duration.is_finite() || replay.duration <= 0.0 {
            return Err("Replay duration must be finite and positive".into());
        }
        let ReplayInputs {
            entity_index,
            judgment,
            accuracy,
        } = replay.inputs;
        if entity_index.len() != judgment.len() || judgment.len() != accuracy.len() {
            return Err("Replay input arrays have different lengths".into());
        }
        let mut index = 0_i64;
        let mut inputs = HashMap::with_capacity(entity_index.len());
        for ((delta, judgment), accuracy) in entity_index.into_iter().zip(judgment).zip(accuracy) {
            index = index
                .checked_add(delta)
                .filter(|&index| index >= 0 && (index as u64) < count as u64)
                .ok_or("Replay input index is outside the level")?;
            inputs.insert(index as usize, (judgment, accuracy));
        }
        let mut streams = HashMap::with_capacity(replay.streams.len());
        for stream in replay.streams {
            let id = stream.id;
            if streams.insert(id, Stream::decode(stream)?).is_some() {
                return Err(format!("Duplicate replay stream {id}"));
            }
        }
        let area = replay.play_area.filter(|area| {
            let aspect = area.width / area.height;
            area.height > 0.0 && aspect.is_finite() && aspect > 0.0
        });
        let aspect = area.as_ref().map(|area| area.width / area.height);
        let touches = replay
            .touches
            .zip(area)
            .and_then(|(touches, area)| Touches::decode(touches, area.height, replay.input_offset))
            .filter(|touches| !touches.is_empty());
        Ok(Self {
            aspect,
            duration: replay.duration,
            input_offset: replay.input_offset,
            streams,
            touches,
            entities: replay.entities,
            inputs,
        })
    }

    pub fn import(&self, index: usize, name: &str) -> Option<f32> {
        match name {
            "#JUDGMENT" => self.inputs.get(&index).map(|input| input.0),
            "#ACCURACY" => self.inputs.get(&index).map(|input| input.1),
            _ => self.entities[index]
                .data
                .iter()
                .find(|datum| datum.name == name)
                .map(|datum| datum.value),
        }
    }
}

pub(crate) struct Stream(Vec<(f32, f32)>);

impl Stream {
    fn decode(stream: EncodedStream) -> Result<Self> {
        if stream.keys.len() != stream.values.len() {
            return Err(format!(
                "Replay stream {} has unequal key and value counts",
                stream.id
            ));
        }
        let (mut key, mut value) = (0.0, 0.0);
        let mut entries: Vec<(f32, f32)> = Vec::with_capacity(stream.keys.len());
        for (i, (dk, dv)) in stream.keys.into_iter().zip(stream.values).enumerate() {
            key += dk;
            value += dv;
            let entry = (key as f32, value as f32);
            if !entry.0.is_finite() || !entry.1.is_finite() || (i > 0 && dk < 0.0) {
                return Err(format!(
                    "Invalid key or value in replay stream {}",
                    stream.id
                ));
            }
            if let Some(last) = entries.last_mut().filter(|last| last.0 == entry.0) {
                *last = entry;
            } else {
                entries.push(entry);
            }
        }
        Ok(Self(entries))
    }

    pub fn previous(&self, key: f32) -> f32 {
        let index = self.0.partition_point(|&(at, _)| at < key);
        index.checked_sub(1).map_or(key, |i| self.0[i].0)
    }

    pub fn next(&self, key: f32) -> f32 {
        let index = self.0.partition_point(|&(at, _)| at <= key);
        self.0.get(index).map_or(key, |entry| entry.0)
    }

    pub fn has(&self, key: f32) -> bool {
        let index = self.0.partition_point(|&(at, _)| at < key);
        self.0.get(index).is_some_and(|entry| entry.0 == key)
    }

    pub fn value(&self, key: f32) -> f32 {
        if key.is_nan() {
            return 0.0;
        }
        let index = self.0.partition_point(|&(at, _)| at < key);
        let before = index.checked_sub(1).map(|i| self.0[i]);
        match (before, self.0.get(index)) {
            (Some((t0, v0)), Some(&(t1, v1))) if key != t1 => {
                let weight = (f64::from(key) - f64::from(t0)) / (f64::from(t1) - f64::from(t0));
                (f64::from(v0) + (f64::from(v1) - f64::from(v0)) * weight) as f32
            }
            (_, Some(&(_, value))) | (Some((_, value)), None) => value,
            (None, None) => 0.0,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReplayConfiguration {
    options: Vec<f32>,
    option_names: Option<Vec<String>>,
}

impl ReplayConfiguration {
    pub fn read(bytes: &[u8]) -> Result<Self> {
        data::json(bytes, MAX_REPLAY).map_err(|e| format!("ReplayConfiguration: {e}"))
    }

    pub fn options(self, engine: &Configuration) -> HashMap<String, f32> {
        if let Some(names) = self
            .option_names
            .as_ref()
            .or(engine.replay_fallback_option_names.as_ref())
        {
            return names.iter().cloned().zip(self.options).collect();
        }
        engine
            .options
            .iter()
            .map(|option| option.name.clone())
            .zip(self.options)
            .collect()
    }
}

#[derive(Deserialize)]
struct ReplayList {
    items: Vec<ReplayItem>,
}

#[derive(Deserialize)]
struct ReplayItem {
    name: String,
    data: ArchiveResource,
    configuration: Option<ArchiveResource>,
    level: ReplayLevel,
}

#[derive(Deserialize)]
struct ReplayLevel {
    data: ArchiveResource,
}

#[derive(Deserialize)]
struct ArchiveResource {
    url: String,
}

pub(crate) struct ReplayArchive {
    pub data: Vec<u8>,
    pub configuration: Option<Vec<u8>>,
}

impl ReplayArchive {
    pub fn read(
        bytes: &[u8],
        name: Option<&str>,
        level_bytes: &[u8],
        level: &Level,
    ) -> Result<Self> {
        let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|e| e.to_string())?;
        let mut entry = |path: &str| -> Result<Vec<u8>> {
            let path = path.trim_start_matches('/');
            let file = zip.by_name(path).map_err(|e| format!("{path}: {e}"))?;
            let mut data = Vec::new();
            file.take(MAX_REPLAY as u64 + 1)
                .read_to_end(&mut data)
                .map_err(|e| e.to_string())?;
            if data.len() > MAX_REPLAY {
                return Err(format!("{path} exceeds its decoded size limit"));
            }
            Ok(data)
        };
        let list: ReplayList = data::json(&entry("sonolus/replays/list")?, MAX_REPLAY)?;
        let item = match (name, list.items.as_slice()) {
            (Some(name), items) => items
                .iter()
                .find(|item| item.name == name)
                .ok_or("Replay name was not found in the collection")?,
            (None, [item]) => item,
            (None, []) => return Err("The collection has no replays".into()),
            (None, _) => {
                return Err(
                    "The collection contains multiple replays. Specify a replay name".into(),
                );
            }
        };
        let archived_level = entry(&item.level.data.url)?;
        if archived_level != level_bytes
            && &data::json::<Level>(&archived_level, MAX_REPLAY)? != level
        {
            return Err("The collection replay belongs to a different level".into());
        }
        Ok(Self {
            data: entry(&item.data.url)?,
            configuration: item
                .configuration
                .as_ref()
                .filter(|resource| !resource.url.is_empty())
                .map(|resource| entry(&resource.url))
                .transpose()?,
        })
    }
}
