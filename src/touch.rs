use serde::{Deserialize, Serialize};

const RELEASE: f32 = 0.2;
const FIELD_ASPECT: f32 = 16.0 / 9.0;

#[derive(Deserialize)]
pub(crate) struct EncodedTouches {
    l: Vec<usize>,
    t: Vec<f64>,
    x: Vec<f64>,
    y: Vec<f64>,
}

#[derive(Deserialize)]
pub(crate) struct PlayArea {
    width: f32,
    height: f32,
}

#[derive(Clone, Copy)]
struct Point {
    t: f32,
    x: f32,
    y: f32,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Motion {
    Recorded,
    Smooth,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TrailStyle {
    Even,
    Taper,
    Fade,
    TaperFade,
    Off,
}

#[derive(Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Release {
    None,
    Fade,
    Shrink,
    Expand,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(default, rename_all = "camelCase")]
pub struct TouchSettings {
    pub enabled: bool,
    pub motion: Motion,
    pub trail: f32,
    pub trail_style: TrailStyle,
    pub release: Release,
}

impl Default for TouchSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            motion: Motion::Recorded,
            trail: 0.0,
            trail_style: TrailStyle::Even,
            release: Release::None,
        }
    }
}

#[derive(Serialize)]
pub struct TouchDraw {
    pub x: f32,
    pub y: f32,
    pub alpha: f32,
    pub scale: f32,
    pub trail: Vec<[f32; 3]>,
}

/// How recorded touches follow the stage when the screen's aspect ratio differs from the recorded play area's.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Fit {
    /// Next RUSH with its aspect ratio locked: the 16:9 field scales evenly.
    Locked,
    /// Next RUSH without the lock: the field stretches across the screen.
    Stretched,
    /// Any other engine: the touch stays at its recorded place, as in Sonolus.
    Recorded,
}

pub(crate) struct Touches {
    pub aspect: f32,
    paths: Vec<Vec<Point>>,
    longest: f32,
}

fn field(aspect: f32) -> f32 {
    aspect.min(FIELD_ASPECT) / FIELD_ASPECT
}

fn sample(path: &[Point], time: f32) -> Point {
    let index = path.partition_point(|point| point.t < time);
    match (index.checked_sub(1).map(|i| path[i]), path.get(index)) {
        (Some(a), Some(&b)) => {
            let k = if b.t == a.t {
                1.0
            } else {
                (time - a.t) / (b.t - a.t)
            };
            Point {
                t: time,
                x: a.x + (b.x - a.x) * k,
                y: a.y + (b.y - a.y) * k,
            }
        }
        (None, Some(&point)) | (Some(point), None) => point,
        (None, None) => unreachable!("touch paths have at least two points"),
    }
}

impl Touches {
    // per touch the first t/x/y is absolute and the rest are deltas, t in ms and x/y in pixels from the centre
    pub fn decode(encoded: EncodedTouches, area: Option<PlayArea>, offset: f32) -> Option<Self> {
        let area = area.filter(|area| {
            area.width.is_finite()
                && area.height.is_finite()
                && area.width > 0.0
                && area.height > 0.0
        })?;
        let EncodedTouches { l, t, x, y } = encoded;
        let total = l.iter().try_fold(0_usize, |sum, &n| sum.checked_add(n))?;
        if total != t.len() || t.len() != x.len() || x.len() != y.len() {
            return None;
        }
        let unit = 2.0 / f64::from(area.height);
        let mut paths = Vec::with_capacity(l.len());
        let mut at = 0;
        for n in l {
            let (mut time, mut px, mut py) = (0.0, 0.0, 0.0);
            let mut path = Vec::with_capacity(n);
            for i in at..at + n {
                if i > at && t[i] < 0.0 {
                    return None;
                }
                time += t[i];
                px += x[i];
                py += y[i];
                let point = Point {
                    t: (time / 1000.0 + f64::from(offset)) as f32,
                    x: (px * unit) as f32,
                    y: (py * unit) as f32,
                };
                if !point.t.is_finite() || !point.x.is_finite() || !point.y.is_finite() {
                    return None;
                }
                path.push(point);
            }
            at += n;
            if path.len() >= 2 {
                paths.push(path);
            }
        }
        paths.sort_by(|a, b| a[0].t.total_cmp(&b[0].t));
        let longest = paths
            .iter()
            .map(|path| path[path.len() - 1].t - path[0].t)
            .fold(0.0, f32::max);
        Some(Self {
            aspect: area.width / area.height,
            paths,
            longest,
        })
    }

    pub fn is_empty(&self) -> bool {
        self.paths.is_empty()
    }

    // next rush fits its field into the largest 16:9 box when the stage aspect ratio is locked, otherwise it stretches;
    // other engines keep the touch where it was recorded, in screen height units from the centre
    pub fn scale(&self, viewer: f32, fit: Fit) -> [f32; 2] {
        match fit {
            Fit::Locked => {
                let k = field(viewer) / field(self.aspect);
                [k, k]
            }
            Fit::Stretched => [viewer / self.aspect, 1.0],
            Fit::Recorded => [1.0, 1.0],
        }
    }

    pub fn draw(
        &self,
        time: f32,
        settings: &TouchSettings,
        scale: [f32; 2],
        out: &mut Vec<TouchDraw>,
    ) {
        let fade = if settings.release == Release::None {
            0.0
        } else {
            RELEASE
        };
        let first = self
            .paths
            .partition_point(|path| path[0].t < time - self.longest - fade);
        let place = |point: Point| [point.x * scale[0], point.y * scale[1]];
        for path in &self.paths[first..] {
            let (start, end) = (path[0].t, path[path.len() - 1].t);
            if start > time {
                break;
            }
            let released = time >= end;
            let k = match (released, settings.release) {
                (false, _) => 0.0,
                (true, Release::None) => 1.0,
                (true, _) => (time - end) / RELEASE,
            };
            if k >= 1.0 {
                continue;
            }
            let next = path.partition_point(|point| point.t <= time);
            let head = if released {
                path[path.len() - 1]
            } else if settings.motion == Motion::Smooth {
                sample(path, time)
            } else {
                path[next]
            };
            let trail = if settings.trail_style == TrailStyle::Off {
                Vec::new()
            } else if settings.trail <= 0.0 {
                if released {
                    Vec::new()
                } else {
                    let [px, py] = place(path[next - 1]);
                    let [hx, hy] = place(head);
                    vec![[px, py, 1.0], [hx, hy, 0.0]]
                }
            } else {
                let now = time.min(end);
                let from = time - settings.trail;
                if from >= now {
                    Vec::new()
                } else {
                    let age = |at: f32| ((time - at) / settings.trail).clamp(0.0, 1.0);
                    let tail = if from <= start {
                        path[0]
                    } else {
                        sample(path, from)
                    };
                    let inner = path.iter().filter(|point| point.t > from && point.t < now);
                    let mut trail: Vec<[f32; 3]> = std::iter::once(tail)
                        .chain(inner.copied())
                        .map(|point| {
                            let [x, y] = place(point);
                            [x, y, age(point.t)]
                        })
                        .collect();
                    let [hx, hy] = place(head);
                    trail.push([hx, hy, age(now)]);
                    trail
                }
            };
            let [x, y] = place(head);
            out.push(TouchDraw {
                x,
                y,
                alpha: 1.0 - k,
                scale: match settings.release {
                    Release::Shrink => 1.0 - 0.6 * k,
                    Release::Expand => 1.0 + 0.5 * k,
                    _ => 1.0,
                },
                trail,
            });
        }
    }
}
