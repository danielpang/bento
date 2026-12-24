//! Builds the tree: one pass, left to right, so text that has only grown reads to a tree that
//! has only grown.

use crate::catalog::{Content, Kind, Spec, Tag};
use crate::scan::{self, OpenTag, Scan, Written};
use crate::tree::{Body, Element, Node, Note, Problem, Refusal, Value, View};
use crate::{MAX_BYTES, MAX_DEPTH, MAX_NODES, table, text};

/// Reads a view. Mistakes are put right and noted. Only a block past a limit is refused.
pub fn parse(src: &str) -> Result<View, Refusal> {
    if src.len() > MAX_BYTES {
        return Err(Refusal::TooLong);
    }
    let mut reader = Reader {
        src,
        at: 0,
        frames: vec![Frame::root()],
        notes: Vec::new(),
        nodes: 0,
        cut: false,
    };
    reader.run()?;
    reader.finish()
}

/// A tag whose closing tag has not been met, and what it holds so far.
struct Frame {
    tag: Option<Tag>,
    attrs: Vec<(String, Value)>,
    at: usize,
    nodes: Vec<Node>,
    text: String,
    text_from: usize,
}

impl Frame {
    fn root() -> Self {
        Frame {
            tag: None,
            attrs: Vec::new(),
            at: 0,
            nodes: Vec::new(),
            text: String::new(),
            text_from: 0,
        }
    }
}

struct Reader<'a> {
    src: &'a str,
    at: usize,
    frames: Vec<Frame>,
    notes: Vec<Note>,
    nodes: usize,
    cut: bool,
}

impl<'a> Reader<'a> {
    fn run(&mut self) -> Result<(), Refusal> {
        let bytes = self.src.as_bytes();
        while self.at < bytes.len() {
            match bytes[self.at] {
                b'`' => self.code(),
                b'<' if !self.after_a_word() => match scan::tag(self.src, self.at) {
                    Scan::Text => self.keep(self.at + 1),
                    Scan::Cut => {
                        self.cut = true;
                        self.note(self.at, Problem::CutOff);
                        break;
                    }
                    Scan::Close { name, end } => self.close(name, end)?,
                    Scan::Open(open) => self.open(open)?,
                },
                _ => {
                    let rest = &bytes[self.at + 1..];
                    let next = rest
                        .iter()
                        .position(|b| matches!(b, b'<' | b'`'))
                        .unwrap_or(rest.len());
                    self.keep(self.at + 1 + next);
                }
            }
        }
        Ok(())
    }

    /// `Vec<String>` is a type somebody wrote, not a tag. A closing tag often follows a word.
    fn after_a_word(&self) -> bool {
        self.src.as_bytes().get(self.at + 1) != Some(&b'/')
            && self.src[..self.at]
                .chars()
                .next_back()
                .is_some_and(|c| c.is_alphanumeric() || c == '_')
    }

    fn top(&mut self) -> &mut Frame {
        self.frames
            .last_mut()
            .expect("the root frame is never popped")
    }

    /// Takes the text up to `end` as Markdown of the open tag.
    fn keep(&mut self, end: usize) {
        let (from, src) = (self.at, self.src);
        let top = self.top();
        if top.text.is_empty() {
            top.text_from = from;
        }
        top.text.push_str(&src[from..end]);
        self.at = end;
    }

    /// A code span or fence is text, tags and all. One nobody closed ends with its line (a
    /// span) or with the text (a fence), whatever arrives later.
    fn code(&mut self) {
        let rest = &self.src[self.at..];
        let run = rest.len() - rest.trim_start_matches('`').len();
        let line_start = self.src[..self.at].rfind('\n').map_or(0, |nl| nl + 1);
        let fence = run >= 3 && self.src[line_start..self.at].trim().is_empty();
        let after = &rest[run..];
        let end = if fence {
            closing_fence(after, run).map_or(self.src.len(), |n| self.at + run + n)
        } else {
            let line = &after[..after.find('\n').unwrap_or(after.len())];
            self.at + run + closing_run(line, run).unwrap_or(line.len())
        };
        self.keep(end);
    }

    fn note(&mut self, at: usize, problem: Problem) {
        // A view of nothing but mistakes must not grow a list without end.
        if self.notes.len() < MAX_NODES {
            self.notes.push(Note { at, problem });
        }
    }

    fn count(&mut self) -> Result<(), Refusal> {
        self.nodes += 1;
        if self.nodes > MAX_NODES {
            Err(Refusal::TooManyParts)
        } else {
            Ok(())
        }
    }

    fn flush_text(&mut self) -> Result<(), Refusal> {
        let src = self.src;
        let top = self.top();
        if top.text.is_empty() {
            return Ok(());
        }
        let line_start = src[..top.text_from].rfind('\n').map_or(0, |nl| nl + 1);
        let starts_line = src[line_start..top.text_from].trim().is_empty();
        let tidy = text::tidy(&top.text, starts_line);
        top.text.clear();
        if tidy.is_empty() {
            return Ok(());
        }
        top.nodes.push(Node::Text(tidy));
        self.count()
    }

    fn open(&mut self, open: OpenTag<'a>) -> Result<(), Refusal> {
        let at = self.at;
        let Some(tag) = Tag::named(open.name) else {
            self.note(at, Problem::UnknownTag(open.name.to_string()));
            self.at = open.end;
            return Ok(());
        };
        self.flush_text()?;
        self.count()?;
        let spec = tag.spec();
        if let Some(parent) = spec.parent
            && self.top().tag != Some(parent)
        {
            self.note(
                at,
                Problem::Misplaced {
                    tag,
                    belongs_in: parent,
                },
            );
        }
        let attrs = self.attrs(tag, &spec, open.attrs, at);
        self.at = open.end;
        let body = match spec.content {
            Content::Empty => Some((Body::Empty, false)),
            Content::Flow if open.self_closing => Some((Body::Flow(Vec::new()), false)),
            Content::Flow => None,
            Content::Raw | Content::Table => {
                let (raw, still_open) = if open.self_closing {
                    ("", false)
                } else {
                    self.raw_body(tag)
                };
                let body = match spec.content {
                    Content::Table => Body::Table(table::parse(raw)?),
                    _ => Body::Raw(text::raw(raw)),
                };
                Some((body, still_open))
            }
        };
        match body {
            Some((body, still_open)) => {
                if still_open {
                    self.note(at, Problem::NeverClosed(tag));
                }
                self.top().nodes.push(Node::Element(Element {
                    tag,
                    attrs,
                    body,
                    open: still_open,
                }));
            }
            None => {
                if self.frames.len() > MAX_DEPTH {
                    return Err(Refusal::TooDeep);
                }
                self.frames.push(Frame {
                    tag: Some(tag),
                    attrs,
                    at,
                    nodes: Vec::new(),
                    text: String::new(),
                    text_from: 0,
                });
            }
        }
        Ok(())
    }

    /// The text up to the tag's own closing tag, and whether that tag is still to come.
    fn raw_body(&mut self, tag: Tag) -> (&'a str, bool) {
        let closer = format!("</{}>", tag.name());
        let rest = &self.src[self.at..];
        match rest.find(&closer) {
            Some(n) => {
                self.at += n + closer.len();
                (&rest[..n], false)
            }
            None => {
                self.at = self.src.len();
                // A closing tag that is still arriving is not part of the text.
                let arriving = (1..closer.len())
                    .rev()
                    .find(|&n| rest.ends_with(&closer[..n]))
                    .unwrap_or(0);
                (&rest[..rest.len() - arriving], true)
            }
        }
    }

    fn close(&mut self, name: &str, end: usize) -> Result<(), Refusal> {
        let at = self.at;
        self.at = end;
        let Some(tag) = Tag::named(name) else {
            return Ok(());
        };
        let Some(depth) = self.frames.iter().rposition(|f| f.tag == Some(tag)) else {
            self.note(at, Problem::NothingToClose(tag));
            return Ok(());
        };
        while self.frames.len() > depth {
            if self.frames.len() - 1 > depth {
                let top = self.top();
                let (inner, opened) = (top.tag.expect("above the root"), top.at);
                self.note(opened, Problem::NeverClosed(inner));
            }
            self.pop(false)?;
        }
        Ok(())
    }

    /// Ends the open tag and hands it to its parent.
    fn pop(&mut self, still_open: bool) -> Result<(), Refusal> {
        self.flush_text()?;
        let frame = self.frames.pop().expect("only called with a tag open");
        let tag = frame.tag.expect("the root frame is never popped");
        let element = Element {
            tag,
            attrs: frame.attrs,
            body: Body::Flow(frame.nodes),
            open: still_open,
        };
        self.top().nodes.push(Node::Element(element));
        Ok(())
    }

    fn finish(mut self) -> Result<View, Refusal> {
        let open = self.cut || self.frames.len() > 1;
        while self.frames.len() > 1 {
            let (tag, at) = {
                let top = self.top();
                (top.tag.expect("not the root"), top.at)
            };
            self.note(at, Problem::NeverClosed(tag));
            self.pop(true)?;
        }
        self.flush_text()?;
        let root = self.frames.pop().expect("the root frame");
        let open = open
            || root
                .nodes
                .iter()
                .any(|n| matches!(n, Node::Element(e) if e.open));
        let cut_at = self.cut.then_some(self.at);
        Ok(View {
            nodes: root.nodes,
            notes: self.notes,
            open,
            cut_at,
        })
    }

    fn attrs(
        &mut self,
        tag: Tag,
        spec: &Spec,
        written: Vec<(&str, Written)>,
        at: usize,
    ) -> Vec<(String, Value)> {
        let mut out: Vec<(String, Value)> = Vec::new();
        for (name, value) in written {
            let kind = match spec.attrs.iter().find(|a| a.name == name) {
                Some(attr) => attr.kind,
                None if spec.open_attrs => Kind::Text,
                None => {
                    self.note(
                        at,
                        Problem::UnknownAttribute {
                            tag,
                            name: name.to_string(),
                        },
                    );
                    continue;
                }
            };
            let checked = if spec.open_attrs {
                declared(value)
            } else {
                check(kind, value)
            };
            match checked {
                Some(value) => {
                    out.retain(|(n, _)| n != name);
                    out.push((name.to_string(), value));
                }
                None => self.note(
                    at,
                    Problem::WrongValue {
                        tag,
                        name: name.to_string(),
                        wants: wants(kind, spec),
                    },
                ),
            }
        }
        for attr in spec.attrs.iter().filter(|a| a.required) {
            if !out.iter().any(|(n, _)| n == attr.name) {
                self.note(
                    at,
                    Problem::Missing {
                        tag,
                        name: attr.name,
                    },
                );
            }
        }
        out
    }
}

fn wants(kind: Kind, spec: &Spec) -> &'static str {
    if spec.open_attrs {
        return "text, a number, or true or false";
    }
    match kind {
        Kind::Text => "text",
        Kind::Number | Kind::Whole(..) => "a number",
        Kind::Flag => "true or false",
        Kind::OneOf(_) => "one of the words the tag takes",
        Kind::Name => "the name of a state value",
        Kind::Condition => "a condition in braces",
    }
}

/// The closing run of a code span: the next run of exactly `run` backticks on the line.
fn closing_run(line: &str, run: usize) -> Option<usize> {
    let bytes = line.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'`' {
            i += 1;
            continue;
        }
        let from = i;
        while i < bytes.len() && bytes[i] == b'`' {
            i += 1;
        }
        if i - from == run {
            return Some(i);
        }
    }
    None
}

/// The end of a code fence's closing line: a line that starts with at least `run` backticks.
fn closing_fence(after: &str, run: usize) -> Option<usize> {
    let mut at = after.find('\n')? + 1;
    loop {
        let line = &after[at..];
        let end = line.find('\n').map_or(line.len(), |n| n + 1);
        let marks = line.trim_start_matches([' ', '\t']);
        if marks.len() - marks.trim_start_matches('`').len() >= run {
            return Some(at + end);
        }
        if at + end >= after.len() {
            return None;
        }
        at += end;
    }
}

/// A braced value that is plainly a number, a flag or a quoted text is that; the rest is an
/// expression.
fn braced(inner: String) -> Value {
    if let Ok(n) = inner.parse::<f64>()
        && n.is_finite()
    {
        return Value::Number(n);
    }
    match inner.as_str() {
        "true" => return Value::Flag(true),
        "false" => return Value::Flag(false),
        _ => {}
    }
    for quote in ['"', '\''] {
        if inner.len() >= 2
            && inner.starts_with(quote)
            && inner.ends_with(quote)
            && !inner[1..inner.len() - 1].contains(quote)
        {
            return Value::Text(inner[1..inner.len() - 1].to_string());
        }
    }
    Value::Expr(inner)
}

fn literal(written: Written) -> Option<Value> {
    Some(match written {
        Written::Alone => Value::Flag(true),
        Written::Quoted(s) | Written::Bare(s) => Value::Text(s),
        Written::Braced(inner) => braced(inner),
    })
}

/// A value `State` declares: one that is known now.
fn declared(written: Written) -> Option<Value> {
    let was_bare = matches!(written, Written::Bare(_));
    match literal(written)? {
        Value::Expr(_) => None,
        Value::Text(s) if was_bare => Some(braced(s)).filter(|v| !matches!(v, Value::Expr(_))),
        value => Some(value),
    }
}

/// Fits a written value to the kind its attribute takes, as an agent plausibly meant it:
/// `columns="3"` is the number, `open="true"` the flag.
fn check(kind: Kind, written: Written) -> Option<Value> {
    let value = literal(written)?;
    match (kind, value) {
        (Kind::Condition, Value::Text(s)) => Some(Value::Expr(s)),
        (Kind::Condition, v @ (Value::Expr(_) | Value::Flag(_))) => Some(v),
        (Kind::Condition, Value::Number(_)) => None,
        (Kind::Name, Value::Text(s)) => is_name(&s).then_some(Value::Text(s)),
        (Kind::Name, _) => None,
        (Kind::OneOf(words), Value::Text(s)) => {
            let word = s.trim().to_ascii_lowercase();
            words.contains(&word.as_str()).then_some(Value::Text(word))
        }
        (Kind::OneOf(_), _) => None,
        (_, v @ Value::Expr(_)) => Some(v),
        (Kind::Text, v @ Value::Text(_)) => Some(v),
        (Kind::Text, Value::Number(n)) => Some(Value::Text(format_number(n))),
        (Kind::Text, Value::Flag(_)) => None,
        (Kind::Number, Value::Number(n)) => Some(Value::Number(n)),
        (Kind::Number, Value::Text(s)) => finite(&s).map(Value::Number),
        (Kind::Whole(min, max), Value::Number(n)) => Some(Value::Number(n.round().clamp(min, max))),
        (Kind::Whole(min, max), Value::Text(s)) => {
            finite(&s).map(|n| Value::Number(n.round().clamp(min, max)))
        }
        (Kind::Number | Kind::Whole(..), Value::Flag(_)) => None,
        (Kind::Flag, v @ Value::Flag(_)) => Some(v),
        (Kind::Flag, Value::Text(s)) => match s.trim() {
            "true" => Some(Value::Flag(true)),
            "false" => Some(Value::Flag(false)),
            _ => None,
        },
        (Kind::Flag, Value::Number(_)) => None,
    }
}

fn finite(s: &str) -> Option<f64> {
    s.trim().parse::<f64>().ok().filter(|n| n.is_finite())
}

fn is_name(s: &str) -> bool {
    let mut chars = s.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

fn format_number(n: f64) -> String {
    if n.fract() == 0.0 && n.abs() < 1e15 {
        format!("{n:.0}")
    } else {
        n.to_string()
    }
}
