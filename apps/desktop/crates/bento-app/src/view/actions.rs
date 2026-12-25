//! The parts of a view that do something when pressed.

use rune::{El, col, el, row};
use rune_kit::{ControlSize, IconButtonVariant, Kit};

use super::act::{self, Home};
use super::parts::RADIUS;
use crate::icons;
use crate::state::State;
use crate::theme::{self, Tokens, Touch, label, mono};

/// Answers to pick from. Pressing one sends its words as the person's message. `picked` is the
/// one the person answered with. `live` is false where a press would go nowhere: the block is
/// still arriving, the conversation has moved on, or nobody answers from here.
pub fn choices(words: Vec<String>, picked: Option<usize>, live: bool, home: Home, t: &Tokens) -> El {
    let open = live && picked.is_none();
    words.into_iter().enumerate().fold(row().w_full().gap(8.0).flex_wrap().role("group").label("Choices"), |all, (i, said)| {
        let chosen = picked == Some(i);
        let ink = if chosen { t.brand } else { t.text };
        let mut button = row()
            .key(format!("choice-{i}"))
            .gap(6.0)
            .px(12.0)
            .py(7.0)
            .radius(RADIUS)
            .shrink()
            .center_y()
            .fill(if chosen { theme::mix(t.raised, t.brand, 0.14) } else { t.raised })
            .border(1.0, if chosen { theme::mix(t.line, t.brand, 0.6) } else { t.line })
            .role("button")
            .label(said.clone())
            .a11y_selected(chosen)
            .disabled(!open && !chosen);
        if chosen {
            button = button.child(rune::icon(&icons::CHECK, 12.0).color(ink));
        }
        button = button.child(label(said.clone(), 13.0, 550.0, ink).wrap_anywhere().shrink());
        all.child(if open {
            button.focusable(true).touch(t).on_press(move |s: &mut State| act::answer(s, home, said.clone()))
        } else if chosen {
            button
        } else {
            button.opacity(0.55)
        })
    })
}

/// Text to copy, shown in full so a person sees what goes to the clipboard before it does.
pub fn copy(name: Option<&str>, text: &str, at: u64, s_copied: Option<&str>, t: &Tokens, k: &Kit) -> El {
    let key = format!("view-copy-{at}");
    let copied = s_copied == Some(key.as_str());
    let (words, what) = (text.trim().to_owned(), key.clone());
    let button = icons::button(if copied { &icons::CHECK } else { &icons::COPY }, if copied { "Copied" } else { "Copy" })
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut State, tx: &mut rune::Tx| {
            tx.copy(words.clone());
            s.copied = Some((what.clone(), None));
        })
        .build(k)
        .key("copy");
    let head = row().w_full().pl(12.0).pr(6.0).py(4.0).gap(8.0).center_y().border_sides([0.0, 0.0, 1.0, 0.0], t.line);
    let head = head.child(label(name.unwrap_or("Copy this"), 11.5, 550.0, t.dim).wrap_anywhere().grow(1.0).shrink()).child(button);
    col()
        .w_full()
        .radius(RADIUS)
        .fill(t.panel)
        .border(1.0, t.line)
        .child(head)
        .child(col().w_full().padding(12.0).child(mono(text.trim(), 12.0, t.text).wrap_anywhere().selectable(true)))
}

/// A file to read beside the conversation, from the card `feature`. With no card to read it
/// from, the name is left as words.
pub fn open(file: &str, line: Option<usize>, words: Option<&str>, feature: Option<String>, t: &Tokens) -> El {
    let place = match line {
        Some(line) => format!("{file}:{line}"),
        None => file.to_owned(),
    };
    let named = words.map(str::trim).filter(|w| !w.is_empty());
    let mut name = col().gap(1.0).shrink().min_w(0.0);
    if let Some(words) = named {
        name = name.child(label(words, 13.0, 550.0, t.text));
    }
    name = name.child(mono(place.clone(), 12.0, if named.is_some() { t.dim } else { t.text }).wrap_anywhere());
    let chip = row().gap(9.0).px(10.0).py(7.0).radius(RADIUS).shrink().min_w(0.0).center_y().fill(t.raised).border(1.0, t.line);
    let chip = chip.child(rune::icon(&icons::ARTIFACTS, 13.0).color(t.dim)).child(name);
    let Some(feature) = feature else { return row().w_full().child(chip) };
    let file = file.to_owned();
    let chip = chip.child(rune::icon(&icons::CHEVRON, 11.0).color(t.faint)).role("button").label(format!("Open {place}")).focusable(true).touch(t);
    row().w_full().child(chip.on_press(move |s: &mut State| act::open(s, feature.clone(), file.clone(), line)).key("open"))
}

/// The button that opens a whole view in the reader, shown when the pointer is over the view.
/// On the bottom corner: a message's own actions sit on the top one.
pub fn enlarge(view: crate::reader::LargeView, t: &Tokens, k: &Kit) -> El {
    let button = icons::button(&icons::EXPAND, "Open larger")
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut State| crate::reader::open_view(s, view.clone()))
        .build(k)
        .key("enlarge");
    // Shown under the pointer, and while the keyboard is on it.
    let shown = el().radius(7.0).fill(t.raised).border(1.0, t.line).group_opacity(0.0, 1.0).group_focus_within("enlarge-corner").child(button);
    el().key("enlarge-corner").pin(None, None, Some(0.0), Some(-12.0)).child(shown)
}
