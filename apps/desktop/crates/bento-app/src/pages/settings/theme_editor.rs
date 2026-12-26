//! Making a theme of one's own: every color of a dark and a light palette, picked on a color
//! wheel or pasted as a hex code or RGB values, shown across the window while it is edited.

use std::f32::consts::{FRAC_PI_2, PI, TAU};

use rune::{Drag, El, Key, KeyEvent, Phase, Shadow, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Hsv, Kit, SegmentedControl, TextInput};

use super::{Confirm, Pending, label, note, panel, scene_editor, themes};
use crate::icons;
use crate::screens::parts;
use crate::state::State;
use crate::theme::custom::{self, Custom, STYLES};
use crate::theme::{self, Tokens, Touch, mono, scene};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Tab {
    Colors,
    Background,
}

pub struct Editor {
    pub draft: Custom,
    /// Not saved yet: Cancel leaves nothing behind, and there is nothing to delete.
    pub new: bool,
    /// Which palette is being edited, and which the window shows while it is.
    pub dark: bool,
    /// The style being picked, an index into `STYLES`.
    pub style: usize,
    /// The picked color, kept as HSV so a drag through grays and black keeps its hue.
    pub hsv: Hsv,
    pub tab: Tab,
    /// The color of the background being picked: a setting and, in a list, which color of it.
    pub place: (&'static str, usize),
    /// The scene as the editor took it up, whose values the sliders keep in reach.
    pub taken: Option<scene::Look>,
    /// The person picked a background in this edit, so it no longer follows the theme's file.
    pub picked: bool,
    /// The shader the theme's author wrote, kept on offer while another background is tried.
    pub own: Option<crate::theme::shader::Shader>,
}

impl Editor {
    /// The color the wheel holds: one of the palette's, or on the Background tab one of the
    /// scene's, where there may be none.
    fn held(&self) -> Option<u32> {
        match self.tab {
            Tab::Colors => Some(custom::get(self.draft.palette(self.dark), self.style)),
            Tab::Background => scene_editor::value(self),
        }
    }

    fn value(&self) -> u32 {
        self.held().unwrap_or_default()
    }

    fn set_value(&mut self, v: u32) {
        match self.tab {
            Tab::Colors => custom::set(self.draft.palette_mut(self.dark), self.style, v),
            Tab::Background => scene_editor::set_value(self, v),
        }
    }
}

fn hsv_of(v: u32) -> Hsv {
    Hsv::from_srgb8([(v >> 16) as u8, (v >> 8) as u8, v as u8])
}

fn value_of(h: Hsv) -> u32 {
    let [r, g, b] = h.to_srgb8();
    (u32::from(r) << 16) | (u32::from(g) << 8) | u32::from(b)
}

/// Opens the editor on a new theme with the colors of theme `from`.
pub fn create(s: &mut State, from: &str, dark: bool) {
    let n = s.settings.custom.len() + 1;
    let name = if n == 1 { "My theme".to_owned() } else { format!("My theme {n}") };
    let id = themes::free_id(s, &name);
    let draft = match s.settings.custom.iter().find(|c| c.id == from) {
        Some(c) => Custom { base: c.base.clone(), scene: c.scene, shader: c.shader.clone(), ..Custom::new(id, name, (c.dark, c.light)) },
        None => Custom { scene: theme::look(from, &[]), ..Custom::based_on(id, name, from) },
    };
    open(s, draft, true, dark);
}

/// Opens the editor on saved theme `id`.
pub fn edit(s: &mut State, id: &str, dark: bool) {
    if let Some(t) = s.settings.custom.iter().find(|c| c.id == id && !c.unread).cloned() {
        open(s, t, false, dark);
    }
}

fn open(s: &mut State, draft: Custom, new: bool, dark: bool) {
    let hsv = hsv_of(custom::get(draft.palette(dark), 0));
    s.settings.theme_name = TextEdit::new(draft.name.clone());
    s.settings.theme_code = TextEdit::new(hsv.hex());
    let place = draft.scene.map_or(("", 0), |look| scene_editor::first_color(&look.dark));
    let taken = draft.scene;
    let own = draft.shader.clone().filter(|shader| shader.starter_index().is_none());
    s.settings.editor = Some(Editor { hsv, style: 0, dark, new, draft, tab: Tab::Colors, place, taken, picked: false, own });
}

/// The wheel and the field take up the color now being picked.
pub(super) fn aim(s: &mut State) {
    let Some(e) = s.settings.editor.as_mut() else { return };
    // The variants of a scene can hold lists of different lengths.
    if e.tab == Tab::Background && e.held().is_none() {
        e.place.1 = 0;
    }
    e.hsv = hsv_of(e.value());
    let code = custom::hex(e.value());
    s.settings.theme_code.replace_text(code);
}

fn pick_style(s: &mut State, i: usize) {
    let Some(e) = s.settings.editor.as_mut() else { return };
    e.style = i;
    aim(s);
}

pub(super) fn pick_variant(s: &mut State, dark: bool) {
    let Some(e) = s.settings.editor.as_mut() else { return };
    e.dark = dark;
    aim(s);
}

pub(super) fn pick_tab(s: &mut State, tab: Tab) {
    let Some(e) = s.settings.editor.as_mut() else { return };
    e.tab = tab;
    aim(s);
}

/// The wheel or the slider moved: the field shows the new code.
pub(super) fn set_hsv(s: &mut State, hsv: Hsv) {
    let Some(e) = s.settings.editor.as_mut() else { return };
    e.hsv = hsv;
    e.set_value(value_of(hsv));
    s.settings.theme_code.replace_text(hsv.hex());
}

/// A code typed or pasted into the field: a whole one changes the color, and the field keeps
/// what was typed until Return tidies it.
fn typed(s: &mut State) {
    let Some(v) = custom::parse(&s.settings.theme_code.text) else { return };
    let Some(e) = s.settings.editor.as_mut() else { return };
    e.hsv = hsv_of(v).keep_hue(e.hsv);
    e.set_value(v);
}

fn submitted(s: &mut State) {
    let Some(e) = s.settings.editor.as_mut() else { return };
    let code = custom::hex(e.value());
    s.settings.theme_code.replace_text(code);
}

fn save(s: &mut State) {
    let Some(mut e) = s.settings.editor.take() else { return };
    let name = s.settings.theme_name.text.trim();
    e.draft.name = if name.is_empty() { "My theme".to_owned() } else { name.to_owned() };
    if e.new {
        e.draft.id = themes::free_id(s, &e.draft.name);
    }
    if themes::save(s, &e.draft, e.new) {
        // Saving the theme in use has already settled the background, in `themes::adopt`.
        if s.settings.theme != e.draft.id {
            super::choose_theme(s, e.draft.id);
        }
    } else {
        s.settings.editor = Some(e);
    }
}

pub fn view(s: &State, e: &Editor, t: &Tokens, k: &Kit) -> El {
    let name = TextInput::new(&s.settings.theme_name)
        .label("Theme name")
        .placeholder("My theme")
        .width(Some(220.0))
        .spellcheck(false)
        .on_edit(|s: &mut State| &mut s.settings.theme_name)
        .build(k)
        .key("theme-editor-name");
    let variants = SegmentedControl::new(&["Light", "Dark"], Some(usize::from(e.dark)))
        .label("Variant")
        .fit()
        .icon(0, &icons::SUN)
        .icon(1, &icons::MOON)
        .on_pick(|s: &mut State, i, _: &mut Tx| pick_variant(s, i == 1))
        .build(k)
        .key("theme-editor-variant");
    let tabs = SegmentedControl::new(&["Colors", "Background"], Some(usize::from(e.tab == Tab::Background)))
        .label("Part of the theme")
        .fit()
        .icon(0, &icons::PALETTE)
        .icon(1, &icons::SCENE)
        .on_pick(|s: &mut State, i, _: &mut Tx| pick_tab(s, if i == 1 { Tab::Background } else { Tab::Colors }))
        .build(k)
        .key("theme-editor-tab");
    let title = if e.new { "New theme" } else { "Edit theme" };
    let head = super::title_row(title, Some(row().gap(8.0).center_y().child(tabs).child(variants)), t);
    let name = row().w_full().gap(12.0).center_y().child(label("Name", 12.5, 450.0, t.dim).w(44.0)).child(name);

    let applied = theme::derive(e.draft.palette(e.dark), e.dark);
    let mut list = col().key("theme-editor-styles").grow(1.0).shrink().min_w(0.0).gap(2.0).role("radiogroup").label("Colors");
    for (i, (_, style, what)) in STYLES.iter().enumerate() {
        let on = i == e.style;
        let v = custom::get(e.draft.palette(e.dark), i);
        let dot = el().w(18.0).h(18.0).radius(5.0).fill(theme::c(v)).border(1.0, t.text.alpha(0.2));
        let item = row()
            .key(format!("theme-style-{i}"))
            .w_full()
            .h(30.0)
            .px(8.0)
            .gap(10.0)
            .center_y()
            .radius(7.0)
            .role("radio")
            .label((*style).to_owned())
            .help(*what)
            .checked(on)
            .focusable(true)
            .child(dot)
            .child(label((*style).to_owned(), 12.5, if on { 600.0 } else { 450.0 }, t.text).truncate().shrink())
            .child(spacer())
            .child(mono(custom::hex(v), 11.5, if on { t.text } else { t.faint }))
            .on_press(move |s: &mut State| pick_style(s, i));
        list = list.child(if on { item.fill(t.text.alpha(0.08)) } else { item.touch(t) });
    }

    let left = match e.tab {
        Tab::Colors => list,
        Tab::Background => scene_editor::view(e, t, k),
    };
    let picker = e.held().map(|_| picker(s, e, &applied, t, k));
    let body = row().w_full().gap(20.0).items_start().child(left).children(picker);

    let mut foot = row().w_full().gap(8.0).center_y();
    if !e.new {
        let id = e.draft.id.clone();
        let name = e.draft.name.clone();
        foot = foot.child(
            icons::button(&icons::REMOVE, "Delete theme")
                .on_press(move |s: &mut State| {
                    s.settings.confirm = Some(Confirm {
                        title: format!("Delete {name}?"),
                        description: "The theme goes for good. Bento switches back to its own colors if this one is in use.".to_owned(),
                        label: "Delete",
                        danger: true,
                        action: Pending::RemoveTheme(id.clone()),
                    })
                })
                .build(k)
                .key("theme-editor-delete"),
        );
    }
    foot = foot
        .child(spacer())
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut State| s.settings.editor = None).build(k).key("theme-editor-cancel"))
        .child(parts::primary("Save theme", t, true, parts::tx(save)).key("theme-editor-save"));

    panel("appearance-editor", t)
        .child(head)
        .child(name)
        .child(note("Bento shows your theme everywhere as you make it. Each theme has a light and a dark version; System uses the one that matches your Mac.", t))
        .child(body)
        .child(foot)
}

const WHEEL: f32 = 200.0;
const BAR: f32 = 12.0;
const THUMB: f32 = 16.0;

fn thumb(key: &str, x: f32, y: f32, color: rune::color::Color) -> El {
    el().key(key.to_owned())
        .size(THUMB, THUMB)
        .absolute(x - THUMB * 0.5, y - THUMB * 0.5)
        .radius(THUMB * 0.5)
        .fill(color)
        .border(2.0, rune::color::Color::WHITE)
        .box_shadow(Shadow { blur: 3.0, color: rune::color::Color::BLACK.alpha(0.5), ..Shadow::default() })
        .a11y_hidden()
}

fn picker(s: &State, e: &Editor, applied: &Tokens, t: &Tokens, k: &Kit) -> El {
    let hsv = e.hsv;
    let r = WHEEL * 0.5;
    let angle = hsv.h.to_radians();
    let (tx_, ty) = (r + angle.cos() * hsv.s * r, r - angle.sin() * hsv.s * r);
    let wheel = el()
        .key("theme-wheel")
        .size(WHEEL, WHEEL)
        .radius(r)
        .pixels(&wheel_pixels())
        .role("slider")
        .label("Hue and saturation")
        .range_value(f64::from(hsv.h.round()), 0.0, 360.0)
        .a11y_value(format!("Hue {}°, saturation {}%", hsv.h.round() as i32, (hsv.s * 100.0).round() as i32))
        .focusable(true)
        .child(el().key("theme-wheel-shade").size(WHEEL, WHEEL).absolute(0.0, 0.0).radius(r).fill(rune::color::Color::BLACK.alpha(1.0 - hsv.v)).a11y_hidden())
        .child(thumb("theme-wheel-thumb", tx_, ty, hsv.to_color()))
        .on_drag(|s: &mut State, d: &mut Drag, tx: &mut Tx| {
            if d.phase == Phase::Move {
                tx.instant();
            }
            let Some(cur) = s.settings.editor.as_ref().map(|e| e.hsv) else { return };
            let (dx, dy) = (d.x - d.w * 0.5, d.y - d.h * 0.5);
            let radius = (d.w * 0.5).max(1.0);
            let h = (-dy).atan2(dx).rem_euclid(TAU) / PI * 180.0;
            let sat = ((dx * dx + dy * dy).sqrt() / radius).min(1.0);
            // A press on the faded wheel still lands on a color that can be seen.
            let v = if cur.v < 0.05 { 1.0 } else { cur.v };
            set_hsv(s, Hsv::new(h, sat, v));
        })
        .on_key(|s: &mut State, ev: &KeyEvent, _: &mut Tx| {
            let Some(cur) = s.settings.editor.as_ref().map(|e| e.hsv) else { return false };
            let big = ev.mods.shift;
            let next = match ev.key {
                Key::Left => Hsv::new(cur.h - if big { 10.0 } else { 1.0 }, cur.s, cur.v),
                Key::Right => Hsv::new(cur.h + if big { 10.0 } else { 1.0 }, cur.s, cur.v),
                Key::Up => Hsv::new(cur.h, cur.s + if big { 0.1 } else { 0.01 }, cur.v),
                Key::Down => Hsv::new(cur.h, cur.s - if big { 0.1 } else { 0.01 }, cur.v),
                _ => return false,
            };
            set_hsv(s, next);
            true
        });

    let full = Hsv::new(hsv.h, hsv.s, 1.0).to_color();
    let bright = el()
        .key("theme-brightness")
        .size(WHEEL, BAR)
        .radius(BAR * 0.5)
        .linear_gradient(FRAC_PI_2, vec![(0.0, rune::color::Color::BLACK), (1.0, full)])
        .border(1.0, t.text.alpha(0.15))
        .role("slider")
        .label("Brightness")
        .range_value(f64::from((hsv.v * 100.0).round()), 0.0, 100.0)
        .a11y_value(format!("{}%", (hsv.v * 100.0).round() as i32))
        .focusable(true)
        .child(thumb("theme-brightness-thumb", hsv.v * WHEEL, BAR * 0.5, hsv.to_color()))
        .on_drag(|s: &mut State, d: &mut Drag, tx: &mut Tx| {
            if d.phase == Phase::Move {
                tx.instant();
            }
            let Some(cur) = s.settings.editor.as_ref().map(|e| e.hsv) else { return };
            set_hsv(s, Hsv { v: if d.w > 0.0 { (d.x / d.w).clamp(0.0, 1.0) } else { 0.0 }, ..cur });
        })
        .on_key(|s: &mut State, ev: &KeyEvent, _: &mut Tx| {
            let Some(cur) = s.settings.editor.as_ref().map(|e| e.hsv) else { return false };
            let step = if ev.mods.shift { 0.1 } else { 0.01 };
            let v = match ev.key {
                Key::Left | Key::Down => cur.v - step,
                Key::Right | Key::Up => cur.v + step,
                _ => return false,
            };
            set_hsv(s, Hsv { v: v.clamp(0.0, 1.0), ..cur });
            true
        });

    let v = e.value();
    let field = TextInput::new(&s.settings.theme_code)
        .label(if e.tab == Tab::Colors { format!("{} color", STYLES[e.style].1) } else { "Background color".to_owned() })
        .placeholder("#rrggbb or 255, 138, 61")
        .width(Some(WHEEL - 36.0))
        .spellcheck(false)
        .on_edit(|s: &mut State| &mut s.settings.theme_code)
        .on_change(|s: &mut State, _: &mut Tx| typed(s))
        .on_submit(|s: &mut State, _: &mut Tx| submitted(s))
        .build(k)
        .key("theme-editor-code");
    let chip = el().w(28.0).h(28.0).radius(7.0).fill(theme::c(v)).border(1.0, t.text.alpha(0.2)).a11y_hidden();
    let code = row().w(WHEEL).gap(8.0).center_y().child(chip).child(field);
    let [r8, g8, b8] = [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
    let mut out = col()
        .key("theme-picker")
        .w(WHEEL)
        .gap(12.0)
        .child(wheel)
        .child(el().w(WHEEL).py((THUMB - BAR) * 0.5).child(bright))
        .child(code)
        .child(mono(format!("rgb({r8}, {g8}, {b8})"), 11.5, t.faint).key("theme-editor-rgb"));
    if let Some(shown) = lifted(applied, e.style).filter(|shown| e.tab == Tab::Colors && *shown != v) {
        let lighter = theme::c(shown).luminance() > theme::c(v).luminance();
        let line = format!("Shown {} ({}) so it stays readable on your backgrounds.", if lighter { "lighter" } else { "darker" }, custom::hex(shown));
        out = out.child(label(line, 11.5, 400.0, t.faint).wrap().w(WHEEL).key("theme-editor-lifted"));
    }
    out
}

/// What Bento paints style `i` with, when it may move the color for contrast.
fn lifted(applied: &Tokens, i: usize) -> Option<u32> {
    let c = match i {
        4 => applied.text,
        5 => applied.dim,
        6 => applied.brand,
        7 => applied.running,
        8 => applied.succeeded,
        9 => applied.failed,
        10 => applied.gated,
        _ => return None,
    };
    Some(theme::to_hex(c))
}

thread_local! {
    static WHEEL_PIXELS: rune::Pixels = {
        let px = rune::Pixels::new();
        let n = 400u32;
        let mut rgba = Vec::with_capacity((n * n * 4) as usize);
        let r = n as f32 * 0.5;
        for y in 0..n {
            for x in 0..n {
                let (dx, dy) = (x as f32 + 0.5 - r, y as f32 + 0.5 - r);
                let d = (dx * dx + dy * dy).sqrt();
                let h = (-dy).atan2(dx).rem_euclid(TAU) / PI * 180.0;
                let [cr, cg, cb] = Hsv::new(h, (d / r).min(1.0), 1.0).to_srgb8();
                let a = ((r - d + 0.5).clamp(0.0, 1.0) * 255.0) as u8;
                rgba.extend_from_slice(&[cr, cg, cb, a]);
            }
        }
        px.set(n, n, rgba);
        px
    };
}

fn wheel_pixels() -> rune::Pixels {
    WHEEL_PIXELS.with(Clone::clone)
}
