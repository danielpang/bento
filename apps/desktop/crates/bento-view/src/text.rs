//! Text between tags. An agent indents what it nests, and Markdown reads four spaces of
//! indentation as code, so the indentation of a text's place in the view is taken off.

/// Markdown between tags. `starts_line` says the text begins at the start of a line.
pub(crate) fn tidy(raw: &str, starts_line: bool) -> String {
    let lead = raw.len() - raw.trim_start().len();
    let (body, starts_line) = match raw[..lead].rfind('\n') {
        Some(nl) => (&raw[nl + 1..], true),
        None => (raw, starts_line),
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
    dedent(body, starts_line)
}

/// Raw text of a tag such as `Code`: its lines as written, less the shared indentation.
pub(crate) fn raw(body: &str) -> String {
    let first_line_end = body.find('\n').unwrap_or(body.len());
    if !body[..first_line_end].trim().is_empty() {
        // Text on the opening tag's line: a short label, not a block.
        return dedent(body.trim(), false);
    }
    let body = body.get(first_line_end + 1..).unwrap_or("");
    dedent(body.trim_end(), true)
}

fn dedent(body: &str, first_line_counts: bool) -> String {
    let skip = usize::from(!first_line_counts);
    let indent = body
        .split('\n')
        .skip(skip)
        .filter(|l| !l.trim().is_empty())
        .map(|l| l.len() - l.trim_start_matches([' ', '\t']).len())
        .min()
        .unwrap_or(0);
    let mut out = String::with_capacity(body.len());
    for (i, line) in body.split('\n').enumerate() {
        if i > 0 {
            out.push('\n');
        }
        let has = line.len() - line.trim_start_matches([' ', '\t']).len();
        let cut = if i < skip { 0 } else { indent.min(has) };
        out.push_str(&line[cut..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_markdown_loses_the_indentation_of_its_place() {
        let got = tidy(
            "\n      Every clone URL is asked first.\n\n      - one\n        - two\n    ",
            false,
        );
        assert_eq!(got, "Every clone URL is asked first.\n\n- one\n  - two");
    }

    #[test]
    fn text_beside_a_tag_keeps_the_space_between_them() {
        assert_eq!(tidy("Status: ", true), "Status: ");
        assert_eq!(tidy(" and then\n  more\n", false), " and then\nmore");
    }

    #[test]
    fn space_alone_is_no_text() {
        assert_eq!(tidy("\n   \n  ", false), "");
        assert_eq!(tidy("  ", true), "");
    }

    #[test]
    fn code_keeps_its_own_indentation() {
        assert_eq!(
            raw("\n    fn a() {\n        b();\n    }\n  "),
            "fn a() {\n    b();\n}"
        );
        assert_eq!(raw(" ok "), "ok");
        assert_eq!(raw(""), "");
        assert_eq!(raw("\n"), "");
    }
}
