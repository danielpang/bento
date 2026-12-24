//! A view: the tags an agent writes in a `view` block, read into a checked tree.
//!
//! Nothing in a view is code. A tag is a name from a closed catalog, and whatever is not one is
//! Markdown. The text is untrusted and often arrives a piece at a time, so the reader never
//! panics, works within fixed limits, and treats the end of the text as closing every open tag.

#![forbid(unsafe_code)]

mod catalog;
mod parse;
mod scan;
mod table;
mod text;
mod tree;

pub use catalog::{Attr, Content, Kind, Spec, Tag};
pub use parse::parse;
pub use table::{Align, Table};
pub use tree::{Body, Element, Node, Note, Problem, Refusal, Value, View};

/// The most text one block may hold, in bytes.
pub const MAX_BYTES: usize = 256 * 1024;
/// The most elements and runs of text one view may hold.
pub const MAX_NODES: usize = 2_000;
/// How deep tags may nest.
pub const MAX_DEPTH: usize = 24;
/// The most rows one table may hold.
pub const MAX_ROWS: usize = 500;
