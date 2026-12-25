//! The parts that show data and decisions: a table, a chart, a diagram, options, and a timeline.

use std::rc::Rc;

use bento_view::{Align, Table};
use rune::{El, GridTrack, col, el, row};
use rune_kit::{BarChart, Kit, LineChart};

use super::number::{self, Amount, Kind};
use super::parts::{self, GAP, RADIUS, Tone, heading};
use crate::icons;
use crate::state::State;
use crate::theme::{self, Tokens, Touch, label};

/// A column a table is sorted by, and whether from the largest down.
pub type Sort = (usize, bool);

/// What a column holds, read once for the sort, the alignment and the chart.
struct Column {
    /// The kind every amount in it shares, when every cell that says something is an amount.
    kind: Option<Kind>,
    /// The unit as written, when every amount was written in the same one.
    unit: Option<String>,
}

/// `unsettled` leaves the last row out: a cell still arriving reads as words for a moment.
fn column(table: &Table, c: usize, unsettled: bool) -> Column {
    let rows = &table.rows[..table.rows.len().saturating_sub(usize::from(unsettled))];
    let cells: Vec<&str> = rows.iter().filter_map(|r| r.get(c).map(String::as_str)).filter(|cell| !number::blank(cell)).collect();
    let amounts: Option<Vec<Amount>> = cells.iter().map(|cell| number::read(cell)).collect();
    let Some(amounts) = amounts.filter(|amounts| !amounts.is_empty()) else {
        return Column { kind: None, unit: None };
    };
    let first = &amounts[0];
    Column {
        kind: amounts.iter().all(|a| a.kind == first.kind).then(|| first.kind.clone()),
        unit: amounts.iter().all(|a| a.unit == first.unit).then(|| first.unit.clone()),
    }
}

/// The rows of `table` in the order `sort` asks for. Equal rows keep the order they were written
/// in, and a row with nothing in that column comes last either way.
fn sorted(table: &Table, sort: Option<Sort>) -> Vec<&Vec<String>> {
    let Some((by, down)) = sort.filter(|(by, _)| *by < table.headers.len()) else {
        return table.rows.iter().collect();
    };
    let numeric = column(table, by, false).kind.is_some();
    let mut rows: Vec<(Option<f64>, String, &Vec<String>)> = table
        .rows
        .iter()
        .map(|r| {
            let cell = r.get(by).map_or("", String::as_str);
            (number::read(cell).filter(|_| numeric).map(|a| a.scaled), cell.trim().to_lowercase(), r)
        })
        .collect();
    rows.sort_by(|a, b| {
        let (empty_a, empty_b) = (number::blank(&a.1), number::blank(&b.1));
        if empty_a || empty_b {
            return empty_a.cmp(&empty_b);
        }
        let order = match (a.0, b.0) {
            (Some(a), Some(b)) => a.total_cmp(&b),
            _ => a.1.cmp(&b.1),
        };
        if down { order.reverse() } else { order }
    });
    rows.into_iter().map(|(_, _, r)| r).collect()
}

/// Rows a long table shows until someone asks for the rest.
const FOLDED: usize = 50;
/// Cells drawn at most, since every one is built again each frame.
const MOST_CELLS: usize = 2000;

/// Columns a table can have and still wrap to the message's width.
const FITTING_COLUMNS: usize = 5;

pub struct TableLook {
    pub sortable: bool,
    pub sort: Option<Sort>,
    pub all: bool,
    /// The table is still being written.
    pub unsettled: bool,
}

pub fn table(table: &Table, look: TableLook, at: u64, all_at: u64, t: &Tokens, k: &Kit) -> El {
    let columns = table.headers.len();
    let numeric: Vec<bool> = (0..columns).map(|c| column(table, c, look.unsettled).kind.is_some()).collect();
    let place = |cell: El, c: usize| match table.align.get(c) {
        Some(Align::Center) => row().justify_center().child(cell),
        Some(Align::End) => row().justify_end().child(cell),
        // A column of amounts lines up on the right, except the first, which names the row.
        _ if numeric[c] && c > 0 => row().justify_end().child(cell),
        _ => row().child(cell),
    };
    // Each column is as wide as its longest cell, and the longest columns wrap first.
    let tracks = vec![GridTrack::auto(); columns];
    let rows = sorted(table, look.sort);
    let total = rows.len();
    let most = (MOST_CELLS / columns.max(1)).max(1);
    let shown = total.min(if look.all { most } else { FOLDED.min(most) });
    // A table of a few columns wraps its cells to fit the message. A wider one keeps each cell
    // on its line and scrolls sideways, since a scrolling row has no width to wrap to.
    let fits = columns <= FITTING_COLUMNS;
    let mut grid = if fits { el().w_full() } else { el().grow(1.0) }.grid_columns(&tracks).role("table").row_count(total + 1).column_count(columns);
    for (c, name) in table.headers.iter().enumerate() {
        let on = look.sort.filter(|(by, _)| *by == c);
        let mut head = row().gap(4.0).center_y().shrink().child(label(name.clone(), 11.5, 600.0, if on.is_some() { t.text } else { t.dim }).wrap_anywhere().shrink());
        if let Some((_, down)) = on {
            head = head.child(rune::icon(&icons::DOWN, 10.0).color(t.dim).rotate(if down { 0.0 } else { std::f32::consts::PI }));
        }
        let mut cell = place(head, c).key(format!("head-{c}")).px(12.0).py(8.0).border_sides([0.0, 0.0, 1.0, 0.0], t.line).role("columnheader").row_index(1).column_index(c + 1).sorted(on.map(|(_, down)| !down));
        if look.sortable {
            let next = match on {
                Some((_, false)) => Some((c, true)),
                Some((_, true)) => None,
                None => Some((c, false)),
            };
            cell = cell.label(format!("Sort by {name}")).focusable(true).touch(t).on_press(move |s: &mut State| Rc::make_mut(&mut s.views).sort_by(at, next));
        }
        grid = grid.child(cell);
    }
    for (r, cells) in rows.into_iter().take(shown).enumerate() {
        for c in 0..columns {
            let words = cells.get(c).map_or("", String::as_str);
            let cell = place(cell_words(words, t, k), c).key(format!("cell-{r}-{c}")).px(12.0).py(7.0).role("cell").row_index(r + 2).column_index(c + 1);
            grid = grid.child(if r + 1 == shown { cell } else { cell.border_sides([0.0, 0.0, 1.0, 0.0], t.line.alpha(0.6)) });
        }
    }
    let block = col().w_full().radius(RADIUS).fill(t.panel).border(1.0, t.line).child(if fits { grid } else { row().w_full().scroll_x().child(grid) });
    if shown == total {
        block
    } else if look.all {
        block.child(row().w_full().px(12.0).py(7.0).border_sides([1.0, 0.0, 0.0, 0.0], t.line).child(label(format!("The first {shown} of {total} rows."), 12.0, 450.0, t.dim)))
    } else {
        block.child(parts::show_all(total, "rows", all_at, t))
    }
}

/// A cell is inline Markdown, and most are plain words that need no reading. One that opens
/// like a list, a heading or a quote is its words, since a cell holds no blocks.
fn cell_words(words: &str, t: &Tokens, k: &Kit) -> El {
    let opens_block = words.starts_with(['#', '>']) || ["- ", "* ", "+ "].iter().any(|mark| words.starts_with(mark)) || words.split_once(['.', ')']).is_some_and(|(n, rest)| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) && rest.starts_with(' '));
    if !opens_block && (words.contains(['`', '*', '_', '[', '~']) || words.contains("://")) {
        return theme::prose_markdown(words).build(k).selection_group(false).shrink();
    }
    label(words, 13.0, 450.0, t.text).wrap_anywhere().selectable(true).shrink()
}

#[derive(Clone, Copy, PartialEq)]
pub enum ChartKind {
    Bar,
    Line,
}

struct Series {
    name: String,
    /// Not a number where the table has nothing, which a chart leaves as a gap.
    values: Vec<f32>,
    unit: String,
}

/// Points past this are too many to tell apart at a message's width.
const MOST_POINTS: usize = 60;
const MOST_SERIES: usize = 6;

/// A table as a chart: the first column names each point and every other column is a series
/// written in one unit. Nothing when a column is not, since a chart of part of a table would
/// leave out what the agent wrote.
fn series(table: &Table) -> Option<(Vec<String>, Vec<Series>)> {
    let columns = table.headers.len();
    if table.rows.is_empty() || table.rows.len() > MOST_POINTS || !(2..=MOST_SERIES + 1).contains(&columns) {
        return None;
    }
    let names = table.rows.iter().map(|r| r.first().cloned().unwrap_or_default()).collect();
    let series: Option<Vec<Series>> = (1..columns)
        .map(|c| {
            let unit = column(table, c, false).unit?;
            let values = table.rows.iter().map(|r| r.get(c).and_then(|cell| number::read(cell)).map_or(f32::NAN, |a| a.written as f32)).collect();
            Some(Series { name: table.headers[c].clone(), values, unit })
        })
        .collect();
    Some((names, series?))
}

/// Bars lie on their side once their names would not fit under them.
fn sideways(names: &[String]) -> bool {
    names.len() > 6 || names.iter().any(|name| name.chars().count() > 14)
}

pub struct ChartLook<'a> {
    pub kind: ChartKind,
    pub title: Option<&'a str>,
    pub unit: Option<&'a str>,
    /// The chart and point under the pointer.
    pub hovered: Option<(u64, usize)>,
}

pub fn chart(look: ChartLook, table: &Table, at: u64, t: &Tokens, k: &Kit) -> Option<El> {
    let (names, series) = series(table)?;
    let said = |unit: &str| {
        let unit = look.unit.unwrap_or(unit).to_owned();
        move |v: f32| number::say(v, &unit)
    };
    let inks = [t.running, t.succeeded, t.gated, t.failed, t.brand, t.dim];
    let name = look.title.unwrap_or("Chart");
    let hover = |key: u64| move |s: &mut State, i: Option<usize>| {
        let now = i.map(|i| (key, i));
        // A pointer leaving one chart must not clear the point it entered on another.
        if s.views.hover() != now && (now.is_some() || s.views.hover().is_some_and(|(k, _)| k == key)) {
            Rc::make_mut(&mut s.views).set_hover(now);
        }
    };
    let hovered = |key: u64| look.hovered.filter(|(k, _)| *k == key).map(|(_, i)| i);
    let drawn = match look.kind {
        ChartKind::Line => {
            let one_unit = series.iter().all(|s| s.unit == series[0].unit);
            let unit = if one_unit { series[0].unit.as_str() } else { "" };
            let mut chart = LineChart::new(format!("chart-{at}")).label(name).labels(names).height(200.0).format(said(unit)).hovered(hovered(at)).on_hover(hover(at));
            for (i, s) in series.into_iter().enumerate() {
                chart = chart.series_colored(s.name, s.values, inks[i % inks.len()]);
            }
            chart.build(k)
        }
        ChartKind::Bar => {
            let several = series.len() > 1;
            let sideways = sideways(&names);
            let mut all = col().w_full().gap(GAP);
            for (i, s) in series.into_iter().enumerate() {
                let key = super::hash(&(at, i));
                let mut bars = BarChart::new(format!("chart-{at}-{i}")).label(if several { s.name.as_str() } else { name }).bars(names.iter().cloned().zip(s.values)).color(inks[i % inks.len()]).format(said(&s.unit)).hovered(hovered(key)).on_hover(hover(key));
                bars = if sideways { bars.horizontal() } else { bars.height(180.0) };
                let bars = bars.build(k);
                all = all.child(if several { col().key(format!("series-{i}")).w_full().gap(4.0).child(label(s.name, 11.5, 500.0, t.dim).wrap_anywhere()).child(bars) } else { bars });
            }
            all
        }
    };
    let card = col().w_full().padding(14.0).gap(10.0).radius(RADIUS).fill(t.panel).border(1.0, t.line);
    Some(match look.title {
        Some(title) => card.child(heading(title, t)).child(drawn),
        None => card.child(drawn),
    })
}

/// Options side by side, the recommended one marked.
pub fn compare(options: Vec<(String, bool, El)>, t: &Tokens) -> El {
    let cards = options
        .into_iter()
        .map(|(title, recommended, body)| {
            let mut head = row().w_full().gaps(4.0, 8.0).flex_wrap().center_y().child(heading(&title, t).shrink());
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

/// What to call a picture: its file's name, without what a link adds after it.
fn picture_name(src: &str) -> &str {
    if src.starts_with("data:") {
        return "";
    }
    let path = src.split(['?', '#']).next().unwrap_or(src);
    path.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or(path).trim()
}

/// A picture an agent named. Its file is not read here, so it shows what it is called.
pub fn image(src: &str, alt: Option<&str>, t: &Tokens) -> El {
    let name = match picture_name(src) {
        "" => "Image",
        name => name,
    };
    let chip = row().gap(8.0).px(10.0).py(7.0).radius(8.0).fill(t.panel).border(1.0, t.line).center_y().shrink().child(rune::icon(&icons::IMAGE, 14.0).color(t.dim)).child(theme::mono(name, 12.0, t.dim).wrap_anywhere().selectable(true).shrink());
    let said = alt.map_or_else(|| name.to_owned(), |alt| format!("{name}: {alt}"));
    let line = row().w_full().gaps(4.0, 10.0).flex_wrap().center_y().role("img").label(said).child(chip);
    match alt {
        Some(alt) => line.child(label(alt, 12.5, 450.0, t.dim).wrap_anywhere().selectable(true).shrink()),
        None => line,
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
    fn rows_sort_by_amount_and_empty_ones_come_last() {
        let t = read("| Name | Boot |\n| --- | --- |\n| b | 1.2 s |\n| a | 900 ms |\n| c | n/a |\n| d | 2 min |");
        let names = |sort| sorted(&t, sort).iter().map(|r| r[0].clone()).collect::<Vec<_>>().join("");
        assert_eq!(names(None), "bacd");
        assert_eq!(names(Some((1, false))), "abdc");
        assert_eq!(names(Some((1, true))), "dbac");
        assert_eq!(names(Some((0, true))), "dcba");
        assert_eq!(names(Some((9, false))), "bacd");
    }

    #[test]
    fn a_column_of_mixed_kinds_sorts_as_words() {
        let t = read("| Name | Size |\n| --- | --- |\n| a | 10 MB |\n| b | 9 s |");
        assert!(column(&t, 1, false).kind.is_none());
        assert!(column(&read("| A | B |\n| --- | --- |\n| a | 10 |\n| b | 9 |\n| c | $"), 1, true).kind.is_some());
    }

    #[test]
    fn a_chart_takes_a_table_whose_columns_are_each_in_one_unit() {
        let t = read("| Day | Runs | Cost |\n| --- | --- | --- |\n| Mon | 4 | $1.20 |\n| Tue | n/a | $3 |");
        let (names, series) = series(&t).unwrap();
        assert_eq!(names, ["Mon", "Tue"]);
        assert_eq!(series[0].values[0], 4.0);
        assert!(series[0].values[1].is_nan());
        assert_eq!((series[1].values.as_slice(), series[1].unit.as_str()), ([1.2, 3.0].as_slice(), "$"));
        for refused in ["| Day | Note |\n| --- | --- |\n| Mon | ok |", "| Day | Boot |\n| --- | --- |\n| Mon | 1.2 s |\n| Tue | 900 ms |", "| Day | Runs | Note |\n| --- | --- | --- |\n| Mon | 4 | ok |"] {
            assert!(super::series(&read(refused)).is_none(), "{refused}");
        }
    }

    #[test]
    fn a_picture_is_called_by_its_file() {
        assert_eq!(picture_name("artifacts/boot.png"), "boot.png");
        assert_eq!(picture_name("https://x.dev/a.png?tok=1/2"), "a.png");
        assert_eq!(picture_name("shots/"), "shots");
        assert_eq!(picture_name("data:image/png;base64,AAAA/BBB"), "");
        assert_eq!(picture_name(""), "");
    }
}
