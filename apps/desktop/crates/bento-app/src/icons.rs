//! The app's icons, and the two buttons that carry one. An action with a
//! universally read sign is an icon, with its name kept for VoiceOver and the
//! tooltip. Any other action keeps its words.

use rune::{El, Icon, Tx, icon, row};
use rune_kit::{IconButton, IconButtonVariant};

use crate::metal::face;
use crate::state::State;
use crate::theme::Tokens;

macro_rules! glyph {
    ($id:ident, $name:literal, $body:literal) => {
        pub static $id: Icon = Icon { name: $name, view: 16.0, body: $body };
    };
}

glyph!(VIEW, "bento-view", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none"><rect x="2.5" y="3" width="11" height="10" rx="2"/><path d="M2.5 6.5H13.5M7 6.5V13"/></g>"#);
glyph!(SEND, "bento-send", r#"<path d="M8 13V3.5M3.5 8L8 3.5L12.5 8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>"#);
glyph!(CLOSE, "bento-close", r#"<path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#);
glyph!(PLUS, "bento-plus", r#"<path d="M8 3V13M3 8H13" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>"#);
glyph!(MINUS, "bento-minus", r#"<path d="M3 8H13" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>"#);
glyph!(NEW_CHAT, "bento-new-chat", r#"<path d="M7.5 3H4.2C3.5 3 3 3.5 3 4.2V11.8C3 12.5 3.5 13 4.2 13H11.8C12.5 13 13 12.5 13 11.8V8.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" fill="none"/><path d="M11.5 2.7L13.3 4.5L8.4 9.4L6.2 9.8L6.6 7.6Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#);
glyph!(SWITCH, "bento-switch", r#"<path d="M3 5.5H12.5M10 3L12.5 5.5L10 8M13 10.5H3.5M6 8L3.5 10.5L6 13" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(STOP, "bento-stop", r#"<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/>"#);
glyph!(PAUSE, "bento-pause", r#"<rect x="4.5" y="3.5" width="2.5" height="9" rx="0.8" fill="currentColor"/><rect x="9" y="3.5" width="2.5" height="9" rx="0.8" fill="currentColor"/>"#);
glyph!(PLAY, "bento-play", r#"<path d="M5 3.5L12.5 8L5 12.5Z" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/>"#);
glyph!(RETRY, "bento-retry", r#"<path d="M12.5 8A4.5 4.5 0 1 1 11.2 4.8M12.5 2.5V5H10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(STAR, "bento-star", r#"<path d="M8 2.3L9.7 6L13.7 6.4L10.7 9.1L11.6 13L8 11L4.4 13L5.3 9.1L2.3 6.4L6.3 6Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="none"/>"#);
glyph!(STAR_ON, "bento-star-on", r#"<path d="M8 2.3L9.7 6L13.7 6.4L10.7 9.1L11.6 13L8 11L4.4 13L5.3 9.1L2.3 6.4L6.3 6Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round" fill="currentColor"/>"#);
glyph!(WARNING, "bento-warning", r#"<path d="M8 2.6L14 13H2Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/><path d="M8 6.5V9.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><circle cx="8" cy="11.2" r="0.8" fill="currentColor"/>"#);
glyph!(EDIT, "bento-edit", r#"<path d="M10.5 3L13 5.5L6 12.5H3.5V10L10.5 3Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#);
glyph!(REMOVE, "bento-remove", r#"<path d="M3 4.5H13M6.5 4.5V3H9.5V4.5M4.5 4.5L5.2 13H10.8L11.5 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(BACK, "bento-back", r#"<path d="M13 8H3.5M7.5 4L3.5 8L7.5 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(DOWN, "bento-down", r#"<path d="M8 3V12.5M3.5 8L8 12.5L12.5 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(DOWNLOAD, "bento-download", r#"<path d="M8 2.5V10M4.5 6.5L8 10L11.5 6.5M3 13H13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(OPEN, "bento-open", r#"<path d="M9 3H13V7M13 3L7.5 8.5M11 9.5V12.5C11 12.8 10.8 13 10.5 13H3.5C3.2 13 3 12.8 3 12.5V5.5C3 5.2 3.2 5 3.5 5H6.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(MORE, "bento-more", r#"<circle cx="3.5" cy="8" r="1.25" fill="currentColor"/><circle cx="8" cy="8" r="1.25" fill="currentColor"/><circle cx="12.5" cy="8" r="1.25" fill="currentColor"/>"#);
glyph!(EXPAND, "bento-expand", r#"<path d="M9.5 3H13V6.5M13 3L9 7M6.5 13H3V9.5M3 13L7 9" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(COPY, "bento-copy", r#"<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M10.5 3.5V3.2C10.5 2.8 10.2 2.5 9.8 2.5H3.7C3.3 2.5 3 2.8 3 3.2V9.3C3 9.7 3.3 10 3.7 10H3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" fill="none"/>"#);
glyph!(CHAT, "bento-chat", r#"<path d="M3 4.2C3 3.5 3.5 3 4.2 3H11.8C12.5 3 13 3.5 13 4.2V9.8C13 10.5 12.5 11 11.8 11H7L4.5 13V11H4.2C3.5 11 3 10.5 3 9.8Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#);
glyph!(GIT, "bento-git", r#"<circle cx="5" cy="3.75" r="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><circle cx="5" cy="12.25" r="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><circle cx="11" cy="5.75" r="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M5 5.25V10.75M11 7.25C11 9.5 8 9.5 5.6 10.9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" fill="none"/>"#);
glyph!(MERGE, "bento-merge", r#"<circle cx="4.5" cy="4" r="1.6" stroke="currentColor" stroke-width="1.4" fill="none"/><circle cx="11.5" cy="11.5" r="1.6" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M4.5 5.6V13M4.5 6C4.5 9.5 7 11.5 9.9 11.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" fill="none"/>"#);
glyph!(FEEDBACK, "bento-feedback", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M2.5 6.5V9.5H4.5L10.5 12.5V3.5L4.5 6.5Z"/><path d="M4.5 9.5L5.5 13.5H7L6.3 10.4"/><path d="M12.8 6.3C13.4 7.2 13.4 8.8 12.8 9.7"/></g>"#);
glyph!(ARCHIVE, "bento-archive", r#"<g stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="2.5" y="3" width="11" height="3" rx="0.8"/><path d="M3.5 6V12.2C3.5 12.6 3.9 13 4.3 13H11.7C12.1 13 12.5 12.6 12.5 12.2V6M6.5 8.5H9.5"/></g>"#);
glyph!(SEARCH, "bento-search", r#"<circle cx="7" cy="7" r="4" stroke="currentColor" stroke-width="1.5" fill="none"/><path d="M10 10L13 13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#);

glyph!(ATTACH, "bento-attach", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"><circle cx="8" cy="8" r="6"/><path d="M8 5.2V10.8M5.2 8H10.8"/></g>"#);

glyph!(GLOBE, "bento-globe", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"><circle cx="8" cy="8" r="6"/><path d="M2.2 8H13.8M8 2C10 4 10.6 6 10.6 8C10.6 10 10 12 8 14C6 12 5.4 10 5.4 8C5.4 6 6 4 8 2Z"/></g>"#);
glyph!(POINTER, "bento-pointer", r#"<path d="M3.2 3.2L13.2 6.9L8.9 8.9L6.9 13.2Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none"/>"#);
glyph!(FORWARD, "bento-forward", r#"<path d="M3 8H12.5M8.5 4L12.5 8L8.5 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(IMAGE, "bento-image", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="2.25" y="2.75" width="11.5" height="10.5" rx="1.6"/><circle cx="5.75" cy="6.25" r="1.1"/><path d="M2.6 12.6L7.4 8.2C7.9 7.8 8.6 7.8 9.1 8.2L13.6 12.2"/></g>"#);
glyph!(AUDIO, "bento-audio", r#"<path d="M2.5 7V9M5 5V11M7.5 3V13M10 5.5V10.5M12.5 7V9M14.5 7.75V8.25" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"/>"#);
glyph!(PDF, "bento-pdf", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M9.5 1.75H4.5C3.8 1.75 3.25 2.3 3.25 3V13C3.25 13.7 3.8 14.25 4.5 14.25H11.5C12.2 14.25 12.75 13.7 12.75 13V5Z"/><path d="M9.5 1.75V5H12.75"/><path d="M5.75 8.5H10.25M5.75 11H8.75"/></g>"#);
glyph!(CHEVRON, "bento-chevron", r#"<path d="M6 3.5L10.5 8L6 12.5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(AGENT, "bento-agent", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 5V2.5M6.2 8.8V9.4M9.8 8.8V9.4"/></g>"#);
glyph!(BOOK, "bento-book", r#"<path d="M8 4.5C6.8 3.5 4.9 3 2.5 3V12C4.9 12 6.8 12.5 8 13.5C9.2 12.5 11.1 12 13.5 12V3C11.1 3 9.2 3.5 8 4.5ZM8 4.5V13.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(CODE, "bento-code", r#"<path d="M5.5 4.5L2 8L5.5 11.5M10.5 4.5L14 8L10.5 11.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(FOLDER, "bento-folder", r#"<path d="M2 4.5C2 3.9 2.4 3.5 3 3.5H6.2L7.7 5H13C13.6 5 14 5.4 14 6V11.5C14 12.1 13.6 12.5 13 12.5H3C2.4 12.5 2 12.1 2 11.5Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none"/>"#);
glyph!(TICKET, "bento-ticket", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><circle cx="8" cy="8" r="5.5"/><path d="M5.6 8.2L7.3 9.9L10.5 6.4"/></g>"#);
glyph!(PLUG, "bento-plug", r#"<path d="M6 2.5V5.5M10 2.5V5.5M4.5 5.5H11.5V8C11.5 9.9 9.9 11.5 8 11.5C6.1 11.5 4.5 9.9 4.5 8ZM8 11.5V14" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(SLIDERS, "bento-sliders", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"><path d="M2.5 5H8M11.5 5H13.5M2.5 11H4.5M8 11H13.5"/><circle cx="9.75" cy="5" r="1.75"/><circle cx="6.25" cy="11" r="1.75"/></g>"#);
glyph!(LAPTOP, "bento-laptop", r#"<path d="M3.5 4C3.5 3.4 3.9 3 4.5 3H11.5C12.1 3 12.5 3.4 12.5 4V10H3.5ZM1.5 12.5H14.5" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(SOLID, "bento-solid", r#"<rect x="3" y="3" width="10" height="10" rx="2.5" fill="currentColor"/>"#);
glyph!(SCENE, "bento-scene", r#"<path d="M8 2.5L9.3 6.7L13.5 8L9.3 9.3L8 13.5L6.7 9.3L2.5 8L6.7 6.7Z" fill="currentColor"/>"#);
glyph!(GLASS, "bento-glass", r#"<rect x="2.75" y="2.75" width="10.5" height="10.5" rx="3" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M5.5 9.5L9.5 5.5M7.5 10.5L10.5 7.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" opacity="0.7"/>"#);
glyph!(SUN, "bento-sun", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"><circle cx="8" cy="8" r="2.75"/><path d="M8 1.75V3M8 13V14.25M1.75 8H3M13 8H14.25M3.6 3.6L4.45 4.45M11.55 11.55L12.4 12.4M3.6 12.4L4.45 11.55M11.55 4.45L12.4 3.6"/></g>"#);
glyph!(MOON, "bento-moon", r#"<path d="M13 9.6A5.25 5.25 0 1 1 6.4 3A4.25 4.25 0 0 0 13 9.6Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" fill="none"/>"#);
glyph!(CHECK, "bento-check", r#"<path d="M3.5 8.5L6.5 11.5L12.5 4.5" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(PALETTE, "bento-palette", r#"<g stroke="currentColor" stroke-width="1.5" fill="none"><circle cx="8" cy="8" r="5.5"/><path d="M8 2.5V13.5" /><path d="M8 2.5A5.5 5.5 0 0 1 8 13.5Z" fill="currentColor"/></g>"#);
glyph!(KEYBOARD, "bento-keyboard", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="1.5" y="4" width="13" height="8" rx="1.5"/><path d="M4.5 7H4.6M8 7H8.1M11.5 7H11.6M5.5 9.5H10.5"/></g>"#);
glyph!(PERSON, "bento-person", r#"<g stroke="currentColor" stroke-width="1.5" stroke-linecap="round" fill="none"><circle cx="8" cy="5.5" r="2.5"/><path d="M3 13.5C3.4 11.1 5.5 9.8 8 9.8C10.5 9.8 12.6 11.1 13 13.5"/></g>"#);
glyph!(BOARD, "bento-board", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="2" y="2" width="5" height="12" rx="1"/><rect x="9" y="2" width="5" height="7" rx="1"/></g>"#);
glyph!(PROJECT, "bento-project", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M2 2.5H11V8.5H6L3.5 11V8.5H2Z"/><path d="M13.5 6V12H12.5V14L10 12H7.5"/></g>"#);
glyph!(SESSIONS, "bento-sessions", r#"<path d="M2 3H14V11H7L4 14V11H2Z" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(ARTIFACTS, "bento-artifacts", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M4 2H9L12 5V14H4Z"/><path d="M9 2V5H12"/></g>"#);
glyph!(SWARMS, "bento-swarms", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><circle cx="8" cy="3.5" r="1.5"/><circle cx="3.5" cy="12" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/><path d="M8 5V8M8 8L4 10.6M8 8L12 10.6"/></g>"#);
glyph!(ANALYTICS, "bento-analytics", r#"<path d="M2 14H14M4 11V7M8 11V3M12 11V8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
// A gear, eight teeth round a hub: spokes round a dot read as the sun.
glyph!(SETTINGS, "bento-settings", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M6.52 3.22L6.69 1.53L9.31 1.53L9.48 3.22L10.33 3.58L11.65 2.50L13.50 4.35L12.42 5.67L12.78 6.52L14.47 6.69L14.47 9.31L12.78 9.48L12.42 10.33L13.50 11.65L11.65 13.50L10.33 12.42L9.48 12.78L9.31 14.47L6.69 14.47L6.52 12.78L5.67 12.42L4.35 13.50L2.50 11.65L3.58 10.33L3.22 9.48L1.53 9.31L1.53 6.69L3.22 6.52L3.58 5.67L2.50 4.35L4.35 2.50L5.67 3.58Z"/><circle cx="8" cy="8" r="2.1"/></g>"#);

/// A view's one primary action as an icon on the metal key. `name` is for
/// VoiceOver and the tooltip. `None` draws it disabled.
pub fn key(glyph: &'static Icon, name: &str, material: u32, t: &Tokens, on_press: Option<impl Fn(&mut State, &mut Tx) + 'static>) -> El {
    sized_key(glyph, name, material, t, on_press, (40.0, 30.0, 9.0, 16.0))
}

/// The same key at a sidebar row's scale.
pub fn small_key(glyph: &'static Icon, name: &str, material: u32, t: &Tokens, on_press: Option<impl Fn(&mut State, &mut Tx) + 'static>) -> El {
    sized_key(glyph, name, material, t, on_press, (30.0, 24.0, 7.0, 13.0))
}

fn sized_key(glyph: &'static Icon, name: &str, material: u32, t: &Tokens, on_press: Option<impl Fn(&mut State, &mut Tx) + 'static>, (w, h, radius, glyph_size): (f32, f32, f32, f32)) -> El {
    let k = row()
        .size(w, h)
        .radius(radius)
        .center()
        .role("button")
        .label(name)
        .help(name)
        .child(face(material, 0.0, radius))
        .child(icon(glyph, glyph_size).color(t.on_key(material)));
    match on_press {
        Some(f) => k.focusable(true).press_scale(0.97).on_press(f),
        // Dimmed for the eye, and disabled for VoiceOver, which opacity alone does not reach.
        None => k.opacity(0.45).disabled(true),
    }
}

pub fn merged(t: &Tokens) -> El {
    icon(&MERGE, 14.0).color(t.succeeded).role("img").label("Merged").help("Merged")
}

/// A disclosure arrow: it points right when shut and turns down as it opens.
pub fn chevron(open: bool, size: f32, color: rune::color::Color) -> El {
    icon(&CHEVRON, size)
        .key("chevron")
        .color(color)
        .rotate(if open { std::f32::consts::FRAC_PI_2 } else { 0.0 })
        .rotate_motion(rune::Spring::new(0.2, 0.0))
}

pub fn send(name: &str, t: &Tokens, on_press: Option<impl Fn(&mut State, &mut Tx) + 'static>) -> El {
    key(&SEND, name, crate::metal::KEY, t, on_press)
}

/// Any other action as an icon: a square kit button named `name`.
pub fn button(glyph: &'static Icon, name: &str) -> IconButton {
    IconButton::new(glyph).variant(IconButtonVariant::Ghost).label(name).help(name)
}
