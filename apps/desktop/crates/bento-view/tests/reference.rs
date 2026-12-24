//! The reference agents are handed has to be true of the reader.

use bento_view::{Node, Tag, parse};

const REFERENCE: &str = include_str!("../../../../../docs/views.md");

/// Tags the app does not draw as parts of their own yet, so the reference leaves them out.
const NOT_YET: [Tag; 10] = [
    Tag::Image,
    Tag::State,
    Tag::Slider,
    Tag::Toggle,
    Tag::Select,
    Tag::Show,
    Tag::Choices,
    Tag::Choice,
    Tag::Open,
    Tag::Copy,
];

fn examples() -> Vec<&'static str> {
    REFERENCE
        .split("```view\n")
        .skip(1)
        .map(|rest| rest.split("\n```").next().unwrap())
        .collect()
}

fn tags(nodes: &[Node], seen: &mut Vec<Tag>) {
    for node in nodes {
        if let Node::Element(e) = node {
            seen.push(e.tag);
            tags(e.children(), seen);
        }
    }
}

#[test]
fn every_example_reads_with_nothing_put_right() {
    let examples = examples();
    assert!(examples.len() >= 5);
    for example in examples {
        let view = parse(example).unwrap();
        assert!(view.notes.is_empty(), "{:?}\n{example}", view.notes);
        assert!(!view.open, "{example}");
    }
}

#[test]
fn every_tag_that_draws_has_an_example() {
    let mut seen = Vec::new();
    for example in examples() {
        tags(&parse(example).unwrap().nodes, &mut seen);
    }
    for tag in Tag::ALL {
        let shown = seen.contains(&tag) || REFERENCE.contains(&format!("`<{}", tag.name()));
        assert_eq!(shown, !NOT_YET.contains(&tag), "{}", tag.name());
    }
}
