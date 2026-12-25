//! A read view as elements: which part each tag is, and where a part sits in the block.

use bento_view::expr::Val;
use bento_view::state::{self, Values};
use bento_view::{Body, Element, Node, Table, Tag, Value, View};
use rune::{El, col};
use rune_kit::Kit;

use super::parts::{self, Tone};
use super::{actions, code, controls, data};
use super::{Shown, hash};
use crate::theme::{self, Tokens};

pub struct Ctx<'a> {
    pub t: &'a Tokens,
    pub k: &'a Kit,
    pub shown: &'a Shown,
    pub(super) around: &'a super::Around,
    /// More of the block may still arrive.
    pub streaming: bool,
    /// The block being drawn and its values, once it is known to have any.
    pub(super) live: Option<(u64, &'a Values)>,
}

/// The block at place `at`, or nothing when there is nothing to draw and the code block should
/// stand instead.
pub fn view(view: &View, src: &str, at: u64, c: &Ctx) -> Option<El> {
    if view.nodes.is_empty() && !c.streaming {
        return None;
    }
    if c.live.is_none() && state::is_live(view) {
        let values = c.shown.values(at, state::declared(view));
        let settled = state::settle(view, &values);
        return self::view(&settled, src, at, &Ctx { live: Some((at, &values)), ..*c });
    }
    let mut body = flow(&view.nodes, at, c).key("view");
    if c.streaming {
        if view.open {
            body = body.child(parts::writing(c.t));
        }
    } else if let Some(rest) = view.cut_at.and_then(|cut| src.get(cut..)).map(str::trim).filter(|rest| !rest.is_empty()) {
        body = body.child(parts::code(None, rest, c.t));
    }
    Some(body)
}

/// Nodes one under another, with a run of badges or of figures side by side.
fn flow(nodes: &[Node], at: u64, c: &Ctx) -> El {
    let mut out = col().w_full().gap(parts::GAP);
    let mut i = 0;
    while i < nodes.len() {
        let run = run_of(&nodes[i..]);
        if unseen(&nodes[i]) {
            // Skipped and not drawn empty, so that it leaves no gap.
        } else if run > 0 {
            let cells = nodes[i..i + run].iter().enumerate().map(|(j, n)| node(n, i + j, at, c)).collect();
            out = out.child(parts::line_of(&nodes[i], cells).key(format!("run-{i}")));
        } else {
            out = out.child(node(&nodes[i], i, at, c));
        }
        i += run.max(1);
    }
    out
}

/// A node that takes no room: what a view declares, and what a condition hides.
fn unseen(n: &Node) -> bool {
    matches!(n, Node::Element(e) if e.tag == Tag::State || (e.tag == Tag::Show && e.value("when") == Some(&Value::Flag(false))))
}

/// How many nodes from the first are the same tag, for the tags that sit in a line. A lone one
/// counts, so that it keeps its own width.
fn run_of(nodes: &[Node]) -> usize {
    let inline = |n: &Node| match n {
        Node::Element(e) if matches!(e.tag, Tag::Badge | Tag::Stat) => Some(e.tag),
        _ => None,
    };
    let Some(tag) = nodes.first().and_then(inline) else { return 0 };
    nodes.iter().take_while(|n| inline(n) == Some(tag)).count()
}

fn node(n: &Node, i: usize, parent: u64, c: &Ctx) -> El {
    match n {
        Node::Text(words) => words_of(words, c).key(format!("text-{i}")),
        Node::Element(e) => element(e, hash(&(parent, i)), c).key(format!("{}-{i}", e.tag.name())),
    }
}

fn words_of(words: &str, c: &Ctx) -> El {
    theme::prose_markdown(words).build(c.k).selection_group(false).w_full()
}

fn element(e: &Element, at: u64, c: &Ctx) -> El {
    let t = c.t;
    match e.tag {
        Tag::Columns => parts::columns(each(e.children(), at, c)),
        Tag::Grid => parts::grid(e.number("columns").map_or(2, |n| n as usize), each(e.children(), at, c)),
        Tag::Card => parts::card(said(e, "title").as_deref(), flow(e.children(), at, c), t),
        Tag::Tabs => {
            let tabs: Vec<&Element> = e.items(Tag::Tab).collect();
            let picked = c.shown.tab(at).min(tabs.len().saturating_sub(1));
            let labels = tabs.iter().enumerate().map(|(i, tab)| said(tab, "label").unwrap_or_else(|| format!("Tab {}", i + 1))).collect();
            let body = tabs.get(picked).map(|tab| flow(tab.children(), hash(&(at, picked)), c));
            with_strays(e, Tag::Tab, parts::tabs(labels, picked, body, at, t), at, c)
        }
        Tag::Details => {
            let open = c.shown.open(at, e.flag("open"));
            let body = open.then(|| flow(e.children(), at, c));
            parts::details(said(e, "summary").as_deref().unwrap_or("Details"), open, body, at, t)
        }
        Tag::Callout => parts::callout(tone(e), said(e, "title").as_deref(), flow(e.children(), at, c), t),
        Tag::Stat => parts::stat(said(e, "label").as_deref(), &said(e, "value").unwrap_or_default(), said(e, "hint").as_deref(), tone(e), t),
        Tag::Badge => parts::badge(e.raw().unwrap_or_default(), tone(e), t),
        Tag::Keys => {
            let rows = e.items(Tag::Key).enumerate().map(|(i, key)| (said(key, "label").unwrap_or_default(), flow(key.children(), hash(&(at, i)), c)));
            with_strays(e, Tag::Key, parts::keys(rows.collect(), t), at, c)
        }
        Tag::Code | Tag::Diff | Tag::Tree if e.raw().is_none_or(|text| text.trim().is_empty()) => plain(e, at, c),
        Tag::Code => {
            let file = said(e, "file");
            let lang = said(e, "lang").or_else(|| file.as_deref().map(|f| code::lang_of(f).to_owned())).unwrap_or_default();
            let name = title_of(e);
            code::code((!name.is_empty()).then_some(name.as_str()), fence_word(&lang), e.raw().unwrap_or_default(), t, c.k)
        }
        Tag::Diff => code::diff(said(e, "file").as_deref(), e.raw().unwrap_or_default(), c.shown.open(at, false), at, t),
        Tag::Tree => code::tree(said(e, "title").as_deref(), e.raw().unwrap_or_default(), c.shown.open(at, false), at, t),
        Tag::Steps => {
            let steps = e.items(Tag::Step).enumerate().map(|(i, step)| (said(step, "title").unwrap_or_else(|| format!("Step {}", i + 1)), flow(step.children(), hash(&(at, i)), c)));
            with_strays(e, Tag::Step, code::steps(steps.collect(), t), at, c)
        }
        Tag::Diagram if e.raw().is_some_and(|source| !source.trim().is_empty()) => data::diagram(said(e, "title").as_deref(), e.raw().unwrap_or_default(), e.open, t, c.k),
        Tag::Table if e.table().is_some_and(|table| !table.is_empty()) => {
            let all_at = hash(&(at, "all"));
            let none = rune::TextEdit::default();
            let filter = e.flag("filter").then(|| c.shown.filter(at).unwrap_or(&none));
            let look = data::TableLook { filter, sortable: e.flag("sortable"), sort: c.shown.sort(at), all: c.shown.open(all_at, false), unsettled: e.open };
            data::table(e.table().expect("checked above"), look, at, all_at, t, c.k)
        }
        Tag::Chart if e.table().is_some_and(|table| !table.is_empty()) => {
            let table = e.table().expect("checked above");
            let kind = if e.text("kind") == Some("line") { data::ChartKind::Line } else { data::ChartKind::Bar };
            let (title, unit) = (said(e, "title"), said(e, "unit"));
            let look = data::ChartLook { kind, title: title.as_deref(), unit: unit.as_deref(), hovered: c.shown.hover() };
            // A table that does not chart, or is still arriving, is shown as the table it is.
            data::chart(look, table, at, t, c.k).filter(|_| !e.open).unwrap_or_else(|| {
                let all_at = hash(&(at, "all"));
                let look = data::TableLook { filter: None, sortable: false, sort: None, all: c.shown.open(all_at, false), unsettled: e.open };
                let table = data::table(table, look, at, all_at, t, c.k);
                match &title {
                    Some(title) => rune::col().w_full().gap(8.0).child(parts::heading(title, t)).child(table),
                    None => table,
                }
            })
        }
        Tag::Compare => {
            let options = e.items(Tag::Option).enumerate().map(|(i, option)| (said(option, "title").unwrap_or_else(|| format!("Option {}", i + 1)), option.flag("recommended"), flow(option.children(), hash(&(at, i)), c)));
            with_strays(e, Tag::Option, data::compare(options.collect(), t), at, c)
        }
        Tag::Timeline => {
            let events = e.items(Tag::Event).enumerate().map(|(i, event)| (said(event, "when").unwrap_or_default(), said(event, "title"), flow(event.children(), hash(&(at, i)), c)));
            with_strays(e, Tag::Event, data::timeline(events.collect(), t), at, c)
        }
        Tag::Choices => {
            let words: Vec<String> = e.items(Tag::Choice).map(|choice| choice.raw().unwrap_or_default().trim().to_owned()).filter(|w| !w.is_empty()).collect();
            // Not while the set is still arriving: the next choice may be the one meant.
            let live = c.around.answers && c.around.turn.open() && !c.streaming && !e.open;
            let picked = words.iter().position(|w| c.around.turn.chose(w));
            with_strays(e, Tag::Choice, actions::choices(words, picked, live, c.around.home, t), at, c)
        }
        Tag::Copy if e.raw().is_some_and(|text| !text.trim().is_empty()) => actions::copy(said(e, "label").as_deref(), e.raw().unwrap_or_default(), at, c.around.copied.as_deref(), t, c.k),
        Tag::Open if e.text("file").is_some_and(|file| !file.trim().is_empty()) => {
            let line = e.number("line").map(|n| n as usize);
            let feature = c.around.feature.clone().filter(|_| !e.open);
            actions::open(e.text("file").unwrap_or_default().trim(), line, e.raw(), feature, t)
        }
        Tag::Image => {
            let (src, alt) = (said(e, "src").unwrap_or_default(), said(e, "alt"));
            // A picture still arriving in a draft is a name: its file may not be written yet.
            match c.around.picture(src.trim()).filter(|_| !c.streaming) {
                Some((file, seen)) if seen.missing() => crate::media::asking(data::image(&src, alt.as_deref(), t).key(format!("view-picture-{at}")), file),
                Some((file, seen)) => data::picture(file, seen, alt.as_deref(), at, t),
                None => data::image(&src, alt.as_deref(), t),
            }
        }
        Tag::State => col(),
        // A condition that could not be worked out hides nothing an agent wrote.
        Tag::Show if e.value("when") == Some(&Value::Flag(false)) => col(),
        Tag::Show => flow(e.children(), at, c),
        Tag::Slider | Tag::Toggle | Tag::Select => control(e, at, c).unwrap_or_else(|| plain(e, at, c)),
        _ => plain(e, at, c),
    }
}

/// The control `e` is, showing the value it is bound to.
fn control(e: &Element, at: u64, c: &Ctx) -> Option<El> {
    let (block, values) = c.live?;
    let name = e.text("bind")?;
    let bound = controls::Bound { block, name, at };
    let words = said(e, "label");
    let words = words.as_deref().unwrap_or(name);
    // A value of another kind than the control sets shows the control at rest, since the next
    // press sets one it can show.
    Some(match (e.tag, values.get(name)?) {
        (Tag::Slider, value) => {
            let (min, max) = state::range(e);
            let value = if let Val::Number(n) = value { *n } else { min };
            controls::slider(bound, words, value, (min, max), e.number("step"), c.t, c.k)
        }
        (Tag::Toggle, value) => controls::toggle(bound, words, matches!(value, Val::Flag(true)), c.t, c.k),
        (Tag::Select, picked) => {
            let options = state::options(e);
            if options.is_empty() {
                return None;
            }
            controls::select(bound, words, &options, picked, c.t, c.k)
        }
        _ => return None,
    })
}

/// `lang` as a code fence may name it: one word, and none that the kit draws as something
/// other than code.
fn fence_word(lang: &str) -> &str {
    let one_word = lang.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '#' | '_'));
    let drawn = ["mermaid", "view", "math", "latex", "tex"].iter().any(|d| lang.eq_ignore_ascii_case(d));
    if one_word && !drawn { lang } else { "" }
}

/// An attribute as words. A value that could not be worked out shows as it was written, so
/// a part is never blank where the agent wrote something.
fn said(e: &Element, name: &str) -> Option<String> {
    Some(match e.value(name)? {
        Value::Text(words) => words.clone(),
        Value::Number(n) => n.to_string(),
        Value::Flag(on) => on.to_string(),
        Value::Expr(written) => format!("{{{written}}}"),
    })
}

/// `part`, with whatever `e` holds that is not one of its `item`s under it.
fn with_strays(e: &Element, item: Tag, part: El, at: u64, c: &Ctx) -> El {
    let strays: Vec<(usize, &Node)> = e.children().iter().enumerate().filter(|(_, n)| !unseen(n) && !matches!(n, Node::Element(e) if e.tag == item)).collect();
    if strays.is_empty() {
        return part;
    }
    // Past any item's own place, which is `hash(at, index)`.
    let under = hash(&(at, "strays"));
    strays.into_iter().fold(col().w_full().gap(parts::GAP).child(part.key("part")), |all, (i, n)| all.child(node(n, i, under, c)))
}

fn each(nodes: &[Node], at: u64, c: &Ctx) -> Vec<El> {
    nodes.iter().enumerate().filter(|(_, n)| !unseen(n)).map(|(i, n)| node(n, i, at, c)).collect()
}

fn tone(e: &Element) -> Tone {
    match e.text("tone") {
        Some("info") => Tone::Info,
        Some("success") => Tone::Success,
        Some("warning") => Tone::Warning,
        Some("danger") => Tone::Danger,
        _ => Tone::Neutral,
    }
}

/// A tag with no part of its own yet: its words, so nothing an agent wrote goes missing.
fn plain(e: &Element, at: u64, c: &Ctx) -> El {
    let t = c.t;
    let title = title_of(e);
    let title = (!title.is_empty()).then_some(title.as_str());
    match &e.body {
        Body::Raw(text) if e.tag.spec().content == bento_view::Content::Label => parts::line(text, t),
        Body::Raw(text) => parts::code(title, text, t),
        Body::Table(table) => {
            let table = words_of(&pipe_table(table), c);
            match title {
                Some(title) => col().w_full().gap(6.0).child(parts::heading(title, t)).child(table),
                None => table,
            }
        }
        Body::Flow(nodes) => {
            let body = flow(nodes, at, c);
            match title {
                Some(title) => col().w_full().gap(6.0).child(parts::heading(title, t)).child(body),
                None => body,
            }
        }
        Body::Empty => match title {
            Some(title) => parts::line(title, t),
            None => col(),
        },
    }
}

/// Every attribute a person would read, in the order they would read it.
fn title_of(e: &Element) -> String {
    let mut words: Vec<String> = ["when", "title", "summary", "label", "alt"].iter().filter_map(|name| said(e, name)).collect();
    if let Some(file) = said(e, "file") {
        words.push(match said(e, "lines").or_else(|| said(e, "line")) {
            Some(lines) => format!("{file}:{lines}"),
            None => file,
        });
    }
    if e.flag("recommended") {
        words.push("Recommended".into());
    }
    words.join(" · ")
}

fn pipe_table(table: &Table) -> String {
    let cell = |s: &String| s.replace('|', "\\|");
    let line = |cells: &[String]| format!("| {} |\n", cells.iter().map(cell).collect::<Vec<_>>().join(" | "));
    let mut out = line(&table.headers);
    out.push_str(&format!("|{}\n", " --- |".repeat(table.headers.len())));
    table.rows.iter().for_each(|r| out.push_str(&line(r)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nodes(src: &str) -> Vec<Node> {
        bento_view::parse(src).unwrap().nodes
    }

    /// Every tag the reader knows, drawn at every length a draft can have.
    #[test]
    fn a_view_draws_at_every_length_it_can_arrive_at() {
        let t = theme::tokens("bento", true, &[]);
        let k = theme::kit(&t);
        let shown = Shown::default();
        let every_tag = r#"<Diagram title="d">flowchart TD
  a --> b</Diagram>
<Code file="a.ts" lines="1-2">const a = 1;</Code>
<Diff file="a.ts">-a
+b</Diff>
<Tree>src/
  a.ts</Tree>
<Steps><Step title="One">First</Step></Steps>
<Table sortable>
| A | B |
| --- | --- |
| 1 | 2 |
</Table>
<Chart kind="bar" title="c">
| A | B |
| --- | --- |
| x | 2 |
</Chart>
<Compare><Option title="A" recommended>Good</Option><Option title="B">Bad</Option></Compare>
<Timeline><Event when="Mon" title="Start">It began</Event></Timeline>
<Image src="a.png" alt="A picture" />
<State n={1} />
<Slider bind={n} min={0} max={9} />
<Toggle bind={on} label="On" />
<Select bind={pick} options={["a", "b"]} />
<Show when={n > 1}>Shown</Show>
<Choices><Choice>Go on</Choice></Choices>
<Open file="a.ts" line={3}>a.ts</Open>
<Copy label="Copy">text</Copy>"#;
        let from = crate::view::fixtures::ANSWER.find("```view\n").unwrap() + 8;
        for src in [&crate::view::fixtures::ANSWER[from..], every_tag] {
            for end in (0..=src.len()).filter(|i| src.is_char_boundary(*i)) {
                let part = &src[..end];
                let read = bento_view::parse(part).unwrap();
                for (streaming, answers) in [(true, true), (false, true), (false, false)] {
                    let turn = crate::view::act::Turn { answered: None, latest: true, quiet: true };
                    let around = crate::view::Around { home: crate::view::Home::Session, answers, turn, feature: answers.then(|| "f".to_owned()), copied: None, pictures: Vec::new() };
                    view(&read, part, 7, &Ctx { t: &t, k: &k, shown: &shown, around: &around, streaming, live: None });
                }
            }
        }
    }

    fn first(src: &str) -> Element {
        match nodes(src).remove(0) {
            Node::Element(e) => e,
            Node::Text(words) => panic!("text: {words}"),
        }
    }

    #[test]
    fn a_tag_without_a_part_keeps_every_word_of_its_attributes() {
        assert_eq!(title_of(&first("<Timeline><Event when=\"Mon\" title=\"Start\">x</Event></Timeline>").items(Tag::Event).next().unwrap().clone()), "Mon · Start");
        assert_eq!(title_of(&first("<Code file=\"a.ts\" lines=\"1-2\">x</Code>")), "a.ts:1-2");
        assert_eq!(title_of(&first("<Toggle bind={on} label=\"Dry run\" />")), "Dry run");
        assert_eq!(title_of(&first("<Compare><Option title=\"A\" recommended>x</Option></Compare>").items(Tag::Option).next().unwrap().clone()), "A · Recommended");
    }

    #[test]
    fn a_code_block_is_never_drawn_as_a_diagram() {
        assert_eq!(fence_word("ts"), "ts");
        assert_eq!(fence_word("c++"), "c++");
        assert_eq!(fence_word("Mermaid"), "");
        assert_eq!(fence_word("js {evil}"), "");
    }

    #[test]
    fn a_hidden_part_takes_no_room_and_a_shown_one_draws() {
        let view = bento_view::parse("<State on={false} />\n<Show when={on}>Hidden</Show>\n<Show when={!on}>Shown</Show>\n<Show when={nobody}>Kept</Show>").unwrap();
        let settled = state::settle(&view, &state::declared(&view));
        let seen: Vec<bool> = settled.nodes.iter().map(|n| !unseen(n)).collect();
        assert_eq!(seen, [false, false, true, true]);
    }

    #[test]
    fn a_worked_out_value_shows_as_written() {
        assert_eq!(said(&first("<Stat label=\"Runs\" value={runs} />"), "value").as_deref(), Some("{runs}"));
    }

    #[test]
    fn badges_in_a_row_are_one_run_and_other_tags_are_not() {
        let n = nodes("<Badge>a</Badge>\n<Badge tone=\"info\">b</Badge>\n<Stat value=\"1\" />\n<Card>c</Card>");
        assert_eq!(run_of(&n), 2);
        assert_eq!(run_of(&n[2..]), 1);
        assert_eq!(run_of(&n[3..]), 0);
    }

    #[test]
    fn a_table_goes_back_to_markdown_with_its_bars_kept() {
        let n = nodes("<Table>\n| Name | Use |\n| --- | --- |\n| a\\|b | c |\n</Table>");
        let Node::Element(e) = &n[0] else { panic!("not a table") };
        assert_eq!(pipe_table(e.table().unwrap()), "| Name | Use |\n| --- | --- |\n| a\\|b | c |\n");
    }
}
