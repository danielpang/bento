#![allow(dead_code)]

use bento_view::{Element, Node, Tag, View};

pub const FIXTURES: [(&str, &str); 4] = [
    (
        "provisioning",
        include_str!("../fixtures/provisioning.view"),
    ),
    ("comparison", include_str!("../fixtures/comparison.view")),
    ("change", include_str!("../fixtures/change.view")),
    ("scaler", include_str!("../fixtures/scaler.view")),
];

/// Every element of a view with the path to it: its place among its parent's nodes, from the
/// top. A renderer keys what it draws by this.
pub fn shape(view: &View) -> Vec<(Vec<usize>, Tag)> {
    fn walk(nodes: &[Node], path: &mut Vec<usize>, out: &mut Vec<(Vec<usize>, Tag)>) {
        for (i, node) in nodes.iter().enumerate() {
            if let Node::Element(e) = node {
                path.push(i);
                out.push((path.clone(), e.tag));
                walk(e.children(), path, out);
                path.pop();
            }
        }
    }
    let mut out = Vec::new();
    walk(&view.nodes, &mut Vec::new(), &mut out);
    out
}

pub fn elements(view: &View) -> Vec<&Element> {
    fn walk<'a>(nodes: &'a [Node], out: &mut Vec<&'a Element>) {
        for node in nodes {
            if let Node::Element(e) = node {
                out.push(e);
                walk(e.children(), out);
            }
        }
    }
    let mut out = Vec::new();
    walk(&view.nodes, &mut out);
    out
}

pub fn depth(view: &View) -> usize {
    shape(view)
        .iter()
        .map(|(path, _)| path.len())
        .max()
        .unwrap_or(0)
}
