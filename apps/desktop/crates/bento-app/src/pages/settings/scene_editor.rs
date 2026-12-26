//! The theme editor's Background tab: the style of a theme's moving background and its
//! settings, each control made from rune-fx's catalog so a new setting needs no code here.

use rune::{El, Tx, col, el, row, spacer};
use rune_fx::{FillParams, ParamKind, Rgb, Stops, StyleInfo, Unit, Value, rgb};
use rune_kit::{ControlSize, IconButtonVariant, Kit, SegmentedControl, Slider, Switch};

use super::label;
use super::theme_editor::{self, Editor};
use crate::icons;
use crate::state::State;
use crate::theme::scene::{self, Look};
use crate::theme::shader::{self, Shader};
use crate::theme::{self, Tokens, Touch, mono};

/// The first color a fill has, where the wheel starts.
pub fn first_color(fill: &FillParams) -> (&'static str, usize) {
    let param = fill.info().params.iter().find(|p| matches!(p.kind, ParamKind::Color | ParamKind::Colors { .. }));
    (param.map_or("", |p| p.id), 0)
}

fn draft(s: &mut State) -> Option<&mut Editor> {
    s.settings.editor.as_mut()
}

fn pick_style(s: &mut State, id: Option<&'static str>) {
    let Some(e) = draft(s) else { return };
    if e.draft.shader.is_none() && e.draft.scene.map(|l| l.dark.info().id) == id {
        return;
    }
    e.draft.shader = None;
    e.picked = true;
    e.draft.scene = id.and_then(rune_fx::fill_style).map(|style| scene::in_colors(style, &e.draft.dark, &e.draft.light));
    e.taken = e.draft.scene;
    if let Some(look) = e.draft.scene {
        e.place = first_color(&look.dark);
    }
    theme_editor::aim(s);
}

/// Starts the theme on one of Bento's shaders, for its author to change.
fn pick_shader(s: &mut State, i: usize) {
    let Some(e) = draft(s) else { return };
    if e.draft.shader.as_ref().is_some_and(|shader| shader.starter_index() == Some(i)) {
        return;
    }
    e.draft.shader = Some(Shader::starter(i, &e.draft.dark, &e.draft.light));
    e.draft.scene = None;
    e.taken = None;
    e.picked = true;
    theme_editor::aim(s);
}

/// Back to the shader the theme's author wrote.
fn pick_own_shader(s: &mut State) {
    let Some(e) = draft(s) else { return };
    let Some(own) = e.own.clone() else { return };
    e.draft.shader = Some(own);
    e.draft.scene = None;
    e.taken = None;
    e.picked = true;
    theme_editor::aim(s);
}

/// One axis of a point, in both variants: each keeps its own other axis.
fn set_axis(s: &mut State, id: &'static str, axis: usize, v: f32) {
    let Some(look) = draft(s).and_then(|e| e.draft.scene.as_mut()) else { return };
    for dark in [true, false] {
        let fill = look.fill_mut(dark);
        if let Some(Value::Point(mut p)) = fill.get(id) {
            p[axis] = v;
            fill.set(id, Value::Point(p));
        }
    }
}

/// A setting that is the same in the dark and the light variant: how the background moves.
fn set_both(s: &mut State, id: &'static str, v: Value) {
    let Some(look) = draft(s).and_then(|e| e.draft.scene.as_mut()) else { return };
    for dark in [true, false] {
        let mut next = look.fill(dark);
        if next.set(id, v) && scene::stands_alone(&next) {
            *look.fill_mut(dark) = next;
        }
    }
}

fn set_opacity(s: &mut State, v: f32) {
    let Some(look) = draft(s).and_then(|e| e.draft.scene.as_mut()) else { return };
    look.dark.intensity = v.clamp(0.0, 1.0);
    look.light.intensity = look.dark.intensity;
}

fn pick_color(s: &mut State, id: &'static str, i: usize) {
    let Some(e) = draft(s) else { return };
    e.place = (id, i);
    theme_editor::aim(s);
}

/// One more color in list `id` of the shown variant, a copy of its last, or one fewer.
fn resize(s: &mut State, id: &'static str, more: bool) {
    let Some(e) = draft(s) else { return };
    let dark = e.dark;
    let Some(fill) = e.draft.scene.as_mut().map(|l| l.fill_mut(dark)) else { return };
    let Some(Value::Colors(stops)) = fill.get(id) else { return };
    let mut all = stops.as_slice().to_vec();
    if more {
        all.extend(all.last().copied());
    } else {
        all.pop();
    }
    if all.is_empty() || all.len() > rune_fx::MAX_STOPS || !fill.set(id, Value::Colors(Stops::new(&all))) {
        return;
    }
    e.place = (id, if more { all.len() - 1 } else { e.place.1.min(all.len() - 1) });
    theme_editor::aim(s);
}

/// rune-fx names its settings in British spelling.
fn american(text: &str) -> String {
    text.replace("olour", "olor").replace("entre", "enter")
}

fn shown(v: f32, step: f32, unit: Unit) -> String {
    let places = |step: f32| if step >= 1.0 { 0 } else if step >= 0.1 { 1 } else if step >= 0.01 { 2 } else { 3 };
    match unit {
        Unit::Radians => format!("{:.0}°", v.to_degrees()),
        Unit::Fraction => format!("{:.*}%", places(step * 100.0), v * 100.0),
        _ => format!("{v:.*}", places(step)),
    }
}

const NAME_W: f32 = 92.0;

fn named(name: &str, t: &Tokens) -> El {
    row().w_full().min_h(26.0).gap(10.0).center_y().child(label(name.to_owned(), 12.5, 450.0, t.text).w(NAME_W).truncate())
}

/// A slider's ends: the catalog's, widened to a value a file took past them. `taken` is that
/// value as the editor took the scene up, so the range holds still while the slider is dragged.
fn reach(e: &Editor, id: &str, v: f32, (min, max): (f32, f32)) -> (f32, f32) {
    let taken = match e.taken.and_then(|l| l.fill(e.dark).get(id)) {
        Some(Value::Number(x)) => x,
        _ => v,
    };
    (min.min(taken).min(v), max.max(taken).max(v))
}

fn slide(key: String, name: &str, v: f32, (min, max, step): (f32, f32, f32), text: String, set: impl Fn(&mut State, f32) + 'static, t: &Tokens, k: &Kit) -> El {
    let control = Slider::new(key, v)
        .range(min..=max)
        .step(step)
        .label(name.to_owned())
        .hide_label()
        .value_text(text.clone())
        .fill()
        .on_change(move |s: &mut State, v, _| set(s, v))
        .build(k);
    named(name, t).child(el().grow(1.0).min_w(80.0).child(control)).child(mono(text, 11.5, t.dim).w(44.0).a11y_hidden())
}

fn swatch(id: &'static str, i: usize, name: String, c: Rgb, on: bool, t: &Tokens) -> El {
    el().key(format!("scene-color-{id}-{i}"))
        .w(22.0)
        .h(22.0)
        .radius(6.0)
        .fill(theme::c(c.hex()))
        .border(if on { 2.0 } else { 1.0 }, if on { t.text } else { t.text.alpha(0.2) })
        .role("radio")
        .label(name)
        .checked(on)
        .focusable(true)
        .on_press(move |s: &mut State| pick_color(s, id, i))
}

fn setting(e: &Editor, fill: &FillParams, param: &'static rune_fx::Param, t: &Tokens, k: &Kit) -> Option<El> {
    let (id, name) = (param.id, american(param.name));
    let key = format!("scene-{id}");
    let picked = |i: usize| e.place == (id, i);
    Some(match (param.kind, fill.get(id)?) {
        (ParamKind::Number { min, max, step, unit }, Value::Number(v)) => {
            let (min, max) = reach(e, id, v, (min, max));
            slide(key, &name, v, (min, max, step), shown(v, step, unit), move |s, v| set_both(s, id, Value::Number(v)), t, k)
        }
        (ParamKind::Count { min, max }, Value::Count(n)) => slide(key, &name, n as f32, (min as f32, max as f32, 1.0), n.to_string(), move |s, v| set_both(s, id, Value::Count(v.round() as u32)), t, k),
        (ParamKind::Toggle, Value::Toggle(on)) => {
            named(&name, t).child(Switch::new(on).key(key).label(name.clone()).hide_label().on_toggle(move |s: &mut State| set_both(s, id, Value::Toggle(!on))).build(k))
        }
        (ParamKind::Choice(all), Value::Choice(at)) => {
            // An input that reads what is behind the fill is no choice for a background.
            let offered: Vec<usize> = (0..all.len())
                .filter(|i| {
                    let mut with = *fill;
                    with.set(id, Value::Choice(*i)) && scene::stands_alone(&with)
                })
                .collect();
            // A segmented control cuts long names short once there are many, so those are chips.
            if offered.len() > 3 {
                let mut chips = row().key(key).grow(1.0).min_w(0.0).gaps(4.0, 4.0).flex_wrap().role("radiogroup").label(name.clone());
                for i in offered {
                    let on = i == at;
                    let chip = row()
                        .key(format!("scene-{id}-{}", all[i].id))
                        .h(26.0)
                        .px(9.0)
                        .center_y()
                        .radius(7.0)
                        .border(1.0, if on { t.text.alpha(0.2) } else { t.line })
                        .role("radio")
                        .label(all[i].name.to_owned())
                        .checked(on)
                        .focusable(true)
                        .child(label(all[i].name.to_owned(), 12.0, if on { 600.0 } else { 450.0 }, if on { t.text } else { t.dim }))
                        .on_press(move |s: &mut State| set_both(s, id, Value::Choice(i)));
                    chips = chips.child(if on { chip.fill(t.text.alpha(0.08)) } else { chip.touch(t) });
                }
                return Some(named(&name, t).items_start().py(2.0).child(chips));
            }
            let names: Vec<&str> = offered.iter().map(|i| all[*i].name).collect();
            let control = SegmentedControl::new(&names, offered.iter().position(|i| *i == at))
                .label(name.clone())
                .on_pick(move |s: &mut State, i, _: &mut Tx| set_both(s, id, Value::Choice(offered[i])))
                .build(k)
                .key(key);
            named(&name, t).child(el().grow(1.0).min_w(0.0).child(control))
        }
        (ParamKind::Color, Value::Color(c)) => named(&name, t).child(swatch(id, 0, name.clone(), c, picked(0), t)),
        (ParamKind::Colors { min, max }, Value::Colors(stops)) => {
            let mut line = row().gap(6.0).center_y().role("radiogroup").label(name.clone());
            for (i, c) in stops.as_slice().iter().enumerate() {
                line = line.child(swatch(id, i, format!("{name} {}", i + 1), *c, picked(i), t));
            }
            let step = |glyph, says: &str, more: bool, can: bool| {
                icons::button(glyph, says)
                    .variant(IconButtonVariant::GhostMuted)
                    .control_size(ControlSize::Mini)
                    .disabled(!can)
                    .on_press(move |s: &mut State| resize(s, id, more))
                    .build(k)
                    .key(format!("{key}-{}", if more { "more" } else { "fewer" }))
            };
            let n = stops.len();
            named(&name, t).child(line).child(spacer()).child(step(&icons::MINUS, "Remove the last color", false, n > min.max(1))).child(step(&icons::PLUS, "Add a color", true, n < max))
        }
        (ParamKind::Point, Value::Point(p)) => {
            let axis = |i: usize, says: &str| {
                let text = shown(p[i], 0.01, Unit::Fraction);
                let set = move |s: &mut State, v: f32| set_axis(s, id, i, v);
                slide(format!("{key}-{i}"), &format!("{name} {says}"), p[i], (0.0, 1.0, 0.01), text, set, t, k)
            };
            col().w_full().gap(4.0).child(axis(0, "across")).child(axis(1, "down"))
        }
        // A list of points has no control yet; a theme's file can still say them.
        _ => return None,
    })
}

const TILE_W: f32 = 92.0;

fn tile(key: &str, name: &str, help: &str, on: bool, picture: El, t: &Tokens) -> El {
    let frame = el().w_full().h(50.0).radius(8.0).clip_rounded(8.0).child(picture);
    col()
        .key(key.to_owned())
        .w(TILE_W)
        .gap(4.0)
        .role("radio")
        .label(name.to_owned())
        .help(help.to_owned())
        .checked(on)
        .focusable(true)
        .child(el().w_full().padding(2.0).radius(10.0).border(2.0, if on { t.brand } else { rune::color::Color::TRANSPARENT }).child(frame))
        .child(label(name.to_owned(), 11.5, if on { 600.0 } else { 450.0 }, if on { t.text } else { t.dim }).truncate().px(4.0))
        .touch(t)
}

fn style_tile(e: &Editor, style: &'static StyleInfo, moving: bool, t: &Tokens) -> El {
    let on = e.draft.shader.is_none() && e.draft.scene.is_some_and(|l| l.dark.info().id == style.id);
    let look: Look = e.draft.scene.filter(|_| on).unwrap_or_else(|| scene::in_colors(style, &e.draft.dark, &e.draft.light));
    let picture = crate::metal::scene(&format!("style {}", style.id), look, e.dark, moving);
    let id = style.id;
    tile(&format!("scene-style-{id}"), &american(style.name), &american(style.summary), on, picture, t).on_press(move |s: &mut State| pick_style(s, Some(id)))
}

fn shader_tile(e: &Editor, i: usize, moving: bool, t: &Tokens) -> El {
    let (name, about, _) = shader::STARTERS[i];
    let on = e.draft.shader.as_ref().is_some_and(|shader| shader.starter_index() == Some(i));
    let p = e.draft.palette(e.dark);
    let starter = Shader::starter(i, &e.draft.dark, &e.draft.light);
    // Bento's own, so it is on no trial, but a run with no shaders draws none, and one a
    // launch ended on stays out here as well.
    let picture = theme::trial::allows(starter.mark()).then(|| starter.el(theme::c(p.bg), theme::c(p.accent), e.dark, moving)).flatten();
    tile(&format!("scene-shader-{i}"), name, about, on, el().w_full().h_full().children(picture), t).on_press(move |s: &mut State| pick_shader(s, i))
}

/// The shader a theme's author wrote, as a tile beside the ones it can start from.
fn own_shader_tile(e: &Editor, own: &Shader, moving: bool, t: &Tokens) -> El {
    let p = e.draft.palette(e.dark);
    let on = e.draft.shader.as_ref() == Some(own);
    // Its code runs only while it is the theme's background: the window draws it then.
    let picture = on.then(|| crate::backdrop::motion(super::DRAFT_SCENE, theme::Motion::Shader(own), theme::c(p.bg), theme::c(p.accent), e.dark, moving)).flatten();
    tile("scene-shader-own", "Yours", "The shader this theme came with", on, el().w_full().h_full().fill(theme::c(p.bg)).children(picture), t).on_press(pick_own_shader)
}

/// Where a shader lives and what is wrong with it: its code is edited in its file.
fn shader_file(e: &Editor, own: &Shader, t: &Tokens, k: &Kit) -> El {
    let name = own.file.as_deref().unwrap_or("theme.json");
    let mut line = row().key("scene-shader-file").w_full().h(28.0).gap(8.0).center_y().child(rune::icon(&icons::CODE, 14.0).color(t.dim)).child(mono(name.to_owned(), 12.0, t.text));
    if !e.new {
        let (id, shows) = (e.draft.id.clone(), if cfg!(target_os = "macos") { "Show in Finder" } else { "Show in its folder" });
        line = line.child(icons::button(&icons::FOLDER, shows).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Mini).on_press(move |s: &mut State| super::themes::show_folder(s, &id)).build(k).key("scene-shader-folder"));
    }
    let problem = own.error.as_deref().or(super::themes::left_out(&e.draft));
    let problem = problem.map(|why| row().key("scene-shader-problem").w_full().gap(8.0).child(rune::icon(&icons::WARNING, 14.0).color(t.gated)).child(label(why.to_owned(), 12.0, 450.0, t.text).wrap().shrink()));
    col().key("scene-settings").w_full().gap(6.0).child(line).children(problem)
}

/// The tab's left side: the styles, then the picked one's settings.
pub fn view(e: &Editor, t: &Tokens, k: &Kit) -> El {
    let moving = crate::backdrop::moves(t.still, true);
    let still = el().w_full().h_full().fill(theme::c(e.draft.palette(e.dark).bg)).border(1.0, t.line).radius(8.0);
    let mut styles = row().key("scene-styles").w_full().gaps(8.0, 6.0).flex_wrap().role("radiogroup").label("Background");
    styles = styles.child(tile("scene-style-none", "Still", "No moving background: the theme's own color", e.draft.motion().is_none(), still, t).on_press(|s: &mut State| pick_style(s, None)));
    for style in scene::styles() {
        styles = styles.child(style_tile(e, style, moving, t));
    }
    let mut shaders = row().key("scene-shaders").w_full().gaps(8.0, 6.0).flex_wrap().role("radiogroup").label("Shaders");
    for i in 0..shader::STARTERS.len() {
        shaders = shaders.child(shader_tile(e, i, moving, t));
    }
    let own = e.draft.shader.as_ref();
    shaders = shaders.children(e.own.as_ref().map(|shader| own_shader_tile(e, shader, moving, t)));
    let shaders = col().w_full().gap(6.0).child(label("Shaders", 11.5, 550.0, t.dim)).child(shaders);
    let mut out = col().key("scene-editor").grow(1.0).shrink().min_w(0.0).gap(14.0).child(styles).child(shaders).children(own.map(|shader| shader_file(e, shader, t, k)));
    if let Some(look) = e.draft.scene {
        let fill = look.fill(e.dark);
        let opacity = slide("scene-opacity".to_owned(), "Opacity", fill.intensity, (0.0, 1.0, 0.01), shown(fill.intensity, 0.01, Unit::Fraction), set_opacity, t, k);
        let settings = fill.info().params.iter().filter_map(|p| setting(e, &fill, p, t, k));
        out = out.child(col().key("scene-settings").w_full().gap(4.0).child(opacity).children(settings));
    }
    out
}

/// The color the wheel holds on this tab, as sRGB hex.
pub fn value(e: &Editor) -> Option<u32> {
    scene::color(&e.draft.scene?.fill(e.dark), e.place.0, e.place.1).map(Rgb::hex)
}

pub fn set_value(e: &mut Editor, v: u32) {
    let (dark, (id, i)) = (e.dark, e.place);
    if let Some(look) = e.draft.scene.as_mut() {
        scene::set_color(look.fill_mut(dark), id, i, rgb(v));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::custom::Custom;

    #[test]
    fn a_theme_moves_with_a_style_or_a_shader_never_both() {
        let mut s = editing();
        pick_style(&mut s, Some("waves"));
        pick_shader(&mut s, 1);
        let e = s.settings.editor.as_ref().unwrap();
        let shader = e.draft.shader.as_ref().unwrap();
        assert!(e.draft.scene.is_none() && shader.unsaved && shader.starter_index() == Some(1) && shader.error.is_none());
        assert_eq!(shader.dark[0], e.draft.dark.accent);
        pick_style(&mut s, Some("waves"));
        let e = s.settings.editor.as_ref().unwrap();
        assert!(e.draft.shader.is_none() && e.draft.scene.is_some());
        pick_shader(&mut s, 0);
        pick_style(&mut s, None);
        assert!(s.settings.editor.as_ref().unwrap().draft.motion().is_none());
        // The shader a theme came with stays on offer while others are tried.
        let own = Shader::new("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> { return bento_bg(); }", None, vec![], vec![], vec![]);
        s.settings.editor.as_mut().unwrap().own = Some(own.clone());
        pick_shader(&mut s, 2);
        pick_own_shader(&mut s);
        assert_eq!(s.settings.editor.as_ref().unwrap().draft.shader, Some(own));
    }

    fn editing() -> State {
        let mut s = State::new();
        theme_editor::create(&mut s, "nord", true);
        s.settings.editor.as_mut().unwrap().tab = theme_editor::Tab::Background;
        s
    }

    fn look(s: &State) -> Look {
        s.settings.editor.as_ref().unwrap().draft.scene.unwrap()
    }

    #[test]
    fn a_picked_style_starts_in_the_themes_colors_and_still_removes_it() {
        let mut s = editing();
        assert!(s.settings.editor.as_ref().unwrap().draft.scene.is_none());
        pick_style(&mut s, Some("waves"));
        let nord = Custom::based_on(String::new(), String::new(), "nord");
        assert_eq!(look(&s), scene::in_colors(rune_fx::fill_style("waves").unwrap(), &nord.dark, &nord.light));
        assert_eq!(s.settings.editor.as_ref().unwrap().place, ("colors", 0));
        set_both(&mut s, "speed", Value::Number(0.5));
        pick_style(&mut s, Some("waves"));
        assert_eq!(look(&s).dark.get("speed"), Some(Value::Number(0.5)), "picking the style in use keeps its settings");
        pick_style(&mut s, None);
        assert!(s.settings.editor.as_ref().unwrap().draft.scene.is_none());
    }

    #[test]
    fn motion_is_shared_and_a_color_belongs_to_its_variant() {
        let mut s = editing();
        pick_style(&mut s, Some("swirl"));
        let before = look(&s);
        set_both(&mut s, "twist", Value::Number(1.5));
        set_opacity(&mut s, 0.4);
        pick_color(&mut s, "colors", 1);
        theme_editor::set_hsv(&mut s, rune_kit::Hsv::from_hex("#112233").unwrap());
        let after = look(&s);
        assert_eq!((after.dark.get("twist"), after.light.get("twist")), (Some(Value::Number(1.5)), Some(Value::Number(1.5))));
        assert_eq!((after.dark.intensity, after.light.intensity), (0.4, 0.4));
        assert_eq!(scene::color(&after.dark, "colors", 1).map(Rgb::hex), Some(0x112233));
        assert_eq!(after.light.get("colors"), before.light.get("colors"));
        assert_eq!(s.settings.theme_code.text, "#112233");
    }

    #[test]
    fn a_background_is_never_given_an_input_it_cannot_read() {
        let mut s = editing();
        pick_style(&mut s, Some("dither"));
        let before = look(&s);
        let Some(ParamKind::Choice(inputs)) = before.dark.info().params.iter().find(|p| p.id == "input").map(|p| p.kind) else { panic!("dither has an input") };
        set_both(&mut s, "input", Value::Choice(inputs.iter().position(|c| c.id == "backdrop").unwrap()));
        assert_eq!(look(&s), before);
    }

    #[test]
    fn a_new_theme_from_an_animated_one_carries_its_scene() {
        let mut s = State::new();
        theme_editor::create(&mut s, "tide", true);
        assert_eq!(s.settings.editor.as_ref().unwrap().draft.scene, crate::theme::look("tide", &[]));
    }

    #[test]
    fn the_wheel_keeps_a_color_when_the_other_variant_has_fewer() {
        let mut s = editing();
        pick_style(&mut s, Some("swirl"));
        resize(&mut s, "colors", true);
        let last = s.settings.editor.as_ref().unwrap().place;
        theme_editor::pick_tab(&mut s, theme_editor::Tab::Colors);
        theme_editor::pick_variant(&mut s, false);
        theme_editor::pick_tab(&mut s, theme_editor::Tab::Background);
        let e = s.settings.editor.as_ref().unwrap();
        assert!(last.1 > 0 && e.place == ("colors", 0) && value(e).is_some());
    }

    #[test]
    fn one_axis_of_a_point_leaves_each_variants_other_axis() {
        let mut s = editing();
        pick_style(&mut s, Some("grain_gradient"));
        let e = s.settings.editor.as_mut().unwrap();
        let scene = e.draft.scene.as_mut().unwrap();
        scene.dark.set("center", Value::Point([0.2, 0.3]));
        scene.light.set("center", Value::Point([0.8, 0.7]));
        set_axis(&mut s, "center", 0, 0.5);
        assert_eq!((look(&s).dark.get("center"), look(&s).light.get("center")), (Some(Value::Point([0.5, 0.3])), Some(Value::Point([0.5, 0.7]))));
    }

    #[test]
    fn a_slider_keeps_a_files_value_in_reach_while_it_is_dragged() {
        let mut s = State::new();
        theme_editor::create(&mut s, "acrylic", true);
        let e = s.settings.editor.as_ref().unwrap();
        assert_eq!(reach(e, "scale", 520.0, (16.0, 480.0)), (16.0, 520.0));
        set_both(&mut s, "scale", Value::Number(300.0));
        assert_eq!(reach(s.settings.editor.as_ref().unwrap(), "scale", 300.0, (16.0, 480.0)), (16.0, 520.0));
    }

    #[test]
    fn a_small_fraction_does_not_read_as_nothing() {
        assert_eq!((shown(0.004, 0.001, Unit::Fraction), shown(0.045, 0.005, Unit::Fraction), shown(0.42, 0.01, Unit::Fraction)), ("0.4%".to_owned(), "4.5%".to_owned(), "42%".to_owned()));
    }

    #[test]
    fn a_list_of_colors_grows_and_shrinks_within_its_bounds() {
        let mut s = editing();
        pick_style(&mut s, Some("swirl"));
        let count = |s: &State| match look(s).dark.get("colors") {
            Some(Value::Colors(c)) => c.len(),
            _ => 0,
        };
        let start = count(&s);
        for _ in 0..10 {
            resize(&mut s, "colors", true);
        }
        assert_eq!((count(&s), s.settings.editor.as_ref().unwrap().place), (rune_fx::MAX_STOPS, ("colors", rune_fx::MAX_STOPS - 1)));
        for _ in 0..10 {
            resize(&mut s, "colors", false);
        }
        assert!(count(&s) >= 1 && count(&s) < start);
        assert!(value(s.settings.editor.as_ref().unwrap()).is_some(), "the wheel still holds a color that exists");
        assert_eq!(match look(&s).light.get("colors") { Some(Value::Colors(c)) => c.len(), _ => 0 }, start, "the other variant keeps its own list");
    }
}
