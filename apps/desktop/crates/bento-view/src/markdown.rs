//! Views as plain Markdown, for where nothing draws them: a pull request's description.

use crate::check::{fence, spans};
use crate::{Align, Element, Node, Table, Tag, Value, parse, state};

/// `text` with each view block written as the Markdown GitHub shows: a table stays a table, a
/// diagram a Mermaid block, a callout an alert. A view that cannot be read, and one inside a
/// list item or a quote or never closed, stays the code block it is.
pub fn as_markdown(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for span in spans(text) {
        let Some(view) = Some(&span).filter(|s| s.bare && s.closed).and_then(|s| parse(&text[s.text.clone()]).ok()) else {
            continue;
        };
        out.push_str(&text[at..span.block.start]);
        at = span.block.end;
        // A page that cannot run a control shows the view as it starts.
        let written = flow(&state::as_written(state::settle(&view, &state::declared(&view))).nodes);
        if written.is_empty() {
            continue;
        }
        // A blank line on both sides, so that what was a block of its own stays one.
        if !out.is_empty() && !out.ends_with("\n\n") {
            out.push('\n');
        }
        out.push_str(&written);
        out.push('\n');
        if text[at..].lines().next().is_some_and(|line| !line.trim().is_empty()) {
            out.push('\n');
        }
    }
    out.push_str(&text[at..]);
    out
}

/// A view's own words, with a code block or a comment they left open closed, so that it
/// cannot take in what follows the view.
fn words(text: &str) -> String {
    let mut open: Option<(char, usize)> = None;
    for line in text.lines() {
        let Some((mark, length, info)) = fence(line) else { continue };
        match open {
            None => open = Some((mark, length)),
            Some((was, least)) if mark == was && length >= least && info.is_empty() => open = None,
            Some(_) => {}
        }
    }
    let mut out = text.trim().to_owned();
    if let Some((mark, length)) = open {
        out.push('\n');
        out.extend(std::iter::repeat_n(mark, length));
    } else if let Some(at) = out.rfind("<!--")
        && !out[at..].contains("-->")
    {
        out.replace_range(at..at + 1, "&lt;");
    }
    out
}

/// Blocks one after another, a blank line between.
fn flow(nodes: &[Node]) -> String {
    let blocks = nodes.iter().map(|node| match node {
        Node::Text(text) => words(text),
        Node::Element(e) => element(e),
    });
    blocks.filter(|b| !b.is_empty()).collect::<Vec<_>>().join("\n\n")
}

fn said<'a>(e: &'a Element, name: &str) -> Option<&'a str> {
    e.text(name).map(str::trim).filter(|s| !s.is_empty())
}

/// Text that is words, not Markdown: an attribute's value.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        if matches!(c, '\\' | '`' | '*' | '_' | '[' | ']' | '<' | '>' | '|' | '#') {
            out.push('\\');
        }
        out.push(if c == '\n' { ' ' } else { c });
    }
    out
}

fn bold(text: &str) -> String {
    format!("**{}**", plain(text))
}

/// Inline code, with as many backticks around it as it takes.
fn code(text: &str) -> String {
    let text = &text.replace('\n', " ");
    let ticks = "`".repeat(longest_run(text, '`') + 1);
    let pad = if text.starts_with('`') || text.ends_with('`') { " " } else { "" };
    format!("{ticks}{pad}{text}{pad}{ticks}")
}

fn longest_run(text: &str, of: char) -> usize {
    let mut longest = 0;
    let mut run = 0;
    for c in text.chars() {
        run = if c == of { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    longest
}

/// A code block whose fence is longer than any run of backticks inside it.
fn fenced(lang: &str, text: &str) -> String {
    let fence = "`".repeat(longest_run(text, '`').max(2) + 1);
    let lang: String = lang.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '+' | '#')).collect();
    format!("{fence}{lang}\n{}\n{fence}", text.trim_matches('\n'))
}

/// `body` under `head`, a blank line between, either alone when the other is missing.
fn under(head: Option<String>, body: String) -> String {
    match head {
        Some(head) if body.is_empty() => head,
        Some(head) => format!("{head}\n\n{body}"),
        None => body,
    }
}

/// A list item: `mark`, then `body` with its later lines set under the first.
fn item(mark: &str, body: &str) -> String {
    let indent = " ".repeat(mark.len() + 1);
    let mut lines = body.lines();
    let mut out = format!("{mark} {}", lines.next().unwrap_or_default());
    for line in lines {
        out.push('\n');
        if !line.is_empty() {
            out.push_str(&indent);
            out.push_str(line);
        }
    }
    out
}

fn quoted(body: &str) -> String {
    body.lines().map(|line| if line.is_empty() { ">".to_owned() } else { format!("> {line}") }).collect::<Vec<_>>().join("\n")
}

/// A file's extension, which names its language to GitHub.
fn extension(file: &str) -> &str {
    let name = file.rsplit(['/', '\\']).next().unwrap_or(file);
    name.rsplit_once('.').map_or("", |(_, ext)| ext)
}

fn element(e: &Element) -> String {
    let raw = || e.raw().unwrap_or_default();
    let titled = |body: String| under(said(e, "title").map(bold), body);
    match e.tag {
        Tag::Show if e.value("when") == Some(&Value::Flag(false)) => String::new(),
        Tag::Card | Tag::Compare | Tag::Columns | Tag::Grid | Tag::Tabs | Tag::Show => titled(flow(e.children())),
        Tag::Tab => under(said(e, "label").map(bold), flow(e.children())),
        Tag::Option => {
            let pick = if e.flag("recommended") { " (recommended)" } else { "" };
            under(said(e, "title").map(|title| format!("{}{pick}", bold(title))), flow(e.children()))
        }
        Tag::Details => {
            let summary = said(e, "summary").unwrap_or("Details");
            format!("<details>\n<summary>{}</summary>\n\n{}\n\n</details>", html(summary), flow(e.children()))
        }
        Tag::Diagram => titled(fenced("mermaid", raw())),
        Tag::Tree => titled(fenced("text", raw())),
        Tag::Code => {
            let file = said(e, "file");
            let place = file.map(|file| match said(e, "lines") {
                Some(lines) => code(&format!("{file}:{lines}")),
                None => code(file),
            });
            let lang = said(e, "lang").or(file.map(extension)).unwrap_or_default();
            under(said(e, "title").map(bold).or(place), fenced(lang, raw()))
        }
        Tag::Diff => under(said(e, "file").map(code), fenced("diff", raw())),
        Tag::Copy => under(said(e, "label").map(bold), fenced("", raw())),
        Tag::Steps => list(e, Tag::Step, |n, step| item(&format!("{n}."), &under(said(step, "title").map(bold), flow(step.children())))),
        Tag::Keys => list(e, Tag::Key, |_, key| {
            let body = flow(key.children());
            let label = said(key, "label").map(bold).unwrap_or_default();
            // A short value reads on its label's line.
            item("-", &match (label.is_empty(), body.contains('\n')) {
                (true, _) => body,
                (false, true) => format!("{label}\n\n{body}"),
                (false, false) => format!("{label}: {body}"),
            })
        }),
        Tag::Timeline => list(e, Tag::Event, |_, event| {
            let head = [said(event, "when").map(bold), said(event, "title").map(plain)].into_iter().flatten().collect::<Vec<_>>().join(" ");
            item("-", &under(Some(head).filter(|h| !h.is_empty()), flow(event.children())))
        }),
        Tag::Choices => list(e, Tag::Choice, |_, choice| item("-", &plain(choice.raw().unwrap_or_default().trim()))),
        Tag::Table => e.table().map(table).unwrap_or_default(),
        Tag::Chart => {
            let unit = said(e, "unit").map(|unit| format!(" ({})", plain(unit))).unwrap_or_default();
            under(said(e, "title").map(|title| format!("{}{unit}", bold(title))), e.table().map(table).unwrap_or_default())
        }
        Tag::Callout => {
            let kind = match e.text("tone") {
                Some("success") => "TIP",
                Some("warning") => "WARNING",
                Some("danger") => "CAUTION",
                _ => "NOTE",
            };
            format!("> [!{kind}]\n{}", quoted(&titled(flow(e.children()))))
        }
        Tag::Stat => {
            let hint = said(e, "hint").map(|hint| format!(" ({})", plain(hint))).unwrap_or_default();
            let value = plain(said(e, "value").unwrap_or_default());
            match said(e, "label") {
                Some(label) => format!("{}: {value}{hint}", bold(label)),
                None => format!("{value}{hint}"),
            }
        }
        Tag::Badge => Some(raw().trim()).filter(|label| !label.is_empty()).map(code).unwrap_or_default(),
        Tag::Open => {
            let Some(file) = said(e, "file") else { return plain(raw().trim()) };
            let place = match e.number("line") {
                Some(line) => code(&format!("{file}:{line}")),
                None => code(file),
            };
            match Some(raw().trim()).filter(|words| !words.is_empty() && *words != file) {
                Some(words) => format!("{} ({place})", plain(words)),
                None => place,
            }
        }
        // A picture in the card's work has no address GitHub can load.
        Tag::Image => match (said(e, "src"), said(e, "alt")) {
            (Some(src), alt) if src.starts_with("https://") && !src.contains([' ', ')', '(']) => format!("![{}]({src})", plain(alt.unwrap_or_default())),
            (src, alt) => alt.or(src).map(|name| format!("_{}_", plain(name))).unwrap_or_default(),
        },
        // Controls do nothing on a page that cannot run them.
        Tag::State | Tag::Slider | Tag::Toggle | Tag::Select => String::new(),
        // These are written by the container they belong in.
        Tag::Step | Tag::Key | Tag::Event | Tag::Choice => flow(e.children()),
    }
}

/// A container's items, one list item each, and anything else in it after them.
fn list(e: &Element, of: Tag, write: impl Fn(usize, &Element) -> String) -> String {
    let items: Vec<String> = e.items(of).enumerate().map(|(i, item)| write(i + 1, item)).collect();
    let strays: Vec<Node> = e.children().iter().filter(|n| !matches!(n, Node::Element(item) if item.tag == of)).cloned().collect();
    under(Some(items.join("\n")).filter(|l| !l.is_empty()), flow(&strays))
}

fn html(text: &str) -> String {
    text.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

fn table(table: &Table) -> String {
    if table.is_empty() {
        return String::new();
    }
    let row = |cells: &[String]| format!("| {} |", cells.iter().map(|c| c.replace('\n', " ").replace('|', "\\|")).collect::<Vec<_>>().join(" | "));
    let rule: Vec<String> = (0..table.headers.len())
        .map(|i| match table.align.get(i) {
            Some(Align::Center) => ":---:",
            Some(Align::End) => "---:",
            _ => "---",
        })
        .map(str::to_owned)
        .collect();
    let mut lines = vec![row(&table.headers), row(&rule)];
    lines.extend(table.rows.iter().map(|cells| row(cells)));
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn view(src: &str) -> String {
        as_markdown(&format!("Before.\n\n```view\n{src}\n```\n\nAfter."))
    }

    #[test]
    fn a_view_with_state_is_written_as_it_starts() {
        let src = "<State cold={false} runs={10} />\n<Toggle bind=\"cold\" />\n<Stat label=\"Seconds\" value={cold ? runs * 48 : runs * 6} />\n<Show when={cold}>Pulls the image.</Show>\n<Show when={!cold}>Image is warm.</Show>";
        assert_eq!(view(src), "Before.\n\n**Seconds**: 60\n\nImage is warm.\n\nAfter.");
    }

    #[test]
    fn a_view_cannot_take_in_what_follows_it() {
        let after = |src: &str| as_markdown(&format!("Lead\n````view\n{src}\n````\n## Testing\n"));
        assert_eq!(after("<Card title=\"T\">\n```ts\nconst a = 1;\n</Card>"), "Lead\n\n**T**\n\n```ts\nconst a = 1;\n</Card>\n```\n\n## Testing\n");
        assert!(after("<Card>\nwords <!-- hidden\n</Card>").contains("&lt;!-- hidden\n\n## Testing"));
        assert!(after("<Table>\n| a | b |\n|---|---|\n| x \\| y | `p | q` |\n</Table>").contains("| x \\| y | `p \\| q` |\n\n## Testing"));
    }

    #[test]
    fn a_view_never_closed_or_set_in_a_list_stays_a_code_block() {
        let open = "Goal.\n\n```view\n<Table>\n| a |\n|---|\n| 1 |\n\n## The plan\n";
        assert_eq!(as_markdown(open), open);
        let listed = "- one\n  ```view\n  <Card>Body</Card>\n  ```\n- two\n";
        assert_eq!(as_markdown(listed), listed);
    }

    #[test]
    fn a_part_missing_what_names_it_leaves_no_empty_marks() {
        assert_eq!(view("<Stat value=\"4\" />"), "Before.\n\n4\n\nAfter.");
        assert_eq!(view("<Keys><Key>v</Key></Keys>"), "Before.\n\n- v\n\nAfter.");
    }

    #[test]
    fn text_around_a_view_is_kept_and_text_without_one_is_untouched() {
        assert_eq!(view("<Card title=\"One\">Body</Card>"), "Before.\n\n**One**\n\nBody\n\nAfter.");
        let plain = "No view here.\n\n```ts\nconst view = 1;\n```\n";
        assert_eq!(as_markdown(plain), plain);
    }

    #[test]
    fn each_part_is_written_as_what_github_shows() {
        let written = view(
            r#"<Callout tone="warning" title="Careful">It restarts.</Callout>
<Diagram>
graph TD; A-->B
</Diagram>
<Code file="src/a.ts" lines="3-4">
const a = "```";
</Code>
<Steps>
<Step title="First">Do this.

Then that.</Step>
<Step title="Second">Done.</Step>
</Steps>
<Table>
| Name | Runs |
|---|---:|
| a | 3 |
</Table>
<Details summary="More <b>">Hidden.</Details>
<Stat label="Cost" value="$4" hint="this week" />
<Open file="src/a.ts" line={3}>The rules</Open>
<Choices><Choice>Yes</Choice><Choice>No</Choice></Choices>
<Slider bind="n" />"#,
        );
        for part in [
            "> [!WARNING]\n> **Careful**\n>\n> It restarts.",
            "```mermaid\ngraph TD; A-->B\n```",
            "`src/a.ts:3-4`\n\n````ts\nconst a = \"```\";\n````",
            "1. **First**\n\n   Do this.\n\n   Then that.\n2. **Second**\n\n   Done.",
            "| Name | Runs |\n| --- | ---: |\n| a | 3 |",
            "<details>\n<summary>More &lt;b&gt;</summary>\n\nHidden.\n\n</details>",
            "**Cost**: $4 (this week)",
            "The rules (`src/a.ts:3`)",
            "- Yes\n- No",
        ] {
            assert!(written.contains(part), "{part}\n---\n{written}");
        }
        assert!(!written.contains("Slider") && !written.contains("```view"));
    }

    #[test]
    fn a_view_that_cannot_be_written_stays_a_code_block() {
        let quoted = "> ```view\n> <Card>x</Card>\n> ```\n";
        assert_eq!(as_markdown(quoted), quoted);
        let deep = format!("```view\n{}\n```\n", "<Card>".repeat(crate::MAX_DEPTH + 2));
        assert_eq!(as_markdown(&deep), deep);
    }

    #[test]
    fn an_attribute_is_words_and_never_markdown() {
        let written = view(r#"<Card title="[x](http://a.test) <img>">Body</Card>"#);
        assert!(written.contains(r"**\[x\](http://a.test) \<img\>**"), "{written}");
        let picture = view(r#"<Image src="artifacts/a.png" alt="The page" />"#);
        assert!(picture.contains("_The page_") && !picture.contains("]("), "{picture}");
    }
    #[test]
    fn what_cannot_be_worked_out_is_written_as_it_was() {
        let out = as_markdown("```view\n<Stat label=\"A\" value={missing * 2} />\n```");
        assert!(out.contains("{missing \\* 2}"), "{out}");
    }

    #[test]
    fn joined_words_cannot_grow_a_view_past_what_was_written() {
        let long = "x".repeat(1000);
        let sum = vec!["a"; 400].join("+");
        let stats = format!("<Stat label=\"a\" value={{{sum}}} />\n").repeat(200);
        let out = as_markdown(&format!("```view\n<State a=\"{long}\" />\n{stats}```"));
        assert!(out.len() < 400_000, "{}", out.len());
    }

}
