//! The app's icons, and the two buttons that carry one. An action with a sign everyone reads
//! (send, close, add, pause, resume, stop, retry, edit, remove, back) is an icon; its name stays on the button
//! for VoiceOver and the tooltip. An action without one, and the choice a dialog asks for,
//! keeps its words.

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

glyph!(SEND, "bento-send", r#"<path d="M8 13V3.5M3.5 8L8 3.5L12.5 8" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"/>"#);
glyph!(CLOSE, "bento-close", r#"<path d="M4 4L12 12M12 4L4 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#);
glyph!(PLUS, "bento-plus", r#"<path d="M8 3V13M3 8H13" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/>"#);
glyph!(STOP, "bento-stop", r#"<rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor"/>"#);
glyph!(PAUSE, "bento-pause", r#"<rect x="4.5" y="3.5" width="2.5" height="9" rx="0.8" fill="currentColor"/><rect x="9" y="3.5" width="2.5" height="9" rx="0.8" fill="currentColor"/>"#);
glyph!(PLAY, "bento-play", r#"<path d="M5 3.5L12.5 8L5 12.5Z" fill="currentColor" stroke="currentColor" stroke-width="1" stroke-linejoin="round"/>"#);
glyph!(RETRY, "bento-retry", r#"<path d="M12.5 8A4.5 4.5 0 1 1 11.2 4.8M12.5 2.5V5H10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(EDIT, "bento-edit", r#"<path d="M10.5 3L13 5.5L6 12.5H3.5V10L10.5 3Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#);
glyph!(REMOVE, "bento-remove", r#"<path d="M3 4.5H13M6.5 4.5V3H9.5V4.5M4.5 4.5L5.2 13H10.8L11.5 4.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(BACK, "bento-back", r#"<path d="M13 8H3.5M7.5 4L3.5 8L7.5 12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(DOWN, "bento-down", r#"<path d="M8 3V12.5M3.5 8L8 12.5L12.5 8" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(DOWNLOAD, "bento-download", r#"<path d="M8 2.5V10M4.5 6.5L8 10L11.5 6.5M3 13H13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(OPEN, "bento-open", r#"<path d="M9 3H13V7M13 3L7.5 8.5M11 9.5V12.5C11 12.8 10.8 13 10.5 13H3.5C3.2 13 3 12.8 3 12.5V5.5C3 5.2 3.2 5 3.5 5H6.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(MORE, "bento-more", r#"<circle cx="3.5" cy="8" r="1.25" fill="currentColor"/><circle cx="8" cy="8" r="1.25" fill="currentColor"/><circle cx="12.5" cy="8" r="1.25" fill="currentColor"/>"#);
glyph!(COPY, "bento-copy", r#"<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M10.5 3.5V3.2C10.5 2.8 10.2 2.5 9.8 2.5H3.7C3.3 2.5 3 2.8 3 3.2V9.3C3 9.7 3.3 10 3.7 10H3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" fill="none"/>"#);
glyph!(CHAT, "bento-chat", r#"<path d="M3 4.2C3 3.5 3.5 3 4.2 3H11.8C12.5 3 13 3.5 13 4.2V9.8C13 10.5 12.5 11 11.8 11H7L4.5 13V11H4.2C3.5 11 3 10.5 3 9.8Z" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" fill="none"/>"#);
glyph!(GIT, "bento-git", r#"<circle cx="5" cy="3.75" r="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><circle cx="5" cy="12.25" r="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><circle cx="11" cy="5.75" r="1.5" stroke="currentColor" stroke-width="1.4" fill="none"/><path d="M5 5.25V10.75M11 7.25C11 9.5 8 9.5 5.6 10.9" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" fill="none"/>"#);
glyph!(SEARCH, "bento-search", r#"<circle cx="7" cy="7" r="4" stroke="currentColor" stroke-width="1.5" fill="none"/><path d="M10 10L13 13" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>"#);

// The sidebar's pages, drawn as the native design drew them: 1.6 point strokes, round ends.
glyph!(BOARD, "bento-board", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><rect x="2" y="2" width="5" height="12" rx="1"/><rect x="9" y="2" width="5" height="7" rx="1"/></g>"#);
glyph!(SESSIONS, "bento-sessions", r#"<path d="M2 3H14V11H7L4 14V11H2Z" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
glyph!(ARTIFACTS, "bento-artifacts", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M4 2H9L12 5V14H4Z"/><path d="M9 2V5H12"/></g>"#);
glyph!(SWARMS, "bento-swarms", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><circle cx="8" cy="3.5" r="1.5"/><circle cx="3.5" cy="12" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/><path d="M8 5V8M8 8L4 10.6M8 8L12 10.6"/></g>"#);
glyph!(ANALYTICS, "bento-analytics", r#"<path d="M2 14H14M4 11V7M8 11V3M12 11V8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>"#);
// A gear, eight teeth round a hub: spokes round a dot read as the sun.
glyph!(SETTINGS, "bento-settings", r#"<g stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"><path d="M6.52 3.22L6.69 1.53L9.31 1.53L9.48 3.22L10.33 3.58L11.65 2.50L13.50 4.35L12.42 5.67L12.78 6.52L14.47 6.69L14.47 9.31L12.78 9.48L12.42 10.33L13.50 11.65L11.65 13.50L10.33 12.42L9.48 12.78L9.31 14.47L6.69 14.47L6.52 12.78L5.67 12.42L4.35 13.50L2.50 11.65L3.58 10.33L3.22 9.48L1.53 9.31L1.53 6.69L3.22 6.52L3.58 5.67L2.50 4.35L4.35 2.50L5.67 3.58Z"/><circle cx="8" cy="8" r="2.1"/></g>"#);

/// A view's one primary action as an icon: the metal key's shape and height, holding `glyph`.
/// `name` is what it does, for VoiceOver and the tooltip. `None` draws it disabled.
pub fn key(glyph: &'static Icon, name: &str, material: u32, t: &Tokens, on_press: Option<impl Fn(&mut State, &mut Tx) + 'static>) -> El {
    let k = row()
        .size(40.0, 30.0)
        .radius(9.0)
        .center()
        .role("button")
        .label(name)
        .help(name)
        .child(face(material, 0.0, 9.0))
        .child(icon(glyph, 16.0).color(t.on_brand));
    match on_press {
        Some(f) => k.focusable(true).on_press_tx(f),
        // Dimmed for the eye, and disabled for VoiceOver, which opacity alone does not reach.
        None => k.opacity(0.45).disabled(true),
    }
}

/// The send key at the end of a composer.
pub fn send(name: &str, t: &Tokens, on_press: Option<impl Fn(&mut State, &mut Tx) + 'static>) -> El {
    key(&SEND, name, crate::metal::KEY, t, on_press)
}

/// Any other action as an icon: a square kit button named `name`. Chain `on_press`,
/// `disabled` and `build` as on any kit button.
pub fn button(glyph: &'static Icon, name: &str) -> IconButton {
    IconButton::new(glyph).variant(IconButtonVariant::Ghost).label(name).help(name)
}
