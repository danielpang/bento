//! The reader as the side pane draws it.

use rune::{El, col, el, row};
use rune_kit::{CodeEditor, ControlSize, IconButtonVariant, Kit};

use super::{FileRead, LargeView, Load, Reading};
use crate::icons;
use crate::state::State;
use crate::theme::{self, Tokens, label, mono};

pub fn panel(s: &State, t: &Tokens, k: &Kit) -> El {
    let out = col().key("reader").role("region").label("Reader").w_full().h_full();
    let Some(shown) = &s.reader.shown else { return out };
    let (head, body) = match shown {
        Reading::File(file) => (file_head(file, s, t, k), file_body(file, t, k)),
        Reading::View(view) => (head(&icons::EXPAND, label("View", 13.0, 600.0, t.text), Vec::new(), t, k), view_body(view, s, t, k)),
    };
    out.child(head).child(el().w_full().h(1.0).fill(t.line)).child(body.grow(1.0).min_h(0.0).w_full())
}

fn head(glyph: &'static rune::Icon, title: El, actions: Vec<El>, t: &Tokens, k: &Kit) -> El {
    let close = small(&icons::CLOSE, "Close").on_press(|s: &mut State| s.reader.close()).build(k).key("reader-close");
    let line = row().px(14.0).gap(8.0).child(rune::icon(glyph, 14.0).color(t.dim)).child(title.grow(1.0).shrink().min_w(0.0));
    theme::pane_head(actions.into_iter().fold(line, El::child).child(close))
}

fn small(glyph: &'static rune::Icon, name: &str) -> rune_kit::IconButton {
    icons::button(glyph, name).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Small)
}

fn file_head(file: &FileRead, s: &State, t: &Tokens, k: &Kit) -> El {
    let (name, on_disk) = match &file.load {
        Load::Ready(opened) => (opened.name.as_str(), opened.host_path.is_some()),
        _ => (file.asked.as_str(), false),
    };
    let key = "reader-path";
    let copied = s.copied.as_ref().is_some_and(|(at, _)| at == key);
    let path = name.to_owned();
    let copy = small(if copied { &icons::CHECK } else { &icons::COPY }, if copied { "Copied" } else { "Copy path" })
        .on_press(move |s: &mut State, tx: &mut rune::Tx| {
            tx.copy(path.clone());
            s.copied = Some((key.to_owned(), None));
        })
        .build(k)
        .key("reader-copy");
    let mut actions = vec![copy];
    if on_disk {
        actions.push(small(&icons::OPEN, "Open in its own app").on_press(super::open_outside).build(k).key("reader-outside"));
    }
    head(&icons::ARTIFACTS, mono(name, 12.5, t.text).max_lines(1).help(name), actions, t, k)
}

fn file_body(file: &FileRead, t: &Tokens, k: &Kit) -> El {
    let opened = match &file.load {
        Load::Ready(opened) => opened,
        Load::Loading => return said("Opening…", t),
        Load::Missing => return said("This file is not in the conversation's work. It may have been moved or deleted since.", t),
        Load::Failed(why) => return said(why, t),
    };
    CodeEditor::new(&opened.edit)
        .language(crate::view::lang_of(&opened.name))
        .read_only(true)
        .on_edit_opt(|s: &mut State| s.reader.edit_mut())
        .build(k)
        .key("reader-file")
}

fn view_body(view: &LargeView, s: &State, t: &Tokens, k: &Kit) -> El {
    let drawn = crate::view::large(&view.src, view.at, view.home, s, t, k).unwrap_or_else(|| said("There is nothing in this view.", t));
    col().key("reader-view").w_full().scroll(rune::ScrollSpec { stick_bottom: false }).child(col().w_full().padding(20.0).child(drawn))
}

fn said(words: &str, t: &Tokens) -> El {
    col().padding(24.0).child(label(words, 13.0, 450.0, t.dim).wrap_anywhere().selectable(true))
}
