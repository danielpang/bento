//! What a view's writer is told about it before it is sent.

use crate::{Node, parse};

/// The block's own text, when it was handed over inside its fence.
fn unfenced(src: &str) -> &str {
    let trimmed = src.trim();
    let Some(fence) = ["```", "~~~"].into_iter().find(|f| trimmed.starts_with(f)) else {
        return src;
    };
    let body = trimmed.split_once('\n').map_or("", |(_, body)| body);
    body.trim_end().strip_suffix(fence).unwrap_or(body)
}

fn line_of(src: &str, at: usize) -> usize {
    src.as_bytes()[..at.min(src.len())]
        .iter()
        .filter(|b| **b == b'\n')
        .count()
        + 1
}

/// What will happen to `src` when it is drawn, in words its writer can act on.
pub fn report(src: &str) -> String {
    let src = unfenced(src);
    let view = match parse(src) {
        Ok(view) => view,
        Err(refusal) => {
            return format!("This view will not draw. It is shown as a code block: {refusal}");
        }
    };
    if !view.nodes.iter().any(|n| matches!(n, Node::Element(_))) && view.notes.is_empty() {
        return "This is only text. A view needs at least one tag.".to_owned();
    }
    if view.notes.is_empty() {
        return "This view draws as written.".to_owned();
    }
    let mut out = String::from("This view draws, but not as written:\n");
    for note in &view.notes {
        out.push_str(&format!(
            "- Line {}: {}\n",
            line_of(src, note.at),
            note.problem
        ));
    }
    out.push_str("Fix these and check it again.");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clean_view_draws_as_written() {
        let view = "<Card title=\"One\">\nWords.\n</Card>";
        assert_eq!(report(view), "This view draws as written.");
        assert_eq!(
            report(&format!("```view\n{view}\n```\n")),
            "This view draws as written."
        );
    }

    #[test]
    fn each_problem_names_its_line() {
        let said = report("<Card>\nWords.\n<Sparkle>hi</Sparkle>\n</Card>\n<Tabs>");
        assert!(
            said.starts_with("This view draws, but not as written:"),
            "{said}"
        );
        assert!(said.contains("- Line 3: <Sparkle> is not a tag."), "{said}");
        assert!(said.contains("- Line 5: <Tabs> has no </Tabs>."), "{said}");
    }

    #[test]
    fn text_alone_and_a_block_too_long_are_said_plainly() {
        assert_eq!(
            report("Just words."),
            "This is only text. A view needs at least one tag."
        );
        let long = "x".repeat(crate::MAX_BYTES + 1);
        assert!(report(&long).starts_with("This view will not draw."));
    }
}
