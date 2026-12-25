//! Text between tags. An agent indents what it nests, and Markdown reads four spaces of
//! indentation as code, so the indentation of a text's place in the view is taken off.

use crate::MAX_LABEL_CHARS;

/// Where a text begins on its line.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Start {
    /// At the start of it, after nothing but space.
    Line,
    /// After something else, on a line indented this far.
    Mid { indent: usize },
}

/// Markdown between tags.
pub(crate) fn tidy(raw: &str, start: Start) -> String {
    let lead = raw.len() - raw.trim_start().len();
    let (body, start) = match raw[..lead].rfind('\n') {
        Some(nl) => (&raw[nl + 1..], Start::Line),
        None => (raw, start),
    };
    let kept = body.trim_end();
    // Trailing space on the last line stands before a tag on that line.
    let body = if body[kept.len()..].contains('\n') {
        kept
    } else {
        body
    };
    if body.trim().is_empty() {
        return String::new();
    }
    dedent(body, start)
}

/// Raw text of a tag such as `Code`: its lines as written, less the indentation of its place.
pub(crate) fn raw(body: &str, start: Start) -> String {
    let first_line_end = body.find('\n').unwrap_or(body.len());
    if body[..first_line_end].trim().is_empty() {
        let body = body.get(first_line_end + 1..).unwrap_or("");
        return dedent(body.trim_end(), Start::Line);
    }
    dedent(body.trim_end().trim_start_matches([' ', '\t']), start)
}

/// A text that starts its line loses the indentation its lines share. One that starts after a
/// tag loses only its line's own, since its first line says nothing of the others.
fn dedent(body: &str, start: Start) -> String {
    let (skip, indent) = match start {
        Start::Mid { indent } => (1, indent),
        Start::Line => {
            let shared = body
                .split('\n')
                .filter(|l| !l.trim().is_empty())
                .map(indent_of)
                .min();
            (0, shared.unwrap_or(0))
        }
    };
    let mut out = String::with_capacity(body.len());
    for (i, line) in body.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let cut = if i < skip {
            0
        } else {
            indent.min(indent_of(line))
        };
        out.push_str(&line[cut..]);
    }
    out
}

pub(crate) fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

/// A label as a person will read it: one line, no character that draws as nothing or turns
/// the text around, and no longer than a control shows. Says whether anything was taken out.
pub(crate) fn label(body: &str) -> (String, bool) {
    let mut out = String::new();
    let mut cleaned = false;
    let mut chars = 0;
    for word in body.split_whitespace() {
        let seen: String = word.chars().filter(|c| !hidden(*c)).collect();
        cleaned |= seen.len() != word.len();
        if seen.is_empty() {
            continue;
        }
        let space = usize::from(!out.is_empty());
        let fits = MAX_LABEL_CHARS.saturating_sub(chars + space);
        if fits == 0 {
            return (out, true);
        }
        if space == 1 {
            out.push(' ');
        }
        let taken = seen.chars().count().min(fits);
        out.extend(seen.chars().take(taken));
        chars += space + taken;
        if taken < seen.chars().count() {
            return (out, true);
        }
    }
    (out, cleaned)
}

/// Control characters, and the format characters that hide or reorder what is written.
fn hidden(ch: char) -> bool {
    ch.is_control()
        || matches!(ch,
            '\u{00AD}' | '\u{034F}' | '\u{061C}' | '\u{115F}' | '\u{1160}' | '\u{17B4}' | '\u{17B5}'
            | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}'
            | '\u{2060}'..='\u{206F}' | '\u{3164}' | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}' | '\u{FFA0}'
            | '\u{FFF9}'..='\u{FFFB}' | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}'
            | '\u{E0000}'..='\u{E0FFF}')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_markdown_loses_the_indentation_of_its_place() {
        let got = tidy(
            "\n      Every clone URL is asked first.\n\n      - one\n        - two\n    ",
            Start::Mid { indent: 4 },
        );
        assert_eq!(got, "Every clone URL is asked first.\n\n- one\n  - two");
    }

    #[test]
    fn text_beside_a_tag_keeps_the_space_between_them() {
        assert_eq!(tidy("Status: ", Start::Line), "Status: ");
        assert_eq!(
            tidy(" and then\n  more\n", Start::Mid { indent: 2 }),
            " and then\nmore"
        );
    }

    #[test]
    fn text_that_starts_after_a_tag_keeps_the_shape_of_its_later_lines() {
        assert_eq!(tidy("- a\n  - b", Start::Mid { indent: 0 }), "- a\n  - b");
        assert_eq!(tidy("- a\n    - b", Start::Mid { indent: 2 }), "- a\n  - b");
    }

    #[test]
    fn space_alone_is_no_text() {
        assert_eq!(tidy("\n   \n  ", Start::Mid { indent: 0 }), "");
        assert_eq!(tidy("  ", Start::Line), "");
    }

    #[test]
    fn code_keeps_its_own_indentation() {
        let mid = Start::Mid { indent: 0 };
        assert_eq!(
            raw("\n    fn a() {\n        b();\n    }\n  ", mid),
            "fn a() {\n    b();\n}"
        );
        assert_eq!(raw(" ok ", mid), "ok");
        assert_eq!(raw("", mid), "");
        assert_eq!(raw("\n", mid), "");
        assert_eq!(raw("def f():\n    return 1", mid), "def f():\n    return 1");
        assert_eq!(
            raw(
                "src\n    a.rs\n    lib\n      b.rs",
                Start::Mid { indent: 2 }
            ),
            "src\n  a.rs\n  lib\n    b.rs"
        );
    }

    #[test]
    fn a_label_is_one_line_of_what_can_be_seen() {
        assert_eq!(
            label("  Show the\n   failure paths  "),
            ("Show the failure paths".to_string(), false)
        );
        assert_eq!(
            label("Yes\u{E0072}\u{E006D}\u{200B}\u{202E}"),
            ("Yes".to_string(), true)
        );
        assert_eq!(label("a\u{0007}b"), ("ab".to_string(), true));
        assert_eq!(label("日本語 ok"), ("日本語 ok".to_string(), false));
    }

    #[test]
    fn a_label_past_the_limit_is_cut_to_it() {
        let (cut, cleaned) = label(&"word ".repeat(100));
        assert!(cleaned);
        assert!(cut.chars().count() <= MAX_LABEL_CHARS);
        assert!(cut.starts_with("word word"));
    }
}
