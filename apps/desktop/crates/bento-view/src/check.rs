//! What a view's writer is told about it before it is sent, and how views are counted.

use crate::{Body, Element, Node, Tag, View, chart, parse};

/// Problems said in one report. More than this helps nobody fix the first.
const MOST_SAID: usize = 20;

/// A line that opens or closes a code fence: its mark, how long it is, and what follows.
pub(crate) fn fence(line: &str) -> Option<(char, usize, &str)> {
    let indent = line.len() - line.trim_start_matches(' ').len();
    let rest = line.trim_start_matches(' ');
    let mark = rest.chars().next().filter(|c| matches!(c, '`' | '~'))?;
    let length = rest.chars().take_while(|c| *c == mark).count();
    (indent <= 3 && length >= 3).then(|| (mark, length, rest[length..].trim()))
}

/// What a list item or a quote puts before a fence.
fn unprefixed(line: &str) -> &str {
    let line = line.trim_start();
    let line = line.trim_start_matches(['>', ' ']);
    let digits = line.trim_start_matches(|c: char| c.is_ascii_digit());
    let after_number = digits
        .strip_prefix(['.', ')'])
        .filter(|_| digits.len() < line.len());
    match after_number.or_else(|| line.strip_prefix(['-', '*', '+'])) {
        Some(rest) if rest.starts_with(' ') => rest.trim_start(),
        _ => line,
    }
}

/// One `view` block of a reply.
pub(crate) struct Span {
    /// The line the view's text starts on, counted from one.
    pub line: usize,
    /// The view's text, between the fences.
    pub text: std::ops::Range<usize>,
    /// The block with its fences, as whole lines.
    pub block: std::ops::Range<usize>,
    /// The fence starts its line: it is not inside a list item or a quote.
    pub bare: bool,
    /// Its closing fence was met.
    pub closed: bool,
}

/// The `view` blocks of a reply. A block cut off before its closing fence runs to the end, as
/// it does when it is drawn.
pub(crate) fn spans(text: &str) -> Vec<Span> {
    let mut found = Vec::new();
    // The fence that is open, and the view under it once it is known to be one.
    let mut open: Option<(char, usize, Option<Span>)> = None;
    let mut at = 0;
    for (number, line) in text.split_inclusive('\n').enumerate() {
        let here = at;
        at += line.len();
        let Some((mark, length, info)) = fence(unprefixed(line.trim_end())) else {
            continue;
        };
        match &mut open {
            None => {
                let word = info.split_whitespace().next().unwrap_or_default();
                let view = word.eq_ignore_ascii_case("view").then(|| Span {
                    line: number + 2,
                    text: at..text.len(),
                    block: here..text.len(),
                    bare: line.starts_with(['`', '~']),
                    closed: false,
                });
                open = Some((mark, length, view));
            }
            Some((was, least, view)) if mark == *was && length >= *least && info.is_empty() => {
                if let Some(mut span) = view.take() {
                    span.text.end = span.text.start + text[span.text.start..here].trim_end_matches('\n').len();
                    span.block.end = at;
                    span.closed = true;
                    found.push(span);
                }
                open = None;
            }
            Some(_) => {}
        }
    }
    found.extend(open.and_then(|(_, _, view)| view));
    found
}

/// The `view` blocks of a reply, each with the line its text starts on.
pub fn blocks(text: &str) -> Vec<(usize, &str)> {
    spans(text)
        .into_iter()
        .map(|span| (span.line, &text[span.text]))
        .collect()
}

fn each<'a>(nodes: &'a [Node], see: &mut impl FnMut(&'a Element)) {
    for node in nodes {
        if let Node::Element(e) = node {
            see(e);
            each(e.children(), see);
        }
    }
}

/// The tag a container is empty without.
fn item_of(tag: Tag) -> Option<Tag> {
    Tag::ALL
        .into_iter()
        .find(|item| item.spec().parent == Some(tag))
}

/// Where a view reads without a problem and still will not draw as its writer meant.
pub fn shortfalls(view: &View) -> Vec<String> {
    let mut said = Vec::new();
    each(&view.nodes, &mut |e| {
        let name = e.tag.name();
        if !e.tag.has_part() {
            said.push(format!(
                "<{name}> is not drawn yet. Its words are shown without it."
            ));
            return;
        }
        if let Some(item) = item_of(e.tag)
            && e.items(item).next().is_none()
        {
            said.push(format!("<{name}> has no <{}> in it.", item.name()));
        }
        match &e.body {
            Body::Raw(text) if text.trim().is_empty() && e.tag != Tag::Badge => {
                said.push(format!("<{name}> is empty."));
            }
            Body::Table(table) if table.is_empty() => {
                said.push(format!("<{name}> needs a Markdown table inside it."));
            }
            Body::Table(table) if e.tag == Tag::Chart => {
                if let Err(why) = chart::series(table) {
                    said.push(format!("<Chart> is shown as a table: {why}."));
                }
            }
            _ => {}
        }
    });
    said
}

/// A code fence inside a view ends the view's own block where the reply is read.
fn fences_inside(src: &str) -> Vec<(usize, String)> {
    src.lines()
        .enumerate()
        .filter(|(_, line)| fence(line).is_some())
        .map(|(i, _)| {
            let said = "A code fence inside a view ends the view early. Use <Code> for code.";
            (i + 1, said.to_owned())
        })
        .collect()
}

/// How one view turns out.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Outcome {
    AsWritten,
    /// It draws, after something was put right, left out or shown another way.
    PutRight,
    /// It is shown as a code block.
    Refused,
}

/// Every problem with the view's text, by line where one is known, in the order of the text.
fn problems(src: &str) -> Result<Vec<(Option<usize>, String)>, crate::Refusal> {
    let view = parse(src)?;
    let mut notes: Vec<_> = view.notes.iter().collect();
    notes.sort_by_key(|note| note.at);
    let mut found = Vec::new();
    let (mut line, mut counted) = (1, 0);
    for note in notes {
        let at = note.at.min(src.len());
        line += src.as_bytes()[counted..at]
            .iter()
            .filter(|b| **b == b'\n')
            .count();
        counted = at;
        found.push((Some(line), note.problem.to_string()));
    }
    found.extend(
        fences_inside(src)
            .into_iter()
            .map(|(line, said)| (Some(line), said)),
    );
    found.extend(shortfalls(&view).into_iter().map(|said| (None, said)));
    found.extend(crate::state::faults(&view).into_iter().map(|said| (None, said)));
    if found.is_empty()
        && !view
            .nodes
            .iter()
            .any(|node| matches!(node, Node::Element(_)))
    {
        found.push((None, "This is only text. A view needs a tag.".to_owned()));
    }
    Ok(found)
}

pub fn outcome(src: &str) -> Outcome {
    match problems(src) {
        Err(_) => Outcome::Refused,
        Ok(found) if found.is_empty() => Outcome::AsWritten,
        Ok(_) => Outcome::PutRight,
    }
}

fn report_one(src: &str, first_line: usize) -> String {
    let found = match problems(src) {
        Ok(found) => found,
        Err(refusal) => {
            return format!("This view will not draw. It is shown as a code block: {refusal}");
        }
    };
    if found.is_empty() {
        return "This view draws as written.".to_owned();
    }
    let mut out = String::from("This view draws, but not as written:\n");
    for (line, said) in found.iter().take(MOST_SAID) {
        match line {
            Some(line) => out.push_str(&format!("- Line {}: {said}\n", line + first_line - 1)),
            None => out.push_str(&format!("- {said}\n")),
        }
    }
    if found.len() > MOST_SAID {
        out.push_str(&format!("- And {} more.\n", found.len() - MOST_SAID));
    }
    out.push_str("Fix these and check it again.");
    out
}

/// What will happen to the view in `text` when it is drawn, in words its writer can act on.
/// `text` is one view's own text, or a reply holding `view` blocks.
pub fn report(text: &str) -> String {
    let found = blocks(text);
    match found.as_slice() {
        [] => report_one(text, 1),
        [(line, body)] => report_one(body, *line),
        many => many
            .iter()
            .enumerate()
            .map(|(i, (line, body))| format!("View {}:\n{}", i + 1, report_one(body, *line)))
            .collect::<Vec<_>>()
            .join("\n\n"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const CLEAN: &str = "<Card title=\"One\">\nWords.\n</Card>";

    #[test]
    fn a_clean_view_draws_as_written_alone_or_in_its_reply() {
        assert_eq!(report(CLEAN), "This view draws as written.");
        let reply = format!("Here it is.\n\n```view\n{CLEAN}\n```\n\nAnything else?");
        assert_eq!(report(&reply), "This view draws as written.");
        assert_eq!(outcome(CLEAN), Outcome::AsWritten);
    }

    #[test]
    fn each_problem_names_its_line_in_what_was_sent() {
        let view = "<Card>\nWords.\n<Sparkle>hi</Sparkle>\n</Card>\n<Tabs>";
        let said = report(view);
        assert!(
            said.starts_with("This view draws, but not as written:"),
            "{said}"
        );
        assert!(said.contains("- Line 3: <Sparkle> is not a tag."), "{said}");
        assert!(said.contains("- Line 5: <Tabs> has no </Tabs>."), "{said}");
        let said = report(&format!("Intro.\n\n```view\n{view}\n```"));
        assert!(said.contains("- Line 6: <Sparkle> is not a tag."), "{said}");
    }

    #[test]
    fn a_fence_inside_a_view_is_caught() {
        let said = report("<Card>\n```ts\nconst a = 1;\n```\n</Card>");
        assert!(
            said.contains("- Line 2: A code fence inside a view ends the view early."),
            "{said}"
        );
        let reply = "```view\n<Card>\n```ts\nconst a = 1;\n```\n</Card>\n```";
        assert_ne!(report(reply), "This view draws as written.");
    }

    #[test]
    fn what_reads_but_will_not_draw_as_meant_is_said() {
        for (view, said) in [
            (
                "<Stat label=\"a\" value={n * 2} />",
                "reads `n`, which no <State> declares.",
            ),
            ("<Tabs>\n</Tabs>", "<Tabs> has no <Tab> in it."),
            (
                "<Table>\nwords\n</Table>",
                "<Table> needs a Markdown table inside it.",
            ),
            ("<Diagram>\n</Diagram>", "<Diagram> is empty."),
            (
                "<Chart>\n| A | Boot |\n| --- | --- |\n| x | 1.2 s |\n| y | 900 ms |\n</Chart>",
                "<Chart> is shown as a table: every cell under \"Boot\" has to be a number in the same unit.",
            ),
        ] {
            assert!(report(view).contains(said), "{view}: {}", report(view));
            assert_eq!(outcome(view), Outcome::PutRight, "{view}");
        }
        assert!(report("Just words.").contains("This is only text."));
    }

    #[test]
    fn a_long_list_of_problems_is_cut_short_and_a_long_block_refused() {
        let said = report(&"<Abc>\n".repeat(500));
        assert_eq!(said.matches("- Line").count(), MOST_SAID);
        assert!(said.contains("- And 480 more."), "{said}");
        let long = "x".repeat(crate::MAX_BYTES + 1);
        assert!(report(&long).starts_with("This view will not draw."));
        assert_eq!(outcome(&long), Outcome::Refused);
    }

    #[test]
    fn view_blocks_are_found_as_the_app_finds_them() {
        let reply = [
            "1. ```View title",
            "<Card>a</Card>",
            "```",
            "> ~~~view",
            "> <Card>b</Card>",
            "> ~~~",
            "```view-source",
            "no",
            "```",
            "````markdown",
            "```view",
            "quoted, not a view",
            "```",
            "````",
            "```view",
            "<Card>cut off",
        ]
        .join("\n");
        let found: Vec<&str> = blocks(&reply).into_iter().map(|(_, body)| body).collect();
        assert_eq!(
            found,
            ["<Card>a</Card>", "> <Card>b</Card>", "<Card>cut off"]
        );
        assert_eq!(blocks(&reply)[0].0, 2);
        assert!(blocks("No view here.\n```ts\nlet a;\n```").is_empty());
    }
}
