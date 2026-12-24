//! The parts that show code: a file's lines, a change, a folder, and steps through them.

use rune::{El, col, el, row};
use rune_kit::Kit;

use super::parts::{self, GAP, RADIUS, heading};
use crate::icons;
use crate::theme::{self, Tokens, label, mono};

/// A caption over a part: what file, or what the agent called it.
fn caption(glyph: &'static rune::Icon, words: &str, aside: Option<El>, t: &Tokens) -> El {
    let line = row().w_full().gap(6.0).items_start().child(el().pt(1.5).child(rune::icon(glyph, 12.0).color(t.faint))).child(mono(words, 11.5, t.dim).wrap_anywhere().selectable(true).grow(1.0).shrink());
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

/// A change's lines. A file header is one only before the first hunk: after it, a line that
/// starts `---` is a removed line that began with two dashes.
fn changes(text: &str) -> Vec<(Change, &str)> {
    const HEADERS: [&str; 9] = ["--- ", "+++ ", "diff ", "index ", "new file mode", "deleted file mode", "rename ", "similarity ", "old mode"];
    let mut in_hunk = false;
    text.lines()
        .map(|line| {
            if line.starts_with("@@") {
                in_hunk = true;
                return (Change::Where, line);
            }
            if line.starts_with("\\ ") || (!in_hunk && HEADERS.iter().any(|h| line.starts_with(h))) {
                return (Change::Where, line);
            }
            match line.as_bytes().first() {
                Some(b'+') => (Change::Added, &line[1..]),
                Some(b'-') => (Change::Removed, &line[1..]),
                Some(b' ') => (Change::Same, &line[1..]),
                _ => (Change::Same, line),
            }
        })
        .collect()
}

/// Lines a long block shows until someone asks for the rest.
const FOLDED: usize = 200;

pub fn diff(file: Option<&str>, text: &str, all: bool, at: u64, t: &Tokens) -> El {
    let lines = changes(text);
    let count = |what: Change| lines.iter().filter(|(c, _)| *c == what).count();
    let (added, removed) = (count(Change::Added), count(Change::Removed));
    let mut counts = row().gap(8.0);
    if added > 0 {
        counts = counts.child(mono(format!("+{added}"), 11.5, t.succeeded));
    }
    if removed > 0 {
        counts = counts.child(mono(format!("-{removed}"), 11.5, t.failed));
    }
    let total = lines.len();
    let shown = if all { total } else { total.min(FOLDED) };
    let mut body = col().grow(1.0).py(6.0);
    for (i, (change, words)) in lines.into_iter().take(shown).enumerate() {
        let (sign, ink, fill) = match change {
            Change::Added => ("+", t.succeeded, Some(t.succeeded.alpha(0.12))),
            Change::Removed => ("-", t.failed, Some(t.failed.alpha(0.12))),
            Change::Same => (" ", t.faint, None),
            Change::Where => ("", t.faint, None),
        };
        let words = mono(words, 12.0, if change == Change::Where { t.faint } else { t.text }).selectable(true).copy_prefix(sign);
        let line = row().key(format!("line-{i}")).w_full().px(12.0).py(1.5).gap(10.0).child(mono(if sign.is_empty() { " " } else { sign }, 12.0, ink).a11y_hidden()).child(words);
        body = body.child(match fill {
            Some(fill) => line.fill(fill).label(if change == Change::Added { "Added" } else { "Removed" }),
            None => line,
        });
    }
    let mut block = col().w_full().radius(RADIUS).fill(t.panel).border(1.0, t.line).child(row().w_full().scroll_x().child(body));
    if shown < total {
        block = block.child(parts::show_all(total, "lines", at, t));
    }
    let name = file.unwrap_or("Changes");
    col().w_full().gap(6.0).child(caption(&icons::ARTIFACTS, name, Some(counts), t)).child(block)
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
    const RAILS: [char; 6] = ['│', '├', '└', '─', '|', '`'];
    let mut out: Vec<Entry> = Vec::new();
    // The indent of each folder still open, so any step in is one level, however wide.
    let mut open: Vec<usize> = Vec::new();
    for line in text.lines().filter(|l| !l.trim().is_empty()) {
        let mut rest = line.trim_start_matches(|c: char| c.is_whitespace() || RAILS.contains(&c));
        // `tree --charset ascii` draws a branch as `+--` or `|--`; a name may itself start `+` or `-`.
        for branch in ["+-- ", "-- ", "+--- ", "--- "] {
            if let Some(name) = rest.strip_prefix(branch) {
                rest = name;
                break;
            }
        }
        let lead = &line[..line.len() - rest.len()];
        let indent: usize = lead.chars().map(|c| if c == '\t' { 4 } else { 1 }).sum();
        while open.last().is_some_and(|&o| o >= indent) {
            open.pop();
        }
        let depth = open.len();
        open.push(indent);
        let (name, note) = split_note(rest.trim_end());
        out.push(Entry { depth, name, note, folder: name.ends_with('/') });
    }
    for i in 0..out.len() {
        out[i].folder |= out.get(i + 1).is_some_and(|next| next.depth > out[i].depth);
    }
    out
}

/// A name and what is said about it: after two spaces, or after a `#` that stands alone.
fn split_note(rest: &str) -> (&str, &str) {
    if let Some(note) = rest.strip_prefix("# ") {
        return ("", note.trim());
    }
    let at = [rest.find("  "), rest.find(" # ")].into_iter().flatten().min();
    match at {
        Some(at) => (&rest[..at], rest[at..].trim_start().trim_start_matches('#').trim()),
        None => (rest, ""),
    }
}

pub fn tree(title: Option<&str>, text: &str, all: bool, at: u64, t: &Tokens) -> El {
    const STEP: f32 = 16.0;
    const DEEPEST: usize = 12;
    let mut list = col().w_full().padding(10.0).gap(1.0).radius(RADIUS).fill(t.panel).border(1.0, t.line).role("list");
    if let Some(title) = title {
        list = list.child(el().pb(6.0).child(heading(title, t)));
    }
    let entries = entries(text);
    let total = entries.len();
    let shown = if all { total } else { total.min(FOLDED) };
    for (i, e) in entries.into_iter().take(shown).enumerate() {
        let line = row().key(format!("entry-{i}")).w_full().gaps(0.0, 7.0).py(2.5).pl(e.depth.min(DEEPEST) as f32 * STEP).flex_wrap().items_start().role("listitem");
        let note = (!e.note.is_empty()).then(|| label(e.note, 11.5, 450.0, t.faint).wrap_anywhere().selectable(true).shrink());
        list = list.child(if e.name.is_empty() {
            note.into_iter().fold(line, El::child)
        } else {
            let (glyph, ink, kind) = if e.folder { (&icons::FOLDER, t.dim, "folder") } else { (&icons::ARTIFACTS, t.faint, "file") };
            let name = match e.name.trim_end_matches('/') {
                "" => e.name,
                name => name,
            };
            let named = row()
                .gap(7.0)
                .shrink()
                .items_start()
                .child(el().pt(1.5).child(rune::icon(glyph, 13.0).color(ink)))
                .child(mono(name, 12.0, if e.folder { t.text } else { t.dim }).wrap_anywhere().selectable(true).shrink());
            note.into_iter().fold(line.label(format!("{name}, {kind}, level {}", e.depth + 1)).child(named), El::child)
        });
    }
    if shown < total {
        list = list.child(parts::show_all(total, "entries", at, t));
    }
    list
}

/// Steps in order, each numbered on a rail that runs down to the next.
pub fn steps(steps: Vec<(String, El)>, t: &Tokens) -> El {
    const DOT: f32 = 22.0;
    let last = steps.len().saturating_sub(1);
    steps.into_iter().enumerate().fold(col().w_full().role("list"), |list, (i, (title, body))| {
        let dot = row().size(DOT, DOT).radius(DOT / 2.0).fill(t.raised).border(1.0, t.line).center().child(label((i + 1).to_string(), 11.0, 600.0, t.dim));
        let mut rail = col().w(DOT).self_stretch().items_center().child(dot);
        if i != last {
            rail = rail.child(el().w(1.0).grow(1.0).fill(t.line));
        }
        let words = col().grow(1.0).shrink().gap(8.0).pt(2.0).pb(if i == last { 0.0 } else { GAP + 6.0 }).child(heading(&title, t)).child(body);
        list.child(row().key(format!("step-{i}")).w_full().gap(12.0).items_start().role("listitem").child(rail).child(words))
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
        let read = changes("--- a/x\n+++ b/x\n@@ -1,2 +1,2 @@\n-old\n+new\n same\nbare\n--- a comment gone\n+++counter;\n\\ No newline at end of file");
        let want = [
            (Change::Where, "--- a/x"),
            (Change::Where, "+++ b/x"),
            (Change::Where, "@@ -1,2 +1,2 @@"),
            (Change::Removed, "old"),
            (Change::Added, "new"),
            (Change::Same, "same"),
            (Change::Same, "bare"),
            (Change::Removed, "-- a comment gone"),
            (Change::Added, "++counter;"),
            (Change::Where, "\\ No newline at end of file"),
        ];
        assert_eq!(read, want);
    }

    fn e<'a>(depth: usize, name: &'a str, note: &'a str, folder: bool) -> Entry<'a> {
        Entry { depth, name, note, folder }
    }

    #[test]
    fn a_folder_is_read_indented_or_drawn() {
        assert_eq!(entries("src/\n  access.ts  # the helpers\n  routes/\n    runs.ts\nREADME.md"), [e(0, "src/", "", true), e(1, "access.ts", "the helpers", false), e(1, "routes/", "", true), e(2, "runs.ts", "", false), e(0, "README.md", "", false)]);
        // As `tree` prints it, with its no-break spaces after a rail.
        let drawn = "src\n├── routes\n│\u{a0}\u{a0} ├── runs.ts\n│\u{a0}\u{a0} └── cards.ts\n└── access.ts";
        assert_eq!(entries(drawn), [e(0, "src", "", true), e(1, "routes", "", true), e(2, "runs.ts", "", false), e(2, "cards.ts", "", false), e(1, "access.ts", "", false)]);
        assert_eq!(entries("src\n|-- a.ts\n`-- lib\n    `-- b.ts"), [e(0, "src", "", true), e(1, "a.ts", "", false), e(1, "lib", "", true), e(2, "b.ts", "", false)]);
    }

    #[test]
    fn any_indent_is_one_level_a_step() {
        for step in [" ", "   ", "    ", "\t"] {
            let text = format!("a\n{step}b\n{step}{step}c\n{step}d");
            assert_eq!(entries(&text).iter().map(|e| e.depth).collect::<Vec<_>>(), [0, 1, 2, 1], "{step:?}");
        }
    }

    #[test]
    fn a_name_keeps_its_own_signs_and_hashes() {
        assert_eq!(entries("routes/\n  +page.svelte\n  -rc.ts"), [e(0, "routes/", "", true), e(1, "+page.svelte", "", false), e(1, "-rc.ts", "", false)]);
        assert_eq!(entries("a.ts  see issue #4"), [e(0, "a.ts", "see issue #4", false)]);
        assert_eq!(entries("C #1.md"), [e(0, "C #1.md", "", false)]);
        assert_eq!(entries("a.ts # why"), [e(0, "a.ts", "why", false)]);
        assert_eq!(entries("# tests below"), [e(0, "", "tests below", false)]);
    }
}
