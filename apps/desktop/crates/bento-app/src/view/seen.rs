//! Counts how a finished view turned out: whether what an agent wrote drew as written. Only the
//! outcome and the tag names leave the machine, never the view's text.

use std::cell::RefCell;
use std::collections::{BTreeSet, HashSet};

use bento_view::{Node, Refusal, View};
use serde_json::{Value, json};

fn tags(nodes: &[Node], seen: &mut BTreeSet<&'static str>) {
    for node in nodes {
        if let Node::Element(e) = node {
            seen.insert(e.tag.name());
            tags(e.children(), seen);
        }
    }
}

fn outcome(read: &Result<View, Refusal>) -> Value {
    match read {
        Err(refusal) => json!({ "outcome": "refused", "reason": format!("{refusal:?}") }),
        Ok(view) => {
            let mut names = BTreeSet::new();
            tags(&view.nodes, &mut names);
            // As `bento_view::outcome` counts, so the app and the eval agree on one view.
            let problems = view.notes.len() + bento_view::shortfalls(view).len();
            json!({ "outcome": if problems == 0 { "as_written" } else { "put_right" }, "problems": problems, "tags": names })
        }
    }
}

/// Counts the block at `at` once for as long as the app runs. One opened again after a restart
/// is counted again.
pub fn count(at: u64, read: &Result<View, Refusal>) {
    const KEPT: usize = 4096;
    thread_local! {
        static COUNTED: RefCell<HashSet<u64>> = RefCell::new(HashSet::new());
    }
    // One seen while analytics is off stays uncounted, in case it is turned on.
    if !crate::telemetry::enabled() {
        return;
    }
    let new = COUNTED.with_borrow_mut(|counted| {
        if counted.len() >= KEPT {
            counted.clear();
        }
        counted.insert(at)
    });
    if new {
        crate::telemetry::capture("view_shown", outcome(read));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_outcome_names_tags_and_never_text() {
        let clean = outcome(&bento_view::parse("<Card title=\"Secret\">\nwords\n<Badge>x</Badge>\n</Card>"));
        assert_eq!(clean, json!({ "outcome": "as_written", "problems": 0, "tags": ["Badge", "Card"] }));
        let fixed = outcome(&bento_view::parse("<Sparkle>hi</Sparkle><Tabs>"));
        assert_eq!(fixed["outcome"], "put_right");
        assert_eq!(fixed["problems"], 3);
        assert_eq!(outcome(&Err(Refusal::TooLong)), json!({ "outcome": "refused", "reason": "TooLong" }));
    }
}
