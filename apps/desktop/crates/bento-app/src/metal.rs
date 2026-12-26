//! Liquid metal. Every `El::effect` slot becomes one rune-fx fill: the mark
//! says which material, `effect_data` is `[border width, flow, 0, 0]` (border
//! 0 fills the face).

use rune::compose::{Compositor, DeviceKey, Frame};
use rune::render::{EffectPhase, EffectSite, KIND_EFFECT};
use rune::{El, effect};
use rune_fx::*;

use crate::state::State;
use crate::theme::scene::Look;

pub const CHROME: u32 = 1;
pub const GOLD: u32 = 2;
pub const COPPER: u32 = 3;
pub const GUNMETAL: u32 = 4;
/// The primary action's face: a domed copper key that text stays readable on.
pub const KEY: u32 = 5;
pub const KEY_GOLD: u32 = 6;
/// A running agent's light: an arc of the theme's running color that circles
/// the parent and blooms past its edge.
pub const HALO: u32 = 7;
const HALO_EDGE: u32 = 8;
/// Points the halo's bloom reaches past its parent.
const HALO_REACH: f32 = 14.0;

/// A tube border around the parent, `width` points wide. `flow` 0 holds still.
pub fn ring(kind: u32, width: f32, flow: f32, radius: f32) -> El {
    effect(kind).effect_data([width, flow, 0.0, 0.0]).absolute(0.0, 0.0).w_full().h_full().radius(radius)
}

pub fn face(kind: u32, flow: f32, radius: f32) -> El {
    ring(kind, 0.0, flow, radius)
}

pub fn orb(kind: u32, flow: f32, size: f32) -> El {
    effect(kind).effect_data([0.0, flow, 0.0, 0.0]).size(size, size).radius(size / 2.0)
}

/// A theme's scene. Its data is `[0, moving, dark, slot]`, the slot being its place in `SCENES`.
const SCENE: u32 = 32;

/// The looks scenes are drawn with, each under the name of what shows it, since an effect's
/// data has no room for one.
static SCENES: std::sync::Mutex<Vec<(String, Look)>> = std::sync::Mutex::new(Vec::new());

fn slot(name: &str, look: Look) -> usize {
    let mut all = SCENES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    match all.iter().position(|(n, _)| n == name) {
        Some(i) => {
            all[i].1 = look;
            i
        }
        None => {
            all.push((name.to_owned(), look));
            all.len() - 1
        }
    }
}

/// A theme's moving background, filling the parent. `name` says whose it is: the theme's id, so
/// every place that shows the theme draws the same look. `moving` false rests it on one frame.
pub fn scene(name: &str, look: Look, dark: bool, moving: bool) -> El {
    let data = [0.0, if moving { 1.0 } else { 0.0 }, if dark { 1.0 } else { 0.0 }, slot(name, look) as f32];
    effect(SCENE).effect_data(data).absolute(0.0, 0.0).w_full().h_full()
}

/// The moment a resting scene shows: far enough in that every fill has left its opening pose.
const SCENE_REST: f32 = 40.0;

/// The running halo around the parent; `flow` 0 holds the arc still.
pub fn halo(flow: f32, radius: f32) -> El {
    let slot = |kind| effect(kind).effect_data([0.0, flow, 0.0, 0.0]).effect_bleed(HALO_REACH).absolute(0.0, 0.0).w_full().h_full().radius(radius);
    rune::el().absolute(0.0, 0.0).w_full().h_full().child(slot(HALO)).child(slot(HALO_EDGE))
}

static KEY_TINT: std::sync::Mutex<Option<[f32; 3]>> = std::sync::Mutex::new(None);
static RUNNING_TINT: std::sync::Mutex<Option<([f32; 3], [f32; 3])>> = std::sync::Mutex::new(None);

/// The theme's running color and the page under the cards, which the next frame paints `HALO` with.
pub fn set_running(c: rune::color::Color, page: rune::color::Color) {
    if let Ok(mut k) = RUNNING_TINT.lock() {
        *k = Some(([c.r, c.g, c.b], [page.r, page.g, page.b]));
    }
}

/// The theme's key color, which the next frame paints `KEY` with.
pub fn set_key(c: rune::color::Color) {
    if let Ok(mut k) = KEY_TINT.lock() {
        *k = Some([c.r, c.g, c.b]);
    }
}

/// Seconds for a flowing ring's light to go once round it.
const LAP: f32 = 6.0;
/// Seconds for the halo's arc to go once round its card, the web console's pace.
const HALO_LAP: f32 = 2.8;

fn layer(kind: u32, d: [f32; 4], shape: Shape, t: f32) -> Option<(FxLayer, bool)> {
    let metal = |p: LiquidMetalParams| {
        let ring = d[0] > 0.0;
        let p = if ring {
            // A ripple or a dome on a 2 point tube tips stretches of it into the
            // studio's black floor, which reads as gaps. A ring stays still and
            // flat, and flows by turning its lights, a lap every LAP seconds.
            let angle = p.angle + t * std::f32::consts::TAU / LAP * d[1];
            LiquidMetalParams { flow: 0.0, dome: 0.0, angle, ..p }
        } else {
            LiquidMetalParams { flow: p.flow * d[1], bevel: 5.0, ..p }
        };
        let fx = if d[0] > 0.0 { Fx::fill(p.border(d[0])) } else { Fx::fill(p) };
        Some((fx.on(shape).at(t), d[1] > 0.0))
    };
    match kind {
        CHROME => metal(LiquidMetalParams::chrome()),
        GOLD => metal(LiquidMetalParams::gold()),
        COPPER => metal(LiquidMetalParams { tint: rgb(0xff8a3d), light: rgb(0xfff1e2), iridescence: 0.0, ..LiquidMetalParams::chrome() }),
        GUNMETAL => metal(LiquidMetalParams::gunmetal()),
        KEY => Some((Fx::fill(PlasticParams { color: KEY_TINT.lock().ok().and_then(|k| *k).map_or(rgb(0xff8a3d), Rgb), roughness: 0.3, dome: 0.3, bevel: 4.0, angle: -0.5 }).on(shape).at(t), false)),
        KEY_GOLD => Some((Fx::fill(PlasticParams { color: rgb(0xf2c40d), roughness: 0.3, dome: 0.3, bevel: 4.0, angle: -0.5 }).on(shape).at(t), false)),
        // The bloom and a tight line on the edge, two glows on one clock so their arcs stay together.
        HALO | HALO_EDGE => {
            let (color, page) = RUNNING_TINT.lock().ok().and_then(|k| *k).unwrap_or(([0.3, 0.64, 1.0], [0.0; 3]));
            let edge = kind == HALO_EDGE;
            // The palette leaves one lit arc. On a dark page the other stops are black and the
            // glow only adds light; added light vanishes on a light page, so there the glow
            // covers and the other stops are the page itself.
            let dark = page[0] * 0.2126 + page[1] * 0.7152 + page[2] * 0.0722 < 0.25;
            let off = if dark { rgb(0x000000) } else { Rgb(page) };
            let p = GlowParams {
                style: GlowStyle::Aura,
                color: Rgb(color),
                core: off,
                third: off,
                radius: if edge { 1.2 } else { 5.0 },
                intensity: if edge { 1.6 } else { 0.9 },
                reach: if edge { 2.5 } else { HALO_REACH / 5.0 },
                occlusion: if dark { 0.0 } else { 1.0 },
                hot: 0.0,
                aura_speed: d[1] / HALO_LAP,
                ..GlowParams::default()
            };
            Some((Fx::glow(p).on(shape).at(t), d[1] > 0.0))
        }
        SCENE => {
            let look = SCENES.lock().ok()?.get(d[3] as usize)?.1;
            let moving = d[1] > 0.0;
            Some((Fx::fill(look.fill(d[2] > 0.5)).on(shape).at(if moving { t } else { SCENE_REST }), moving))
        }
        _ => None,
    }
}

struct Cache {
    device_key: DeviceKey,
    format: rune::gpu::TextureFormat,
    fx: FxRenderer,
}

pub struct Metal {
    cache: Option<Cache>,
    flowing: bool,
}

impl Default for Metal {
    fn default() -> Self {
        Metal { cache: None, flowing: true }
    }
}

impl Compositor<State> for Metal {
    fn animating(&self) -> bool {
        self.flowing
    }

    fn release_gpu(&mut self) {
        self.cache = None;
    }

    fn render(&mut self, f: &mut Frame<'_, State>) {
        let (device, queue, size) = (f.device, f.queue, f.size);
        let t = f.rt.t as f32;
        let marks = &f.rt.marks;
        let mut at: Vec<u32> = Vec::new();
        let mut layers: Vec<FxLayer> = Vec::new();
        let mut slots: Vec<FxSlot> = Vec::new();
        let mut flowing = false;
        for (n, i) in f.rt.instances.iter().enumerate() {
            if i.params[1] != KIND_EFFECT {
                continue;
            }
            let kind = marks.get(n).copied().unwrap_or(0) & 0xff;
            let k = i.params[3];
            let [x, y, w, h] = i.rect.map(|v| v / k);
            let r = i.radii.iter().fold(0.0f32, |a, v| a.max(v.abs())) / k;
            let Some((l, flows)) = layer(kind, i.uv, Shape::rounded(x, y, w, h, r), t) else { continue };
            flowing |= flows;
            at.push(n as u32);
            layers.push(l);
            slots.push(FxSlot::default().scale(k).clip(i.clip, i.fade));
        }
        self.flowing = flowing;
        let device_key = f.device_key();
        if self.cache.as_ref().is_none_or(|c| c.device_key != device_key || c.format != f.format) {
            self.cache = None;
            let mut fx = FxRenderer::new(device, f.format, FxOptions { dither: true });
            fx.add_format(device, rune::gpu::TextureFormat::Rgba16Float);
            self.cache = Some(Cache { device_key, format: f.format, fx });
        }
        let fx = &mut self.cache.as_mut().unwrap().fx;
        fx.set_srgb_blend(f.srgb_blend());
        fx.prepare_with_slots(device, queue, &FxFrame { viewport: [size.0, size.1], scale: 1.0, layers: &layers, backdrop: None, sources: &[] }, &slots);
        let clear = f.rt.clear_color();
        f.ui.prepare(device, queue, &mut f.rt.text.atlas, &f.rt.instances, size);
        f.ui.draw_with_backdrop(f.encoder, f.target, clear, &mut |phase, s: &EffectSite<'_>| {
            let Some(k) = at.iter().position(|n| *n == s.index) else { return };
            if let EffectPhase::Draw(pass) = phase {
                fx.draw_layer_in(pass, s.format, s.origin, k);
            }
        });
    }
}
