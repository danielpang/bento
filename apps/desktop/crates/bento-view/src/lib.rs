//! A view: the tags an agent writes in a `view` block, read into a checked tree.
//!
//! Nothing in a view is code. A tag is a name from a closed catalog, and whatever is not one is
//! Markdown. The text is untrusted and often arrives a piece at a time, so the reader never
//! panics, works within fixed limits, and treats the end of the text as closing every open tag.

#![forbid(unsafe_code)]

pub mod amount;
mod catalog;
pub mod chart;
mod check;
pub mod expr;
mod markdown;
mod parse;
mod scan;
pub mod state;
mod table;
mod text;
mod tree;

pub use catalog::{Attr, Content, Kind, Spec, Tag};
pub use check::{Outcome, blocks, outcome, report, shortfalls};
pub use markdown::as_markdown;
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
/// The most columns a table keeps. The rest of a wider one is left out.
pub const MAX_COLUMNS: usize = 32;
/// The most attributes one tag may carry, and the longest value of one, in bytes. Text past
/// either is not a tag.
pub const MAX_ATTRS: usize = 32;
pub const MAX_VALUE_BYTES: usize = 1024;
/// The longest label a `Choice`, `Badge` or `Open` shows, in characters.
pub const MAX_LABEL_CHARS: usize = 200;
