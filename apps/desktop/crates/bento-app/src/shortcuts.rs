//! Every keyboard shortcut in one table. The menu bar, the key handler and
//! Settings all read it, so they cannot drift.

use rune::{Chord, KeyEvent, KeyPlatform, Tx};

use crate::state::Screen;

pub const NEW_CARD: &str = "mod+n";
pub const NEW_WINDOW: &str = "mod+shift+n";
pub const NEW_SESSION: &str = "mod+s";
pub const NEW_WORKSTREAM: &str = "mod+w";
pub const NEW_PROJECT: &str = "mod+p";
pub const CLOSE_WINDOW: &str = "mod+shift+w";
/// N alone on the board, when no field has the keys.
pub const NEW_CARD_ON_BOARD: &str = "n";
pub const SETTINGS: &str = "mod+comma";
pub const INSPECTOR: &str = "mod+alt+i";
pub const BROWSER: &str = "mod+alt+b";
/// rune-kit's sidebar toggle (`shell::is_sidebar_toggle`), which also takes ⇧⌘B.
pub const SIDEBAR: &str = "cmd+ctrl+s";

pub const NEXT_THEME: &str = "cmd+ctrl+t";
pub const PREVIOUS_THEME: &str = "cmd+ctrl+shift+t";

/// The View menu's pages, in the sidebar's order. Page `n` (from 0) is ⌘ and `n + 1`.
pub const PAGES: [(Screen, &str); 6] = [
    (Screen::Board, "Board"),
    (Screen::Sessions, "Sessions"),
    (Screen::Artifacts, "Artifacts"),
    (Screen::Swarms, "Swarms"),
    (Screen::Analytics, "Analytics"),
    (Screen::Settings, "Settings"),
];

pub fn page(n: usize) -> String {
    format!("mod+{}", n + 1)
}

pub struct Binding {
    pub keys: Vec<String>,
    pub action: String,
}

pub struct Group {
    pub title: &'static str,
    pub bindings: Vec<Binding>,
}

fn bind(keys: &[&str], action: &str) -> Binding {
    Binding { keys: keys.iter().map(|k| (*k).to_owned()).collect(), action: action.to_owned() }
}

pub fn groups() -> Vec<Group> {
    let mut general = vec![
        bind(&[NEW_CARD], "New card"),
        bind(&[NEW_WINDOW], "New window"),
        bind(&[NEW_SESSION], "New session"),
        bind(&[NEW_WORKSTREAM], "New workstream"),
        bind(&[NEW_PROJECT], "New project"),
        bind(&[SETTINGS], "Settings"),
        bind(&[SIDEBAR, "mod+shift+b"], "Show or hide the sidebar"),
        bind(&[INSPECTOR], "Show or hide the inspector"),
    ];
    if cfg!(target_os = "macos") {
        general.push(bind(&[BROWSER], "Open or close the browser"));
    }
    for (n, (_, name)) in PAGES.iter().enumerate() {
        general.push(Binding { keys: vec![page(n)], action: format!("Go to {name}") });
    }
    general.push(bind(&[NEXT_THEME], "Next theme in your rotation"));
    general.push(bind(&[PREVIOUS_THEME], "Previous theme in your rotation"));
    general.push(bind(&[CLOSE_WINDOW], "Close the window (agents keep working)"));
    general.push(bind(&["mod+q"], "Quit Bento"));
    vec![
        Group { title: "General", bindings: general },
        Group {
            title: "Board",
            bindings: vec![
                bind(&[NEW_CARD_ON_BOARD], "New card"),
                bind(&["escape"], "Close the new card, or the open card"),
            ],
        },
        Group {
            title: "Writing",
            bindings: vec![
                bind(&["mod+enter"], "Add the new card, or start a session"),
                bind(&["enter"], "Send a message to an open session"),
                bind(&["shift+enter"], "New line in a session message"),
                bind(&["escape"], "Close an empty new session"),
            ],
        },
        Group {
            title: "Artifacts and Swarms",
            bindings: vec![
                bind(&["mod+f"], "Search artifacts"),
                bind(&["up", "down"], "Previous or next file, or swarm task"),
                bind(&["escape"], "Close the file or task"),
            ],
        },
    ]
}

/// The keycaps a chord is drawn as on this platform: macOS's order and glyphs ("⌘", "N"),
/// elsewhere its names ("Ctrl", "N").
pub fn keycaps(chord: &str) -> Vec<String> {
    keycaps_on(chord, KeyPlatform::current())
}

fn keycaps_on(chord: &str, platform: KeyPlatform) -> Vec<String> {
    // ⎋ is the standard glyph, but few people read it; the menu bar never shows Escape.
    let caps = Chord::parse(chord).expect("a valid chord").keycaps_on(platform);
    caps.into_iter().map(|c| if c == "⎋" { "Esc".to_owned() } else { c }).collect()
}

/// N on the board: a new card. Only reached when no text field took the key
/// (rune's `route_key`).
pub fn new_card_on_board(ev: &KeyEvent, tx: &Tx) -> bool {
    Chord::parse(NEW_CARD_ON_BOARD).is_ok_and(|c| c.matches_tx(ev, tx))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rune::{Key, Mods};

    #[test]
    fn every_listed_chord_parses() {
        for g in groups() {
            for b in g.bindings {
                for k in b.keys {
                    assert!(Chord::parse(&k).is_ok(), "{k} does not parse");
                }
            }
        }
    }

    #[test]
    fn keycaps_read_as_the_menu_bar_does() {
        assert_eq!(keycaps_on(NEW_CARD, KeyPlatform::Mac), ["⌘", "N"]);
        assert_eq!(keycaps_on(NEW_SESSION, KeyPlatform::Mac), ["⌘", "S"]);
        assert_eq!(keycaps_on(NEW_WORKSTREAM, KeyPlatform::Mac), ["⌘", "W"]);
        assert_eq!(keycaps_on(NEW_PROJECT, KeyPlatform::Mac), ["⌘", "P"]);
        assert_eq!(keycaps_on(CLOSE_WINDOW, KeyPlatform::Mac), ["⇧", "⌘", "W"]);
        assert_eq!(keycaps_on(INSPECTOR, KeyPlatform::Mac), ["⌥", "⌘", "I"]);
        assert_eq!(keycaps_on(NEW_CARD_ON_BOARD, KeyPlatform::Mac), ["N"]);
        assert_eq!(keycaps_on("escape", KeyPlatform::Mac), ["Esc"]);
        assert_eq!(keycaps_on(NEW_CARD, KeyPlatform::Linux), ["Ctrl", "N"]);
        assert_eq!(keycaps_on(&page(0), KeyPlatform::Mac), ["⌘", "1"]);
    }

    #[test]
    fn only_a_bare_n_is_the_board_shortcut() {
        let chord = Chord::parse(NEW_CARD_ON_BOARD).unwrap();
        let n = |mods: Mods| KeyEvent { key: Key::Text("n".into()), mods };
        assert!(chord.matches_on(&n(Mods::default()), KeyPlatform::Mac));
        assert!(!chord.matches_on(&n(Mods { shift: true, ..Mods::default() }), KeyPlatform::Mac));
        assert!(!chord.matches_on(&n(Mods { alt: true, ..Mods::default() }), KeyPlatform::Mac));
        assert!(!chord.matches_on(&KeyEvent { key: Key::Text("m".into()), mods: Mods::default() }, KeyPlatform::Mac));
    }
}
