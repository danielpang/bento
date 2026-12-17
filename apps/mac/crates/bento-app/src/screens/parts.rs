//! Small pieces several screens use: the metal key, the status pill, section labels.

use rune::{El, Tx, el, row};

use crate::metal::{self, face};
use crate::model::Status;
use crate::state::State;
use crate::theme::{Tokens, label};

/// The one primary action in a view: a domed metal key. `None` draws it disabled.
pub fn key(name: &str, material: u32, t: &Tokens, on_press: Option<impl Fn(&mut State, &mut Tx) + 'static>) -> El {
    let k = row()
        .h(30.0)
        .px(14.0)
        .radius(9.0)
        .center()
        .role("button")
        .label(name)
        .child(face(material, 0.0, 9.0))
        .child(label(name.to_owned(), 13.0, 600.0, t.on_key(material)));
    match on_press {
        Some(f) => k.focusable(true).press_scale(0.97).on_press_tx(f),
        // Dimmed for the eye, and disabled for VoiceOver, which opacity alone does not reach.
        None => k.opacity(0.45).disabled(true),
    }
}

/// The copper key for a dialog's or form's confirming button. `enabled` false
/// draws it disabled.
pub fn primary(name: &str, t: &Tokens, enabled: bool, on_press: impl Fn(&mut State, &mut Tx) + 'static) -> El {
    key(name, metal::KEY, t, enabled.then_some(on_press))
}

/// A press handler that needs no `Tx`, for `primary`.
pub fn tx(f: impl Fn(&mut State) + 'static) -> impl Fn(&mut State, &mut Tx) + 'static {
    move |s: &mut State, _: &mut Tx| f(s)
}

pub fn status_color(st: Status, t: &Tokens) -> rune::color::Color {
    match st {
        Status::Idle => t.idle,
        Status::Running => t.running,
        Status::Gated => t.gated,
        Status::Failed => t.failed,
        Status::Succeeded => t.succeeded,
    }
}

/// The one status pill: a coloured dot and the state in words, capitalised.
pub fn pill(word: &str, color: rune::color::Color, t: &Tokens) -> El {
    row()
        .key("status-pill")
        .h(20.0)
        .px(8.0)
        .gap(6.0)
        .radius(10.0)
        .center_y()
        .border(1.0, t.line)
        .child(el().size(7.0, 7.0).radius(3.5).fill(color))
        .child(label(word.to_owned(), 11.0, 450.0, t.dim))
}

/// A chord as keycaps: single glyphs sit in squares so columns of modifiers line up.
pub fn keycaps(chord: &str, t: &Tokens) -> El {
    let mut r = row().gap(3.0).center_y().a11y_hidden();
    for cap in crate::shortcuts::keycaps(chord) {
        let one = cap.chars().count() == 1;
        let mut c = row().h(18.0).min_w(18.0).radius(5.0).center().fill(t.raised).border(1.0, t.line);
        if !one {
            c = c.px(5.0);
        }
        r = r.child(c.child(label(cap, 11.0, 530.0, t.dim)));
    }
    r
}

/// Under a composer: the chord that sends it, or what it is busy doing.
pub fn send_hint(busy: Option<&str>, t: &Tokens) -> El {
    match busy {
        Some(words) => label(words.to_owned(), 11.5, 400.0, t.faint),
        None => row().gap(6.0).center_y().child(keycaps("cmd+enter", t)).child(label("to send", 11.5, 400.0, t.faint)),
    }
}

/// A live figure: its digits roll when it changes, at one width each so nothing beside it moves.
pub fn rolling(key: impl Into<String>, value: String, font: rune::TextStyle, color: rune::color::Color, t: &Tokens) -> El {
    rune_kit::RollingText::new(key, value)
        .font(font.features("\"tnum\""))
        .color(color)
        .spring(rune::Spring::new(0.36, 0.0))
        .build(&crate::theme::kit(t))
}

/// A working agent's label: a band of light crosses it, then rests out of sight. Reduce
/// Motion leaves the plain label, since a held sweep would park the light mid word.
pub fn live_label(words: impl Into<String>, size: f32, weight: f32, t: &Tokens) -> El {
    const SPEED: f32 = 70.0;
    const PAUSE: f64 = 0.7;
    let words = words.into();
    let font = rune::TextStyle::new(size, weight);
    let base = rune::text(words.clone()).font(font).color(t.dim);
    if t.still {
        return base;
    }
    let w = rune::text::measure(&words, &[], font, None).0;
    let band = (w * 0.4).max(28.0);
    let pass = f64::from((w + band) / SPEED);
    let period = pass + PAUSE;
    let (x0, x1) = (-band, -band + (w + band) * (period / pass) as f32);
    let slide = |from: f32, to: f32| rune::LoopSpec::slide(period, [from, 0.0], [to, 0.0]).easing(rune::Easing::LINEAR);
    // The window slides one way and the bright copy inside it slides back, so the copy stays on the label.
    let lit = el()
        .absolute(0.0, 0.0)
        .w(band)
        .h_full()
        .looping(slide(-x0 / band, -x1 / band))
        .child(rune::text(words).font(font).color(t.text).absolute(0.0, 0.0));
    let window = el().absolute(0.0, 0.0).w(band).h_full().clip_fade(band / 2.0, 0.0, band / 2.0, 0.0).looping(slide(x0 / band, x1 / band)).a11y_hidden().child(lit);
    row().child(base).child(window)
}

/// A run of tool calls where it cannot be opened: the drawer's closed row, without its arrow.
pub fn tool_summary(count: usize, line: String, t: &Tokens, k: &rune_kit::Kit) -> El {
    rune::col()
        .w_full()
        .gap(2.0)
        .child(row().gap(6.0).center_y().child(label("Tool calls", 11.5, 500.0, t.dim)).child(label(count.to_string(), 11.5, 400.0, t.faint)))
        .child(crate::theme::mono(line, 11.0, t.faint).wrap().selectable(true).selection_color(k.selection()))
}

/// Said beside a session's card, whose agent works while the card sits in the
/// backlog, in no stage.
pub const NO_STAGE: &str = "No stage";

pub fn no_stage_chip(t: &Tokens) -> El {
    label(NO_STAGE, 11.0, 500.0, t.faint).px(7.0).py(2.0).radius(9.0).border(1.0, t.line).key("no-stage")
}

/// The material and flow that say what a card is doing.
pub fn metal_of(st: Status) -> (u32, f32) {
    match st {
        Status::Running => (metal::CHROME, 1.0),
        Status::Gated => (metal::GOLD, 0.0),
        _ => (metal::GUNMETAL, 0.0),
    }
}

pub fn section(name: &str, t: &Tokens) -> El {
    el().key(format!("section-{name}")).pt(18.0).pb(6.0).px(10.0).child(label(name.to_owned(), 11.0, 500.0, t.faint))
}

/// The plus that attaches files, for the left of a chat composer.
pub fn attach_button(key: &str, disabled: bool, k: &rune_kit::Kit, on_press: impl Fn(&mut State, &mut Tx) + 'static) -> El {
    crate::icons::button(&crate::icons::ATTACH, "Attach files")
        .variant(rune_kit::IconButtonVariant::GhostMuted)
        .disabled(disabled)
        .on_press_tx(on_press)
        .build(k)
        .size(28.0, 28.0)
        .radius(8.0)
        .key(key.to_owned())
}

/// A chat composer's box: the attach plus, a plain `TextArea` grown from one
/// line, and the send keys. One line tall they share a center line; a longer
/// message grows up from the buttons, which stay at the bottom.
pub fn chat_box(attach: El, field: El, keys: El, k: &rune_kit::Kit, focused: bool) -> El {
    let shell = row()
        .px(7.0)
        .gap(2.0)
        .w_full()
        .min_h(46.0)
        .radius(k.radius.md)
        .fill(k.c.bg_base)
        .child(row().self_end().pb(9.0).child(attach))
        .child(field.self_center().grow(1.0).shrink().min_w(0.0))
        .child(row().self_end().pb(8.0).child(keys));
    if focused { shell.outline(1.0, -1.0, k.c.border_focus) } else { k.elevate(shell, k.elevation.input()) }
}
