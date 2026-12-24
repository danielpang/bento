//! A read view as elements: which part each tag is, and where a part sits in the block.

use bento_view::{Body, Element, Node, Table, Tag, View};
use rune::{El, col};
use rune_kit::Kit;

use super::parts::{self, Tone};
use super::{Shown, hash};
use crate::theme::{self, Tokens};

pub struct Ctx<'a> {
    pub t: &'a Tokens,
    pub k: &'a Kit,
    pub shown: &'a Shown,
    /// More of the block may still arrive.
    pub streaming: bool,
}

/// The block at place `at`, or nothing when there is nothing to draw and the code block should
/// stand instead.
pub fn view(view: &View, src: &str, at: u64, c: &Ctx) -> Option<El> {
    if view.nodes.is_empty() && !c.streaming {
        return None;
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
        if run > 0 {
            let cells = nodes[i..i + run].iter().enumerate().map(|(j, n)| node(n, i + j, at, c)).collect();
            out = out.child(parts::line_of(&nodes[i], cells).key(format!("run-{i}")));
        } else {
            out = out.child(node(&nodes[i], i, at, c));
        }
        i += run.max(1);
    }
    out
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
        Tag::Card => parts::card(e.text("title"), flow(e.children(), at, c), t),
        Tag::Tabs => {
            let tabs: Vec<&Element> = e.items(Tag::Tab).collect();
            let picked = c.shown.tab(at).min(tabs.len().saturating_sub(1));
            let labels = tabs.iter().map(|tab| tab.text("label").unwrap_or_default().to_owned()).collect();
            let body = tabs.get(picked).map(|tab| flow(tab.children(), hash(&(at, picked)), c));
            parts::tabs(labels, picked, body, at, t)
        }
        Tag::Details => {
            let open = c.shown.open(at, e.flag("open"));
            let body = open.then(|| flow(e.children(), at, c));
            parts::details(e.text("summary").unwrap_or_default(), open, body, at, t)
        }
        Tag::Callout => parts::callout(tone(e), e.text("title"), flow(e.children(), at, c), t),
        Tag::Stat => parts::stat(e.text("label"), e.text("value").unwrap_or_default(), e.text("hint"), tone(e), t),
        Tag::Badge => parts::badge(e.raw().unwrap_or_default(), tone(e), t),
        Tag::Keys => {
            let rows = e.items(Tag::Key).enumerate().map(|(i, key)| (key.text("label").unwrap_or_default().to_owned(), flow(key.children(), hash(&(at, i)), c)));
            parts::keys(rows.collect(), t)
        }
        _ => plain(e, at, c),
    }
}

fn each(nodes: &[Node], at: u64, c: &Ctx) -> Vec<El> {
    nodes.iter().enumerate().map(|(i, n)| node(n, i, at, c)).collect()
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
    let title = ["title", "file", "summary", "label", "when"].iter().find_map(|name| e.text(name));
    match &e.body {
        Body::Raw(text) if e.tag.spec().content == bento_view::Content::Label => parts::line(text, t),
        Body::Raw(text) => parts::code(title, text, t),
        Body::Table(table) => words_of(&pipe_table(table), c),
        Body::Flow(nodes) => {
            let body = flow(nodes, at, c);
            match title {
                Some(title) => col().w_full().gap(6.0).child(parts::heading(title, t)).child(body),
                None => body,
            }
        }
        Body::Empty => match e.text("alt") {
            Some(alt) => parts::line(alt, t),
            None => col(),
        },
    }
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
                for streaming in [true, false] {
                    view(&read, part, 7, &Ctx { t: &t, k: &k, shown: &shown, streaming });
                }
            }
        }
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
