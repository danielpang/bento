//! The tree a view is read into.

use std::fmt;

use crate::catalog::Tag;
use crate::table::Table;

/// A view, read.
#[derive(Clone, Debug, PartialEq)]
pub struct View {
    pub nodes: Vec<Node>,
    /// What was put right or left out while reading. A view with notes still draws.
    pub notes: Vec<Note>,
    /// The text ended inside a tag, or with tags still open: more may be coming.
    pub open: bool,
    /// Where the text ended inside a tag. What follows is in no node: text still arriving
    /// will finish the tag, and text that is whole was never one.
    pub cut_at: Option<usize>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Node {
    /// Markdown, with the indentation of its place in the view taken off.
    Text(String),
    Element(Element),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Element {
    pub tag: Tag,
    /// Checked against the catalog: only attributes the tag takes, each of its kind.
    pub attrs: Vec<(String, Value)>,
    pub body: Body,
    /// The text ended before this tag's closing tag.
    pub open: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Body {
    Flow(Vec<Node>),
    Raw(String),
    Table(Table),
    Empty,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Value {
    Text(String),
    Number(f64),
    Flag(bool),
    /// An expression in braces, kept as written until the view is drawn.
    Expr(String),
}

impl Element {
    pub fn value(&self, name: &str) -> Option<&Value> {
        self.attrs.iter().find(|(n, _)| n == name).map(|(_, v)| v)
    }

    pub fn text(&self, name: &str) -> Option<&str> {
        match self.value(name)? {
            Value::Text(s) => Some(s),
            _ => None,
        }
    }

    pub fn number(&self, name: &str) -> Option<f64> {
        match self.value(name)? {
            Value::Number(n) => Some(*n),
            _ => None,
        }
    }

    pub fn flag(&self, name: &str) -> bool {
        matches!(self.value(name), Some(Value::Flag(true)))
    }

    pub fn children(&self) -> &[Node] {
        match &self.body {
            Body::Flow(nodes) => nodes,
            _ => &[],
        }
    }

    /// The children that are this tag: a `Tabs`'s `Tab`s.
    pub fn items(&self, tag: Tag) -> impl Iterator<Item = &Element> {
        self.children().iter().filter_map(move |n| match n {
            Node::Element(e) if e.tag == tag => Some(e),
            _ => None,
        })
    }

    pub fn raw(&self) -> Option<&str> {
        match &self.body {
            Body::Raw(s) => Some(s),
            _ => None,
        }
    }

    pub fn table(&self) -> Option<&Table> {
        match &self.body {
            Body::Table(t) => Some(t),
            _ => None,
        }
    }
}

/// Something in the text that was put right or left out.
#[derive(Clone, Debug, PartialEq)]
pub struct Note {
    /// Where in the text, in bytes.
    pub at: usize,
    pub problem: Problem,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Problem {
    UnknownTag(String),
    UnknownAttribute {
        tag: Tag,
        name: String,
    },
    WrongValue {
        tag: Tag,
        name: String,
        wants: &'static str,
    },
    Missing {
        tag: Tag,
        name: &'static str,
    },
    Misplaced {
        tag: Tag,
        belongs_in: Tag,
    },
    NothingToClose(Tag),
    NeverClosed(Tag),
    /// A label held more than one short line of visible text.
    LabelCleaned(Tag),
    NotAName(String),
    /// The text ended in the middle of a tag.
    CutOff,
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Problem::UnknownTag(name) => write!(
                f,
                "<{name}> is not a tag. Its contents are shown without it."
            ),
            Problem::UnknownAttribute { tag, name } => {
                write!(
                    f,
                    "<{}> has no attribute \"{name}\". It was left out.",
                    tag.name()
                )
            }
            Problem::WrongValue { tag, name, wants } => {
                write!(
                    f,
                    "\"{name}\" on <{}> has to be {wants}. It was left out.",
                    tag.name()
                )
            }
            Problem::Missing { tag, name } => write!(f, "<{}> needs \"{name}\".", tag.name()),
            Problem::Misplaced { tag, belongs_in } => {
                write!(
                    f,
                    "<{}> belongs directly inside <{}>.",
                    tag.name(),
                    belongs_in.name()
                )
            }
            Problem::NothingToClose(tag) => write!(f, "</{0}> closes no open <{0}>.", tag.name()),
            Problem::NeverClosed(tag) => write!(f, "<{0}> has no </{0}>.", tag.name()),
            Problem::LabelCleaned(tag) => {
                write!(
                    f,
                    "The label of <{}> was cut to one short line of visible text.",
                    tag.name()
                )
            }
            Problem::NotAName(name) => {
                write!(f, "\"{name}\" cannot name a state value. It was left out.")
            }
            Problem::CutOff => write!(f, "The text ends in the middle of a tag."),
        }
    }
}

/// Why a block is not read as a view at all, and is shown as written instead.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    TooLong,
    TooManyParts,
    TooDeep,
    TooManyRows,
}

impl fmt::Display for Refusal {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Refusal::TooLong => {
                write!(f, "The view is longer than {} KB.", crate::MAX_BYTES / 1024)
            }
            Refusal::TooManyParts => {
                write!(f, "The view has more than {} parts.", crate::MAX_NODES)
            }
            Refusal::TooDeep => write!(
                f,
                "The view nests tags more than {} deep.",
                crate::MAX_DEPTH
            ),
            Refusal::TooManyRows => write!(
                f,
                "A table in the view has more than {} rows.",
                crate::MAX_ROWS
            ),
        }
    }
}

impl std::error::Error for Refusal {}
