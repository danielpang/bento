//! The parts that show code: a file's lines, a change, a folder, and steps through them.

use rune::{El, col, el, row};
use rune_kit::Kit;

use super::parts::{GAP, RADIUS, heading};
use crate::icons;
use crate::theme::{self, Tokens, label, mono};

/// A caption over a part: what file, or what the agent called it.
fn caption(glyph: &'static rune::Icon, words: &str, aside: Option<El>, t: &Tokens) -> El {
    let line = row().w_full().gap(6.0).center_y().child(rune::icon(glyph, 12.0).color(t.faint)).child(mono(words, 11.5, t.dim).wrap_anywhere().selectable(true).grow(1.0).shrink());
    match aside {
        Some(aside) => line.child(aside),
        None => line,
    }
}

/// Code as the kit draws a code block, so it is highlighted and copied like any other.
pub fn code(name: Option<&str>, lang: &str, text: &str, t: &Tokens, k: &Kit) -> El {
    let block = theme::markdown(theme::fenced(lang, text)).build(k).selection_group(false).w_full();
    match name {
        Some(name) => col().w_full().gap(6.0).child(caption(&icons::ARTIFACTS, name, None, t)).child(block),
        None => block,
    }
}

/// The language a file's name says it is in, as a code fence names it.
pub fn lang_of(file: &str) -> &str {
    let name = file.rsplit(['/', '\\']).next().unwrap_or(file);
    match name.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && ext.len() <= 8 && ext.chars().all(|c| c.is_ascii_alphanumeric()) => ext,
        _ => "",
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Change {
    Added,
    Removed,
    Same,
    /// A hunk header or a file header: where the lines are, not what they say.
    Where,
}

fn change_of(line: &str) -> (Change, &str) {
    if line.starts_with("@@") || line.starts_with("+++") || line.starts_with("---") || line.starts_with("diff ") || line.starts_with("index ") {
        return (Change::Where, line);
    }
    match line.as_bytes().first() {
        Some(b'+') => (Change::Added, &line[1..]),
        Some(b'-') => (Change::Removed, &line[1..]),
        Some(b' ') => (Change::Same, &line[1..]),
        _ => (Change::Same, line),
    }
}

pub fn diff(file: Option<&str>, text: &str, t: &Tokens) -> El {
    let lines: Vec<(Change, &str)> = text.lines().map(change_of).collect();
    let count = |what: Change| lines.iter().filter(|(c, _)| *c == what).count();
    let (added, removed) = (count(Change::Added), count(Change::Removed));
    let mut counts = row().gap(8.0);
    if added > 0 {
        counts = counts.child(mono(format!("+{added}"), 11.5, t.succeeded));
    }
    if removed > 0 {
        counts = counts.child(mono(format!("-{removed}"), 11.5, t.failed));
    }
    let mut body = col().grow(1.0).py(6.0);
    for (i, (change, words)) in lines.into_iter().enumerate() {
        let (sign, ink, fill) = match change {
            Change::Added => ("+", t.succeeded, Some(t.succeeded.alpha(0.12))),
            Change::Removed => ("-", t.failed, Some(t.failed.alpha(0.12))),
            Change::Same => (" ", t.faint, None),
            Change::Where => (" ", t.faint, None),
        };
        let words = mono(words, 12.0, if change == Change::Where { t.faint } else { t.text }).selectable(true);
        let line = row().key(format!("line-{i}")).w_full().px(12.0).py(1.5).gap(10.0).child(mono(sign, 12.0, ink).a11y_hidden()).child(words);
        body = body.child(match fill {
            Some(fill) => line.fill(fill).label(if change == Change::Added { "Added" } else { "Removed" }),
            None => line,
        });
    }
    let block = col().w_full().radius(RADIUS).fill(t.panel).border(1.0, t.line);
    let block = match file {
        Some(file) => block.child(el().w_full().px(12.0).py(7.0).border_sides([0.0, 0.0, 1.0, 0.0], t.line).child(caption(&icons::GIT, file, Some(counts), t))),
        None => block,
    };
    block.child(row().w_full().scroll_x().child(body))
}

#[derive(Debug, PartialEq)]
struct Entry<'a> {
    depth: usize,
    name: &'a str,
    note: &'a str,
    folder: bool,
}

/// A folder as an agent writes one: indented names, or the lines `tree` prints.
fn entries(text: &str) -> Vec<Entry<'_>> {
    let mut out: Vec<Entry> = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let rest = line.trim_start_matches([' ', '\t', '│', '├', '└', '─', '|', '`', '-', '+']);
        let lead = &line[..line.len() - rest.len()];
        let drawn = lead.contains(['│', '├', '└', '|', '`']);
        let width: usize = lead.chars().map(|c| if c == '\t' { 4 } else { 1 }).sum();
        let (name, note) = match rest.split_once(" #").or_else(|| rest.split_once("  ")) {
            Some((name, note)) => (name.trim_end(), note.trim()),
            None => (rest.trim_end(), ""),
        };
        out.push(Entry { depth: width / if drawn { 4 } else { 2 }, name, note, folder: name.ends_with('/') });
    }
    let shallowest = out.iter().map(|e| e.depth).min().unwrap_or(0);
    for i in 0..out.len() {
        out[i].depth -= shallowest;
        let holds_more = out.get(i + 1).is_some_and(|next| next.depth > out[i].depth);
        out[i].folder |= holds_more;
    }
    out
}

pub fn tree(title: Option<&str>, text: &str, t: &Tokens) -> El {
    const STEP: f32 = 16.0;
    let mut list = col().w_full().padding(10.0).gap(1.0).radius(RADIUS).fill(t.panel).border(1.0, t.line);
    if let Some(title) = title {
        list = list.child(el().pb(6.0).child(heading(title, t)));
    }
    for (i, e) in entries(text).into_iter().enumerate() {
        let (glyph, ink) = if e.folder { (&icons::FOLDER, t.dim) } else { (&icons::ARTIFACTS, t.faint) };
        let mut line = row()
            .key(format!("entry-{i}"))
            .w_full()
            .gap(7.0)
            .py(2.5)
            .pl(e.depth.min(12) as f32 * STEP)
            .center_y()
            .child(rune::icon(glyph, 13.0).color(ink))
            .child(mono(e.name.trim_end_matches('/'), 12.0, if e.folder { t.text } else { t.dim }).selectable(true));
        if !e.note.is_empty() {
            line = line.child(label(e.note, 11.5, 450.0, t.faint).wrap_anywhere().selectable(true).grow(1.0).shrink());
        }
        list = list.child(line);
    }
    list
}

/// Steps in order, each numbered on a rail that runs down to the next.
pub fn steps(steps: Vec<(String, El)>, t: &Tokens) -> El {
    const DOT: f32 = 22.0;
    let last = steps.len().saturating_sub(1);
    steps.into_iter().enumerate().fold(col().w_full(), |list, (i, (title, body))| {
        let dot = row().size(DOT, DOT).radius(DOT / 2.0).fill(t.raised).border(1.0, t.line).center().child(label((i + 1).to_string(), 11.0, 600.0, t.dim));
        let mut rail = col().w(DOT).self_stretch().items_center().child(dot);
        if i != last {
            rail = rail.child(el().w(1.0).grow(1.0).fill(t.line));
        }
        let words = col().grow(1.0).shrink().gap(8.0).pt(2.0).pb(if i == last { 0.0 } else { GAP + 6.0 }).child(heading(&title, t)).child(body);
        list.child(row().key(format!("step-{i}")).w_full().gap(12.0).items_start().child(rail).child(words))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_file_says_its_language() {
        assert_eq!(lang_of("apps/server/src/access.ts"), "ts");
        assert_eq!(lang_of("model.rs"), "rs");
        assert_eq!(lang_of("Dockerfile"), "");
        assert_eq!(lang_of(".env"), "");
        assert_eq!(lang_of("a/b.c/readme"), "");
    }

    #[test]
    fn a_change_is_read_line_by_line() {
        let read: Vec<_> = "@@ -1,2 +1,2 @@\n-old\n+new\n same\nbare\n--- a/x\n+++ b/x".lines().map(change_of).collect();
        assert_eq!(read, [(Change::Where, "@@ -1,2 +1,2 @@"), (Change::Removed, "old"), (Change::Added, "new"), (Change::Same, "same"), (Change::Same, "bare"), (Change::Where, "--- a/x"), (Change::Where, "+++ b/x")]);
    }

    #[test]
    fn a_folder_is_read_indented_or_drawn() {
        let e = |depth, name, note, folder| Entry { depth, name, note, folder };
        assert_eq!(entries("src/\n  access.ts  # the helpers\n  routes/\n    runs.ts\nREADME.md"), [e(0, "src/", "", true), e(1, "access.ts", "the helpers", false), e(1, "routes/", "", true), e(2, "runs.ts", "", false), e(0, "README.md", "", false)]);
        assert_eq!(entries("src\n├── access.ts\n└── routes\n    └── runs.ts"), [e(0, "src", "", true), e(1, "access.ts", "", false), e(1, "routes", "", true), e(2, "runs.ts", "", false)]);
    }
}
