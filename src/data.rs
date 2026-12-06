use flate2::read::GzDecoder;
use serde::{
    Deserialize, Deserializer,
    de::{self, DeserializeOwned, IgnoredAny, MapAccess, Visitor},
};
use std::{collections::HashMap, fmt, io::Read};

pub type Result<T> = std::result::Result<T, String>;

pub fn unpack(bytes: &[u8], limit: usize) -> Result<Vec<u8>> {
    if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut plain = Vec::new();
        GzDecoder::new(bytes)
            .take(limit as u64 + 1)
            .read_to_end(&mut plain)
            .map_err(|e| e.to_string())?;
        if plain.len() <= limit {
            return Ok(plain);
        }
    } else if bytes.len() <= limit {
        return Ok(bytes.to_vec());
    }
    Err("Resource exceeds its decoded size limit".into())
}

pub fn json<T: DeserializeOwned>(bytes: &[u8], limit: usize) -> Result<T> {
    if bytes.starts_with(&[0x1f, 0x8b]) {
        serde_json::from_slice(&unpack(bytes, limit)?)
    } else if bytes.len() <= limit {
        serde_json::from_slice(bytes)
    } else {
        return Err("JSON exceeds its decoded size limit".into());
    }
    .map_err(|e| e.to_string())
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Options {
    pub aspect: Option<f32>,
    pub audio_offset: f32,
    pub input_offset: f32,
    pub options: HashMap<String, f32>,
    pub skin: Vec<String>,
    pub effect: Vec<String>,
    pub particle: Vec<String>,
    pub duration: Option<f32>,
    // Play a replay with these options instead of its recorded ones, apart from its speed.
    pub override_replay: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Watch {
    pub nodes: Vec<RawNode>,
    pub archetypes: Vec<Archetype>,
    pub update_spawn: usize,
    pub entity_data_length: Option<usize>,
    pub entity_shared_memory_length: Option<usize>,
    pub entity_memory_length: Option<usize>,
    pub skin: Skin,
    pub effect: Effect,
    pub particle: Particle,
    // Only the bucket count is used.
    #[serde(default)]
    pub buckets: Vec<IgnoredAny>,
}

pub enum RawNode {
    Value { value: f32 },
    Call { func: String, args: Vec<usize> },
}

// Watch data holds many nodes, so read each one in a single pass. An untagged enum would
// buffer every node and then try each variant against the buffer.
impl<'de> Deserialize<'de> for RawNode {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> std::result::Result<Self, D::Error> {
        enum Key {
            Value,
            Func,
            Args,
            Other,
        }

        impl<'de> Deserialize<'de> for Key {
            fn deserialize<D: Deserializer<'de>>(
                deserializer: D,
            ) -> std::result::Result<Self, D::Error> {
                struct KeyVisitor;

                impl Visitor<'_> for KeyVisitor {
                    type Value = Key;

                    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                        f.write_str("a Watch node field")
                    }

                    fn visit_str<E: de::Error>(self, key: &str) -> std::result::Result<Key, E> {
                        Ok(match key {
                            "value" => Key::Value,
                            "func" => Key::Func,
                            "args" => Key::Args,
                            _ => Key::Other,
                        })
                    }
                }

                deserializer.deserialize_identifier(KeyVisitor)
            }
        }

        struct NodeVisitor;

        impl<'de> Visitor<'de> for NodeVisitor {
            type Value = RawNode;

            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("a Watch node")
            }

            fn visit_map<A: MapAccess<'de>>(
                self,
                mut map: A,
            ) -> std::result::Result<RawNode, A::Error> {
                let (mut value, mut func, mut args) = (None, None, None);
                while let Some(key) = map.next_key()? {
                    match key {
                        Key::Value => value = Some(map.next_value()?),
                        Key::Func => func = Some(map.next_value()?),
                        Key::Args => args = Some(map.next_value()?),
                        Key::Other => {
                            map.next_value::<IgnoredAny>()?;
                        }
                    }
                }
                match (value, func, args) {
                    (Some(value), _, _) => Ok(RawNode::Value { value }),
                    (None, Some(func), Some(args)) => Ok(RawNode::Call { func, args }),
                    _ => Err(de::Error::custom(
                        "Watch node needs a value or a func with args",
                    )),
                }
            }
        }

        deserializer.deserialize_map(NodeVisitor)
    }
}

#[derive(Deserialize)]
pub struct Skin {
    pub sprites: Vec<Resource>,
    #[serde(default, rename = "renderMode")]
    pub render_mode: String,
}

#[derive(Deserialize)]
pub struct Effect {
    pub clips: Vec<Resource>,
}

#[derive(Deserialize)]
pub struct Particle {
    pub effects: Vec<Resource>,
}

#[derive(Deserialize)]
pub struct Resource {
    pub id: i32,
    pub name: String,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Archetype {
    pub name: String,
    #[serde(default)]
    pub imports: Vec<Import>,
    pub preprocess: Option<Callback>,
    pub spawn_time: Option<Callback>,
    pub despawn_time: Option<Callback>,
    pub initialize: Option<Callback>,
    pub update_sequential: Option<Callback>,
    pub update_parallel: Option<Callback>,
    pub terminate: Option<Callback>,
}

#[derive(Clone, Copy, Deserialize)]
pub struct Callback {
    pub index: usize,
    #[serde(default)]
    pub order: f32,
}

#[derive(Deserialize)]
pub struct Import {
    pub name: String,
    pub index: usize,
    #[serde(default)]
    pub def: f32,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct Configuration {
    pub options: Vec<EngineOption>,
    pub ui: UiConfiguration,
}

#[derive(Deserialize)]
pub struct EngineOption {
    pub name: String,
    pub def: f32,
}

#[derive(Deserialize)]
pub struct Ui {
    pub scale: f32,
    pub alpha: f32,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Level {
    #[serde(default)]
    pub bgm_offset: f32,
    pub entities: Vec<LevelEntity>,
}

#[derive(Deserialize, PartialEq)]
pub struct LevelEntity {
    pub name: Option<String>,
    pub archetype: String,
    #[serde(default)]
    pub data: Vec<Datum>,
}

#[derive(Deserialize, PartialEq)]
pub struct Datum {
    pub name: String,
    pub value: Option<f32>,
    #[serde(rename = "ref")]
    pub reference: Option<String>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct UiConfiguration {
    pub menu_visibility: Option<Ui>,
    pub judgment_visibility: Option<Ui>,
    pub combo_visibility: Option<Ui>,
    pub primary_metric_visibility: Option<Ui>,
    pub secondary_metric_visibility: Option<Ui>,
    pub progress_visibility: Option<Ui>,
}

impl UiConfiguration {
    pub fn entries(&self) -> [Option<&Ui>; 6] {
        [
            self.menu_visibility.as_ref(),
            self.judgment_visibility.as_ref(),
            self.combo_visibility.as_ref(),
            self.primary_metric_visibility.as_ref(),
            self.secondary_metric_visibility.as_ref(),
            self.progress_visibility.as_ref(),
        ]
    }
}
