//! The parts that show data and decisions: a table, a chart, a diagram, options, and a timeline.

use std::cmp::Ordering;
use std::rc::Rc;

use bento_view::{Align, Table};
use rune::{El, GridTrack, col, el, row};
use rune_kit::{BarChart, Kit, LineChart};

use super::parts::{self, GAP, RADIUS, Tone, heading};
use crate::icons;
use crate::state::State;
use crate::theme::{self, Tokens, Touch, label};

/// A column a table is sorted by, and whether from the largest down.
pub type Sort = (usize, bool);

/// A cell as a number, when it reads as one: `1,240`, `$3.50`, `12 ms`, `48%`.
fn number(cell: &str) -> Option<f64> {
    let cell = cell.trim().trim_start_matches(['$', '€', '£', '~', '+']);
    let end = cell.find(|c: char| !(c.is_ascii_digit() || matches!(c, '.' | ',' | '-' | '_'))).unwrap_or(cell.len());
    let (digits, unit) = cell.split_at(end);
    // What follows the number is a unit, not more words about something else.
    if digits.is_empty() || unit.split_whitespace().count() > 1 {
        return None;
    }
    digits.replace([',', '_'], "").parse().ok()
}

fn in_order(a: &str, b: &str) -> Ordering {
    match (number(a), number(b)) {
        (Some(a), Some(b)) => a.total_cmp(&b),
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => a.to_lowercase().cmp(&b.to_lowercase()),
    }
}

/// The rows of `table` in the order `sort` asks for. Equal rows keep the order they were written in.
fn sorted(table: &Table, sort: Option<Sort>) -> Vec<&Vec<String>> {
    let mut rows: Vec<&Vec<String>> = table.rows.iter().collect();
    if let Some((by, down)) = sort.filter(|(by, _)| *by < table.headers.len()) {
        let cell = |r: &Vec<String>| r.get(by).map_or("", String::as_str).to_owned();
        rows.sort_by(|a, b| {
            let order = in_order(&cell(a), &cell(b));
            if down { order.reverse() } else { order }
        });
    }
    rows
}

/// Rows a long table shows until someone asks for the rest.
const FOLDED: usize = 50;

pub struct TableLook {
    pub sortable: bool,
    pub sort: Option<Sort>,
    pub all: bool,
}

pub fn table(table: &Table, look: TableLook, at: u64, all_at: u64, t: &Tokens, k: &Kit) -> El {
    let columns = table.headers.len();
    let numeric: Vec<bool> = (0..columns).map(|c| !table.rows.is_empty() && table.rows.iter().all(|r| r.get(c).is_none_or(|cell| cell.trim().is_empty() || number(cell).is_some()))).collect();
    let end = |c: usize| matches!(table.align.get(c), Some(Align::End)) || (numeric[c] && !matches!(table.align.get(c), Some(Align::Center)));
    let place = |cell: El, c: usize| if end(c) { row().justify_end().child(cell) } else { row().child(cell) };
    // The first column names the row, so it takes the room the others leave.
    let mut tracks = vec![GridTrack::fit_content(360.0); columns];
    if let Some(first) = tracks.first_mut() {
        *first = GridTrack::fr(1.0);
    }
    let mut grid = el().grow(1.0).grid_columns(&tracks);
    for (c, name) in table.headers.iter().enumerate() {
        let on = look.sort.filter(|(by, _)| *by == c);
        let mut head = row().gap(4.0).center_y().child(label(name.clone(), 11.5, 600.0, if on.is_some() { t.text } else { t.dim }).wrap_anywhere());
        if let Some((_, down)) = on {
            head = head.child(rune::icon(&icons::DOWN, 10.0).color(t.dim).rotate(if down { 0.0 } else { std::f32::consts::PI }));
        }
        let mut cell = place(head, c).key(format!("head-{c}")).px(12.0).py(8.0).border_sides([0.0, 0.0, 1.0, 0.0], t.line);
        if look.sortable {
            let next = match on {
                Some((_, false)) => Some((c, true)),
                Some((_, true)) => None,
                None => Some((c, false)),
            };
            cell = cell.role("button").label(format!("Sort by {name}")).focusable(true).touch(t).on_press(move |s: &mut State| Rc::make_mut(&mut s.views).sort_by(at, next));
        }
        grid = grid.child(cell);
    }
    let rows = sorted(table, look.sort);
    let total = rows.len();
    let shown = if look.all { total } else { total.min(FOLDED) };
    for (r, cells) in rows.into_iter().take(shown).enumerate() {
        for c in 0..columns {
            let words = cells.get(c).map_or("", String::as_str);
            let cell = place(cell_words(words, t, k), c).key(format!("cell-{r}-{c}")).px(12.0).py(7.0);
            grid = grid.child(if r + 1 == shown { cell } else { cell.border_sides([0.0, 0.0, 1.0, 0.0], t.line.alpha(0.6)) });
        }
    }
    let mut block = col().w_full().radius(RADIUS).fill(t.panel).border(1.0, t.line).child(row().w_full().scroll_x().child(grid));
    if shown < total {
        block = block.child(parts::show_all(total, "rows", all_at, t));
    }
    block
}

/// A cell is inline Markdown, and most are plain words that need no reading.
fn cell_words(words: &str, t: &Tokens, k: &Kit) -> El {
    if words.contains(['`', '*', '_', '[', '~']) {
        return theme::prose_markdown(words).build(k).selection_group(false);
    }
    label(words, 13.0, 450.0, t.text).wrap_anywhere().selectable(true)
}

#[derive(Clone, Copy, PartialEq)]
pub enum ChartKind {
    Bar,
    Line,
}

type Series = (String, Vec<f32>);

/// A table as a chart's series: the first column names each point, every other column that is
/// all numbers is a series. Nothing when no column is.
fn series(table: &Table) -> Option<(Vec<String>, Vec<Series>)> {
    if table.rows.is_empty() {
        return None;
    }
    let names: Vec<String> = table.rows.iter().map(|r| r.first().cloned().unwrap_or_default()).collect();
    let series: Vec<Series> = (1..table.headers.len())
        .filter_map(|c| {
            let values: Option<Vec<f32>> = table.rows.iter().map(|r| r.get(c).and_then(|cell| number(cell)).map(|n| n as f32).filter(|n| n.is_finite())).collect();
            Some((table.headers[c].clone(), values?))
        })
        .collect();
    (!series.is_empty()).then_some((names, series))
}

/// Points past this are too many to tell apart at a message's width.
const MOST_POINTS: usize = 60;
const MOST_SERIES: usize = 6;

pub fn chart(kind: ChartKind, title: Option<&str>, unit: Option<&str>, table: &Table, at: u64, t: &Tokens, k: &Kit) -> Option<El> {
    let (names, series) = series(table)?;
    if names.len() > MOST_POINTS {
        return None;
    }
    let unit = unit.unwrap_or_default().to_owned();
    let said = move |v: f32| {
        let n = if v.fract() == 0.0 { format!("{v:.0}") } else { format!("{v:.2}").trim_end_matches('0').to_owned() };
        if unit.is_empty() { n } else if unit.len() <= 2 && !unit.chars().all(char::is_alphabetic) { format!("{n}{unit}") } else { format!("{n} {unit}") }
    };
    let inks = [t.running, t.succeeded, t.gated, t.failed, t.brand, t.dim];
    let name = title.unwrap_or("Chart");
    let drawn = match kind {
        ChartKind::Line => {
            let mut chart = LineChart::new(format!("chart-{at}")).label(name).labels(names).height(200.0).format(said);
            for (i, (name, values)) in series.into_iter().take(MOST_SERIES).enumerate() {
                chart = chart.series_colored(name, values, inks[i % inks.len()]);
            }
            chart.build(k)
        }
        ChartKind::Bar => {
            let mut all = col().w_full().gap(GAP);
            let several = series.len() > 1;
            for (i, (series_name, values)) in series.into_iter().take(MOST_SERIES).enumerate() {
                let bars = BarChart::new(format!("chart-{at}-{i}")).label(if several { series_name.as_str() } else { name }).bars(names.iter().cloned().zip(values)).color(inks[i % inks.len()]).height(180.0).format(said.clone()).build(k);
                all = all.child(if several { col().key(format!("series-{i}")).w_full().gap(4.0).child(label(series_name, 11.5, 500.0, t.dim)).child(bars) } else { bars });
            }
            all
        }
    };
    let card = col().w_full().padding(14.0).gap(10.0).radius(RADIUS).fill(t.panel).border(1.0, t.line);
    Some(match title {
        Some(title) => card.child(heading(title, t)).child(drawn),
        None => card.child(drawn),
    })
}

/// Options side by side, the recommended one marked.
pub fn compare(options: Vec<(String, bool, El)>, t: &Tokens) -> El {
    let cards = options
        .into_iter()
        .map(|(title, recommended, body)| {
            let mut head = row().w_full().gaps(4.0, 8.0).flex_wrap().center_y().child(heading(&title, t));
            if recommended {
                head = head.child(parts::badge("Recommended", Tone::Success, t));
            }
            let card = col().w_full().padding(14.0).gap(10.0).radius(RADIUS).fill(t.panel);
            let card = if recommended { card.border(1.5, theme::mix(t.line, t.succeeded, 0.7)) } else { card.border(1.0, t.line) };
            card.child(head).child(body)
        })
        .collect();
    parts::columns(cards)
}

/// Events in order on a rail, each under when it happened.
pub fn timeline(events: Vec<(String, Option<String>, El)>, t: &Tokens) -> El {
    const DOT: f32 = 9.0;
    let last = events.len().saturating_sub(1);
    events.into_iter().enumerate().fold(col().w_full().role("list"), |list, (i, (when, title, body))| {
        let mut rail = col().w(DOT).self_stretch().items_center().pt(4.0).child(el().size(DOT, DOT).radius(DOT / 2.0).fill(t.raised).border(1.5, t.dim));
        if i != last {
            rail = rail.child(el().w(1.0).grow(1.0).fill(t.line));
        }
        let mut words = col().grow(1.0).shrink().gap(4.0).pb(if i == last { 0.0 } else { GAP + 4.0 });
        if !when.is_empty() {
            words = words.child(label(when, 11.5, 500.0, t.dim).wrap_anywhere().selectable(true));
        }
        if let Some(title) = title {
            words = words.child(heading(&title, t));
        }
        list.child(row().key(format!("event-{i}")).w_full().gap(12.0).items_start().role("listitem").child(rail).child(words.child(body)))
    })
}

/// A diagram under what it is called. One still being written is its source, since half a
/// diagram does not draw.
pub fn diagram(title: Option<&str>, source: &str, unfinished: bool, t: &Tokens, k: &Kit) -> El {
    let drawn = if unfinished { parts::code(None, source, t) } else { theme::markdown(theme::fenced("mermaid", source)).build(k).selection_group(false).w_full() };
    match title {
        Some(title) => col().w_full().gap(8.0).child(heading(title, t)).child(drawn),
        None => drawn,
    }
}

/// A picture an agent named. Its file is not read here, so it shows what it is called.
pub fn image(src: &str, alt: Option<&str>, t: &Tokens) -> El {
    let name = src.rsplit(['/', '\\']).next().unwrap_or(src);
    let chip = row().gap(8.0).px(10.0).py(7.0).radius(8.0).fill(t.panel).border(1.0, t.line).center_y().shrink().child(rune::icon(&icons::IMAGE, 14.0).color(t.dim)).child(theme::mono(name, 12.0, t.dim).wrap_anywhere().selectable(true).shrink());
    match alt {
        Some(alt) => row().w_full().gaps(4.0, 10.0).flex_wrap().center_y().child(chip).child(label(alt, 12.5, 450.0, t.dim).wrap_anywhere().selectable(true).shrink()),
        None => row().w_full().child(chip),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(src: &str) -> Table {
        let view = bento_view::parse(&format!("<Table>\n{src}\n</Table>")).unwrap();
        match &view.nodes[0] {
            bento_view::Node::Element(e) => e.table().unwrap().clone(),
            bento_view::Node::Text(words) => panic!("text: {words}"),
        }
    }

    #[test]
    fn a_cell_reads_as_a_number_with_its_unit() {
        assert_eq!(number("1,240"), Some(1240.0));
        assert_eq!(number("$3.50"), Some(3.5));
        assert_eq!(number("12 ms"), Some(12.0));
        assert_eq!(number("48%"), Some(48.0));
        assert_eq!(number("-4"), Some(-4.0));
        assert_eq!(number("3 runs of five"), None);
        assert_eq!(number("v2"), None);
        assert_eq!(number(""), None);
        assert_eq!(number("1.2.3"), None);
    }

    #[test]
    fn rows_sort_by_number_where_a_column_has_them() {
        let t = read("| Name | Cost |\n| --- | --- |\n| b | $10 |\n| a | $9.50 |\n| c | n/a |");
        let names = |sort| sorted(&t, sort).iter().map(|r| r[0].clone()).collect::<Vec<_>>().join("");
        assert_eq!(names(None), "bac");
        assert_eq!(names(Some((1, false))), "abc");
        assert_eq!(names(Some((1, true))), "cba");
        assert_eq!(names(Some((0, false))), "abc");
        assert_eq!(names(Some((9, false))), "bac");
    }

    #[test]
    fn a_chart_takes_the_columns_that_are_all_numbers() {
        let t = read("| Day | Runs | Note | Cost |\n| --- | --- | --- | --- |\n| Mon | 4 | ok | $1.20 |\n| Tue | 9 | slow | $3 |");
        let (names, series) = series(&t).unwrap();
        assert_eq!(names, ["Mon", "Tue"]);
        assert_eq!(series, [("Runs".to_owned(), vec![4.0, 9.0]), ("Cost".to_owned(), vec![1.2, 3.0])]);
        assert!(super::series(&read("| Day | Note |\n| --- | --- |\n| Mon | ok |")).is_none());
    }
}
