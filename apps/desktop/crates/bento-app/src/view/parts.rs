//! The parts a view is made of, each drawn from the theme's tokens.

use std::rc::Rc;

use rune::color::Color;
use rune::{El, col, el, row};

use crate::icons;
use crate::state::State;
use crate::theme::{self, Tokens, Touch, label, mono};

pub const GAP: f32 = 12.0;
pub const RADIUS: f32 = 10.0;
/// Under this a column is too narrow to read, so the row wraps.
const COLUMN_MIN_W: f32 = 200.0;
const CELL_MIN_W: f32 = 104.0;

#[derive(Clone, Copy, PartialEq)]
pub enum Tone {
    Neutral,
    Info,
    Success,
    Warning,
    Danger,
}

impl Tone {
    fn color(self, t: &Tokens) -> Color {
        match self {
            Tone::Neutral => t.dim,
            Tone::Info => t.running,
            Tone::Success => t.succeeded,
            Tone::Warning => t.gated,
            Tone::Danger => t.failed,
        }
    }
}

pub fn columns(cells: Vec<El>) -> El {
    wrapping(cells, COLUMN_MIN_W)
}

/// Rows of `columns` cells. A row too narrow for its cells wraps them, since nothing here knows
/// how wide the message is.
pub fn grid(columns: usize, cells: Vec<El>) -> El {
    let columns = columns.clamp(1, 4);
    let mut rows = col().w_full().gap(GAP);
    let mut cells = cells.into_iter().peekable();
    let mut i = 0;
    while cells.peek().is_some() {
        let mut line: Vec<El> = cells.by_ref().take(columns).collect();
        // A short last row keeps the width of the rows above it.
        if i > 0 {
            line.resize_with(columns, col);
        }
        rows = rows.child(wrapping(line, CELL_MIN_W).key(format!("row-{i}")));
        i += 1;
    }
    rows
}

/// Cells side by side at one width, which wrap once they would be narrower than `min_w`.
fn wrapping(cells: Vec<El>, min_w: f32) -> El {
    cells.into_iter().enumerate().fold(row().w_full().gap(GAP).flex_wrap(), |r, (i, cell)| {
        r.child(col().key(format!("cell-{i}")).w(min_w).min_w(min_w).grow(1.0).shrink().child(cell.grow(1.0)))
    })
}

/// A run of one tag in a line: figures as tiles of one width, badges at their own.
pub fn line_of(first: &bento_view::Node, cells: Vec<El>) -> El {
    match first {
        bento_view::Node::Element(e) if e.tag == bento_view::Tag::Stat => grid(cells.len(), cells),
        _ => cells.into_iter().fold(row().w_full().gap(8.0).flex_wrap().center_y(), El::child),
    }
}

fn surface(t: &Tokens) -> El {
    col().w_full().padding(14.0).gap(10.0).radius(RADIUS).fill(t.panel).border(1.0, t.line)
}

pub fn heading(words: &str, t: &Tokens) -> El {
    label(words, 13.0, 620.0, t.text).wrap_anywhere().selectable(true)
}

pub fn card(title: Option<&str>, body: El, t: &Tokens) -> El {
    let card = surface(t);
    match title {
        Some(title) => card.child(heading(title, t)).child(body),
        None => card.child(body),
    }
}

pub fn tabs(labels: Vec<String>, picked: usize, body: Option<El>, at: u64, t: &Tokens) -> El {
    let mut bar = row().w_full().gaps(4.0, 18.0).flex_wrap().border_sides([0.0, 0.0, 1.0, 0.0], t.line).role("tablist").label("Tabs");
    for (i, name) in labels.into_iter().enumerate() {
        let on = i == picked;
        let cell = col()
            .key(format!("tab-{i}"))
            .pt(2.0)
            .gap(7.0)
            .role("tab")
            .label(name.clone())
            .a11y_selected(on)
            .focusable(true)
            .on_press(move |s: &mut State| Rc::make_mut(&mut s.views).pick_tab(at, i))
            .child(label(name, 12.5, if on { 600.0 } else { 450.0 }, if on { t.text } else { t.dim }))
            .child(el().w_full().h(2.0).radius(1.0).fill(if on { t.text } else { Color::TRANSPARENT }));
        bar = bar.child(cell);
    }
    let all = col().w_full().gap(GAP).child(bar);
    match body {
        Some(body) => all.child(body.key(format!("pane-{picked}"))),
        None => all,
    }
}

pub fn details(summary: &str, open: bool, body: Option<El>, at: u64, t: &Tokens) -> El {
    let head = row()
        .key("head")
        .w_full()
        .gap(7.0)
        .py(3.0)
        .radius(6.0)
        .center_y()
        .role("button")
        .label(summary.to_owned())
        .expanded(open)
        .focusable(true)
        .touch(t)
        .on_press(move |s: &mut State| Rc::make_mut(&mut s.views).set_open(at, !open))
        .child(icons::chevron(open, 11.0, t.faint))
        .child(label(summary, 13.0, 550.0, t.text).wrap_anywhere().grow(1.0).shrink());
    let all = col().w_full().gap(8.0).child(head);
    match body {
        Some(body) => all.child(col().key("body").w_full().pl(18.0).child(body)),
        None => all,
    }
}

pub fn callout(tone: Tone, title: Option<&str>, body: El, t: &Tokens) -> El {
    let ink = tone.color(t);
    let words = col().grow(1.0).shrink().gap(6.0);
    let words = match title {
        Some(title) => words.child(label(title, 13.0, 620.0, if tone == Tone::Neutral { t.text } else { ink }).wrap_anywhere().selectable(true)),
        None => words,
    };
    row()
        .w_full()
        .gap(12.0)
        .padding(12.0)
        .radius(RADIUS)
        .fill(theme::mix(t.panel, ink, 0.09))
        .border(1.0, theme::mix(t.line, ink, 0.3))
        .child(el().w(3.0).self_stretch().radius(1.5).fill(ink))
        .child(words.child(body))
}

pub fn stat(name: Option<&str>, value: &str, hint: Option<&str>, tone: Tone, t: &Tokens) -> El {
    let mut tile = surface(t).gap(4.0);
    if let Some(name) = name {
        tile = tile.child(label(name, 11.5, 500.0, t.dim).wrap_anywhere().selectable(true));
    }
    tile = tile.child(label(value, 24.0, 650.0, if tone == Tone::Neutral { t.text } else { tone.color(t) }).wrap_anywhere().selectable(true));
    match hint {
        Some(hint) => tile.child(label(hint, 11.5, 450.0, t.faint).wrap_anywhere().selectable(true)),
        None => tile,
    }
}

pub fn badge(words: &str, tone: Tone, t: &Tokens) -> El {
    let ink = tone.color(t);
    row().px(8.0).py(2.5).radius(11.0).fill(ink.alpha(0.14)).shrink().child(label(words, 11.5, 600.0, ink).wrap_anywhere().selectable(true).shrink())
}

pub fn keys(rows: Vec<(String, El)>, t: &Tokens) -> El {
    const NAME_W: f32 = 132.0;
    /// Under this the value goes below its name.
    const VALUE_MIN_W: f32 = 160.0;
    let last = rows.len().saturating_sub(1);
    rows.into_iter().enumerate().fold(col().w_full(), |list, (i, (name, value))| {
        let line = row()
            .key(format!("key-{i}"))
            .w_full()
            .gaps(4.0, GAP)
            .py(8.0)
            .flex_wrap()
            .items_start()
            .child(label(name, 12.5, 500.0, t.dim).w(NAME_W).wrap_anywhere().selectable(true))
            .child(col().w(VALUE_MIN_W).min_w(VALUE_MIN_W).grow(1.0).shrink().child(value));
        list.child(if i == last { line } else { line.border_sides([0.0, 0.0, 1.0, 0.0], t.line) })
    })
}

/// Text kept as written, under the name of what it is.
pub fn code(title: Option<&str>, text: &str, t: &Tokens) -> El {
    let block = col().w_full().radius(RADIUS).fill(t.panel).border(1.0, t.line);
    let block = match title {
        Some(title) => block.child(row().w_full().px(12.0).py(7.0).border_sides([0.0, 0.0, 1.0, 0.0], t.line).child(mono(title, 11.5, t.dim).selectable(true))),
        None => block,
    };
    block.child(row().w_full().padding(12.0).scroll_x().child(mono(text, 12.0, t.text).selectable(true)))
}

pub fn line(words: &str, t: &Tokens) -> El {
    label(words, 13.0, 450.0, t.dim).wrap_anywhere().selectable(true)
}

/// The row under a long block that shows the rest of it.
pub fn show_all(total: usize, what: &str, at: u64, t: &Tokens) -> El {
    let words = format!("Show all {total} {what}");
    row()
        .key("show-all")
        .w_full()
        .px(12.0)
        .py(7.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], t.line)
        .role("button")
        .label(words.clone())
        .focusable(true)
        .touch(t)
        .on_press(move |s: &mut State| Rc::make_mut(&mut s.views).set_open(at, true))
        .child(label(words, 12.0, 500.0, t.dim))
}

/// The end of a view that is still being written.
pub fn writing(t: &Tokens) -> El {
    crate::screens::parts::live_label("Writing…", 11.5, 500.0, t).key("writing")
}
