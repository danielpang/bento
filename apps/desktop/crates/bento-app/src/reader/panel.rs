//! The reader as the side pane draws it.

use rune::{El, col, el, row};
use rune_kit::code_editor::SourceAnchor;
use rune_kit::{CodeEditor, ControlSize, IconButtonVariant, Kit};

use super::{FileRead, LargeView, Load, Reading};
use crate::icons;
use crate::state::State;
use crate::theme::{self, Tokens, label, mono};

pub fn panel(s: &State, t: &Tokens, k: &Kit) -> El {
    let out = col().key("reader").role("region").label("Reader").w_full().h_full();
    let Some(shown) = &s.reader.shown else { return out };
    let (head, body) = match shown {
        Reading::File(file) => (file_head(file, s, t, k), file_body(file, s.reader.body_h, t, k)),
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
        let name = if cfg!(target_os = "macos") { "Show in Finder" } else { "Show in its folder" };
        actions.push(small(&icons::FOLDER, name).on_press(super::show_on_disk).build(k).key("reader-on-disk"));
    }
    head(&icons::ARTIFACTS, mono(name, 12.5, t.text).max_lines(1).help(name), actions, t, k)
}

/// Lines kept above the one asked for, so it is read with what leads to it.
const LINES_ABOVE: usize = 4;

fn file_body(file: &FileRead, height: f32, t: &Tokens, k: &Kit) -> El {
    let measured = col().key("reader-body").w_full().h_full().on_layout_tx(|s: &mut State, r: [f32; 4], tx: &mut rune::Tx| {
        s.enter_window(tx);
        s.reader.body_h = r[3];
    });
    let opened = match &file.load {
        Load::Ready(opened) if height > 0.0 => opened,
        Load::Ready(_) | Load::Loading => return measured.child(said("Opening…", t)),
        Load::Missing => return measured.child(said("This file is not in the conversation's work. It may have been moved or deleted since.", t)),
        Load::Failed(why) => return measured.child(said(why, t)),
    };
    const KEY: &str = "reader-file";
    // The editor's own viewport, inside the area its scroll bar wraps it in.
    const SCROLL: &str = "scroll-scroll-area/scroll";
    let editor = CodeEditor::new(&opened.edit)
        .language(crate::view::lang_of(&opened.name))
        .read_only(true)
        .label(format!("{}, read only", opened.name))
        .height(height)
        .scroll_bar(true)
        .layout_handle(&opened.layout)
        .on_edit_opt(|s: &mut State| s.reader.edit_mut())
        .key(KEY)
        .build(k);
    let line = file.line.unwrap_or(1).saturating_sub(1);
    let top = opened.layout.scroll_y_for_anchor(SourceAnchor::at_line(line.saturating_sub(LINES_ABOVE))).filter(|_| line > 0);
    // Mounts once per file and line, which is when the editor first has its lines laid out.
    let reveal = top.map(|y| el().key(format!("reveal-{}-{line}", file.asked)).size(0.0, 0.0).on_mount(move |_: &mut State, tx: &mut rune::Tx| tx.scroll_to_y(format!("{KEY}/{SCROLL}"), y)));
    reveal.into_iter().fold(measured.child(editor), El::child)
}

fn view_body(view: &LargeView, s: &State, t: &Tokens, k: &Kit) -> El {
    let drawn = crate::view::large(&view.src, view.at, view.feature.as_deref(), s, t, k).unwrap_or_else(|| said("There is nothing in this view.", t));
    col().key("reader-view").w_full().scroll(rune::ScrollSpec { stick_bottom: false }).child(col().w_full().padding(20.0).child(drawn))
}

fn said(words: &str, t: &Tokens) -> El {
    col().padding(24.0).child(label(words, 13.0, 450.0, t.dim).wrap_anywhere().selectable(true))
}
