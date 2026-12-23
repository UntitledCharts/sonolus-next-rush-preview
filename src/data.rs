use flate2::read::GzDecoder;
use serde::{
    Deserialize, Deserializer,
    de::{self, DeserializeOwned, IgnoredAny, MapAccess, Visitor},
};
use std::{collections::HashMap, fmt, io::Read, rc::Rc};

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

/// Reads EngineWatchData. Its node list is most of the file, so it is scanned by hand when it is
/// written plainly; anything unusual in it is left to serde, which reads it exactly as before.
pub fn watch(bytes: &[u8], limit: usize) -> Result<Watch> {
    let unpacked;
    let plain = if bytes.starts_with(&[0x1f, 0x8b]) {
        unpacked = unpack(bytes, limit)?;
        &unpacked[..]
    } else if bytes.len() <= limit {
        bytes
    } else {
        return Err("JSON exceeds its decoded size limit".into());
    };
    if let Some((start, end, nodes)) = scan::watch_nodes(plain) {
        // the rest of the document is read as before, with an empty node list in place
        let mut rest = Vec::with_capacity(plain.len() - (end - start) + 2);
        rest.extend_from_slice(&plain[..start]);
        rest.extend_from_slice(b"[]");
        rest.extend_from_slice(&plain[end..]);
        let mut watch: Watch = serde_json::from_slice(&rest).map_err(|e| e.to_string())?;
        watch.nodes = nodes;
        return Ok(watch);
    }
    serde_json::from_slice(plain).map_err(|e| e.to_string())
}

mod scan {
    use super::RawNode;
    use std::{collections::HashMap, rc::Rc};

    struct Scanner<'a> {
        bytes: &'a [u8],
        at: usize,
    }

    impl<'a> Scanner<'a> {
        fn peek(&self) -> Option<u8> {
            self.bytes.get(self.at).copied()
        }

        fn space(&mut self) {
            while let Some(b' ' | b'\n' | b'\r' | b'\t') = self.peek() {
                self.at += 1;
            }
        }

        fn eat(&mut self, byte: u8) -> Option<()> {
            self.space();
            (self.peek()? == byte).then(|| self.at += 1)
        }

        // a string without escapes or control characters, as engines write names
        fn plain_string(&mut self) -> Option<&'a [u8]> {
            self.eat(b'"')?;
            let start = self.at;
            loop {
                match self.peek()? {
                    b'"' => break,
                    b'\\' | 0..0x20 => return None,
                    _ => self.at += 1,
                }
            }
            self.at += 1;
            Some(&self.bytes[start..self.at - 1])
        }

        fn any_string(&mut self) -> Option<()> {
            self.at += 1;
            loop {
                match self.peek()? {
                    b'"' => break,
                    b'\\' => self.at += 2,
                    _ => self.at += 1,
                }
            }
            self.at += 1;
            Some(())
        }

        // skips any JSON value, leaving its checks to serde
        fn skip(&mut self) -> Option<()> {
            self.space();
            match self.peek()? {
                b'"' => self.any_string(),
                b'{' | b'[' => {
                    let mut depth = 0usize;
                    loop {
                        match self.peek()? {
                            b'"' => {
                                self.any_string()?;
                                continue;
                            }
                            b'{' | b'[' => depth += 1,
                            b'}' | b']' => {
                                depth -= 1;
                                if depth == 0 {
                                    self.at += 1;
                                    return Some(());
                                }
                            }
                            _ => (),
                        }
                        self.at += 1;
                    }
                }
                _ => {
                    while let Some(byte) = self.peek() {
                        if matches!(byte, b',' | b'}' | b']' | b' ' | b'\n' | b'\r' | b'\t') {
                            break;
                        }
                        self.at += 1;
                    }
                    Some(())
                }
            }
        }

        fn number(&mut self) -> Option<&'a [u8]> {
            self.space();
            let start = self.at;
            while let Some(b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-') = self.peek() {
                self.at += 1;
            }
            (self.at > start).then(|| &self.bytes[start..self.at])
        }

        // the f32 serde would read: small integers directly, anything else through serde_json
        fn float(&mut self) -> Option<f32> {
            let text = self.number()?;
            let (negative, digits) = match text {
                [b'-', rest @ ..] => (true, rest),
                _ => (false, text),
            };
            if (1..=7).contains(&digits.len())
                && digits.iter().all(u8::is_ascii_digit)
                && (digits.len() == 1 || digits[0] != b'0')
            {
                // serde keeps the sign of -0
                let value = digits
                    .iter()
                    .fold(0i64, |n, d| n * 10 + i64::from(d - b'0'))
                    as f32;
                return Some(if negative { -value } else { value });
            }
            serde_json::from_slice::<f32>(text).ok()
        }

        fn index(&mut self) -> Option<usize> {
            self.space();
            let mut value = 0usize;
            let start = self.at;
            while let Some(digit @ b'0'..=b'9') = self.peek() {
                if self.at != start && value == 0 {
                    return None;
                }
                value = value
                    .checked_mul(10)?
                    .checked_add(usize::from(digit - b'0'))?;
                self.at += 1;
            }
            (self.at != start).then_some(value)
        }

        fn node(&mut self, names: &mut HashMap<&'a [u8], Rc<str>>) -> Option<RawNode> {
            self.eat(b'{')?;
            let (mut value, mut func, mut args) = (None, None, None::<Vec<usize>>);
            self.space();
            if self.peek()? != b'}' {
                loop {
                    let key = self.plain_string()?;
                    self.eat(b':')?;
                    match key {
                        b"value" => value = Some(self.float()?),
                        b"func" => {
                            let name = self.plain_string()?;
                            let name = match names.get(name) {
                                Some(name) => name.clone(),
                                None => {
                                    let shared: Rc<str> = std::str::from_utf8(name).ok()?.into();
                                    names.insert(name, shared.clone());
                                    shared
                                }
                            };
                            func = Some(name);
                        }
                        b"args" => {
                            let mut list = Vec::new();
                            self.eat(b'[')?;
                            self.space();
                            if self.peek()? == b']' {
                                self.at += 1;
                            } else {
                                loop {
                                    list.push(self.index()?);
                                    self.space();
                                    match self.peek()? {
                                        b',' => self.at += 1,
                                        b']' => {
                                            self.at += 1;
                                            break;
                                        }
                                        _ => return None,
                                    }
                                }
                            }
                            args = Some(list);
                        }
                        _ => self.skip()?,
                    }
                    self.space();
                    match self.peek()? {
                        b',' => self.at += 1,
                        b'}' => break,
                        _ => return None,
                    }
                }
            }
            self.at += 1;
            match (value, func, args) {
                (Some(value), _, _) => Some(RawNode::Value { value }),
                (None, Some(func), Some(args)) => Some(RawNode::Call { func, args }),
                _ => None,
            }
        }
    }

    /// Finds the top-level `nodes` array and reads it, returning where it starts and ends.
    pub(super) fn watch_nodes(bytes: &[u8]) -> Option<(usize, usize, Vec<RawNode>)> {
        let mut scanner = Scanner { bytes, at: 0 };
        let mut names = HashMap::new();
        let mut found = None;
        scanner.eat(b'{')?;
        scanner.space();
        if scanner.peek()? == b'}' {
            return None;
        }
        loop {
            let key = scanner.plain_string()?;
            scanner.eat(b':')?;
            if key == b"nodes" {
                if found.is_some() {
                    return None;
                }
                scanner.space();
                let start = scanner.at;
                scanner.eat(b'[')?;
                let mut nodes = Vec::new();
                scanner.space();
                if scanner.peek()? == b']' {
                    scanner.at += 1;
                } else {
                    loop {
                        nodes.push(scanner.node(&mut names)?);
                        scanner.space();
                        match scanner.peek()? {
                            b',' => scanner.at += 1,
                            b']' => {
                                scanner.at += 1;
                                break;
                            }
                            _ => return None,
                        }
                    }
                }
                found = Some((start, scanner.at, nodes));
            } else {
                scanner.skip()?;
            }
            scanner.space();
            match scanner.peek()? {
                b',' => scanner.at += 1,
                b'}' => break,
                _ => return None,
            }
        }
        found
    }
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

#[derive(Clone, Deserialize)]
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

#[derive(Clone)]
pub enum RawNode {
    Value { value: f32 },
    // shared, as an engine uses about a hundred instruction names across many nodes
    Call { func: Rc<str>, args: Vec<usize> },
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
                let (mut value, mut func, mut args) = (None, None::<String>, None);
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
                    (None, Some(func), Some(args)) => Ok(RawNode::Call {
                        func: Rc::<str>::from(func),
                        args,
                    }),
                    _ => Err(de::Error::custom(
                        "Watch node needs a value or a func with args",
                    )),
                }
            }
        }

        deserializer.deserialize_map(NodeVisitor)
    }
}

#[derive(Clone, Deserialize)]
pub struct Skin {
    pub sprites: Vec<Resource>,
    #[serde(default, rename = "renderMode")]
    pub render_mode: String,
}

#[derive(Clone, Deserialize)]
pub struct Effect {
    pub clips: Vec<Resource>,
}

#[derive(Clone, Deserialize)]
pub struct Particle {
    pub effects: Vec<Resource>,
}

#[derive(Clone, Deserialize)]
pub struct Resource {
    pub id: i32,
    pub name: String,
}

#[derive(Clone, Default, Deserialize)]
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

#[derive(Clone, Deserialize)]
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
    #[serde(rename = "replayFallbackOptionNames")]
    pub replay_fallback_option_names: Option<Vec<String>>,
    pub ui: UiConfiguration,
}

#[derive(Deserialize)]
pub struct EngineOption {
    pub name: String,
    pub def: f32,
    #[serde(default)]
    pub standard: bool,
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

#[cfg(test)]
mod tests {
    use super::*;

    fn describe(nodes: &[RawNode]) -> Vec<String> {
        nodes
            .iter()
            .map(|node| match node {
                RawNode::Value { value } => format!("v{:08x}", value.to_bits()),
                RawNode::Call { func, args } => format!("{func}{args:?}"),
            })
            .collect()
    }

    fn both(
        text: &str,
    ) -> (
        Option<Vec<String>>,
        std::result::Result<Vec<String>, String>,
    ) {
        let fast = scan::watch_nodes(text.as_bytes()).map(|(_, _, nodes)| describe(&nodes));
        #[derive(Deserialize)]
        struct Nodes {
            nodes: Vec<RawNode>,
        }
        let slow = serde_json::from_str::<Nodes>(text)
            .map(|watch| describe(&watch.nodes))
            .map_err(|e| e.to_string());
        (fast, slow)
    }

    #[test]
    fn scanned_nodes_match_serde() {
        let text = r#" { "a": {"nodes": [1, "x\"]"]}, "nodes" : [
            {"value": 1}, {"value": -0}, {"value": -2.5e-3}, {"value": 16777217}, {"value": 0.1},
            {"func": "Add", "args": [0, 1]}, {"args": [], "func": "Execute0", "extra": {"x": [1, {}]}},
            {"value": 3, "func": "Ignored", "args": [9]}, {"func":"Add","args":[2],"func":"Multiply"}
        ], "z": null } "#;
        let (fast, slow) = both(text);
        assert_eq!(fast.expect("plain node lists are scanned"), slow.unwrap());
    }

    #[test]
    fn unusual_nodes_fall_back_to_serde() {
        for text in [
            r#"{"nodes": [{"func": "A\u0064d", "args": [0]}]}"#,
            r#"{"nodes": [{"value": 01}]}"#,
            r#"{"nodes": [{"func": "Add", "args": [1.0]}]}"#,
            r#"{"nodes": [{"func": "Add", "args": [01]}]}"#,
            r#"{"nodes": [{"func": "Add", "args": [18446744073709551616]}]}"#,
            r#"{"nodes": [{"func": "Add"}]}"#,
            r#"{"nodes": [], "nodes": []}"#,
            r#"{"nodes": [{"value": null}]}"#,
        ] {
            assert!(both(text).0.is_none(), "{text}");
        }
    }

    #[test]
    fn scans_the_published_engine() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/node_modules/sonolus-next-rush-engine/dist/EngineWatchData"
        );
        let Ok(bytes) = std::fs::read(path) else {
            return;
        };
        let plain = unpack(&bytes, 1 << 30).unwrap();
        let (_, _, nodes) = scan::watch_nodes(&plain).expect("the engine's node list is scanned");
        let text = std::str::from_utf8(&plain).unwrap();
        assert_eq!(Some(describe(&nodes)), both(text).1.ok());
    }
}
