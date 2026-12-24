//! Builds the tree: one pass, left to right, so text that has only grown reads to a tree that
//! has only grown.

use crate::catalog::{Content, Kind, Spec, Tag};
use crate::scan::{self, OpenTag, Scan, Written};
use crate::text::{self, Start};
use crate::tree::{Body, Element, Node, Note, Problem, Refusal, Value, View};
use crate::{MAX_BYTES, MAX_DEPTH, MAX_NODES, table};

/// How far a code span is looked for its end. A longer one is not a span.
const MAX_SPAN_BYTES: usize = 4096;

/// Reads a view. Mistakes are put right and noted. Only a block past a limit is refused.
pub fn parse(src: &str) -> Result<View, Refusal> {
    if src.len() > MAX_BYTES {
        return Err(Refusal::TooLong);
    }
    let mut reader = Reader {
        src,
        at: 0,
        frames: vec![Frame::new(None, Vec::new(), 0)],
        notes: Vec::new(),
        nodes: 0,
        cut: false,
        line: 0,
        line_seen: 0,
        line_blank: true,
    };
    reader.run()?;
    reader.finish()
}

/// A tag whose closing tag has not been met, and what it holds so far. The first is the view
/// itself and has no tag.
struct Frame {
    tag: Option<Tag>,
    attrs: Vec<(String, Value)>,
    at: usize,
    nodes: Vec<Node>,
    text: String,
    text_start: Start,
}

impl Frame {
    fn new(tag: Option<Tag>, attrs: Vec<(String, Value)>, at: usize) -> Self {
        Frame {
            tag,
            attrs,
            at,
            nodes: Vec::new(),
            text: String::new(),
            text_start: Start::Line,
        }
    }
}

/// How a label's text ended.
#[derive(PartialEq)]
enum Ending {
    Closed,
    /// At another tag or a blank line, with its own closing tag forgotten.
    Stopped,
    StillArriving,
}

struct Reader<'a> {
    src: &'a str,
    at: usize,
    frames: Vec<Frame>,
    notes: Vec<Note>,
    nodes: usize,
    cut: bool,
    /// The start of the line `line_seen` is on, and whether that line is blank up to there.
    line: usize,
    line_seen: usize,
    line_blank: bool,
}

impl<'a> Reader<'a> {
    fn run(&mut self) -> Result<(), Refusal> {
        let bytes = self.src.as_bytes();
        while self.at < bytes.len() {
            match bytes[self.at] {
                b'`' => self.code(),
                b'<' => match scan::tag(self.src, self.at) {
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

    fn top(&mut self) -> &mut Frame {
        self.frames
            .last_mut()
            .expect("the view's own frame is never popped")
    }

    /// The start of the line the reader is on, and whether the line is blank up to the reader.
    /// The reader only moves forward, so this costs one pass over the text in all.
    fn line(&mut self) -> (usize, bool) {
        let seen = &self.src.as_bytes()[self.line_seen..self.at];
        let fresh = match seen.iter().rposition(|b| *b == b'\n') {
            Some(nl) => {
                self.line = self.line_seen + nl + 1;
                self.line_blank = true;
                &seen[nl + 1..]
            }
            None => seen,
        };
        self.line_blank &= fresh.iter().all(|b| matches!(b, b' ' | b'\t' | b'\r'));
        self.line_seen = self.at;
        (self.line, self.line_blank)
    }

    fn start_here(&mut self) -> Start {
        let (line, blank) = self.line();
        if blank {
            Start::Line
        } else {
            Start::Mid {
                indent: text::indent_of(&self.src[line..]),
            }
        }
    }

    /// Takes the text up to `end` as Markdown of the open tag.
    fn keep(&mut self, end: usize) {
        if self.top().text.is_empty() {
            let start = self.start_here();
            self.top().text_start = start;
        }
        let (from, src) = (self.at, self.src);
        self.top().text.push_str(&src[from..end]);
        self.at = end;
    }

    /// A code span or fence is text, tags and all. A fence nobody closed runs to the end of the
    /// text, as in Markdown. A span nobody closed is plain backticks once its line has ended;
    /// until then the rest of the line waits, so a closing backtick still to come cannot turn
    /// tags already read back into text.
    fn code(&mut self) {
        let rest = &self.src[self.at..];
        let run = rest.len() - rest.trim_start_matches('`').len();
        let (_, blank) = self.line();
        let fence = run >= 3 && (blank || self.top().text.is_empty());
        let after = &rest[run..];
        let taken = if fence {
            closing_fence(after, run).unwrap_or(after.len())
        } else {
            match closing_run(after, run) {
                Span::Closed(n) | Span::Waiting(n) => n,
                Span::None => 0,
            }
        };
        self.keep(self.at + run + taken);
    }

    fn note(&mut self, at: usize, problem: Problem) {
        // A view of nothing but mistakes must not grow a list without end.
        if self.notes.len() < MAX_NODES {
            self.notes.push(Note { at, problem });
        }
    }

    /// Counts one more part, at the depth of the open tags.
    fn count(&mut self) -> Result<(), Refusal> {
        self.nodes += 1;
        if self.nodes > MAX_NODES {
            Err(Refusal::TooManyParts)
        } else {
            Ok(())
        }
    }

    fn flush_text(&mut self) -> Result<(), Refusal> {
        let top = self.top();
        if top.text.is_empty() {
            return Ok(());
        }
        let tidy = text::tidy(&top.text, top.text_start);
        top.text.clear();
        if tidy.is_empty() {
            return Ok(());
        }
        top.nodes.push(Node::Text(tidy));
        self.count()
    }

    /// `Vec<String>` is a type somebody wrote, not a tag.
    fn after_a_word(&self) -> bool {
        self.src[..self.at]
            .bytes()
            .next_back()
            .is_some_and(|b| b.is_ascii_alphanumeric() || b == b'_')
    }

    fn open(&mut self, open: OpenTag<'a>) -> Result<(), Refusal> {
        let at = self.at;
        // A type has no attribute with a value, so a tag that has one is a tag wherever it stands.
        if self.after_a_word()
            && open
                .attrs
                .iter()
                .all(|(_, written)| *written == Written::Alone)
        {
            self.keep(at + 1);
            return Ok(());
        }
        let Some(tag) = Tag::named(open.name) else {
            return self.unknown(open.name, open.end);
        };
        let spec = tag.spec();
        self.close_sibling(tag, &spec)?;
        self.flush_text()?;
        if self.frames.len() > MAX_DEPTH {
            return Err(Refusal::TooDeep);
        }
        self.count()?;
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
        let line = self.line().0;
        let start = Start::Mid {
            indent: text::indent_of(&self.src[line..]),
        };
        self.at = open.end;
        let (body, still_open) = match spec.content {
            Content::Empty => (Body::Empty, false),
            Content::Flow if open.self_closing => (Body::Flow(Vec::new()), false),
            Content::Flow => {
                self.frames.push(Frame::new(Some(tag), attrs, at));
                return Ok(());
            }
            Content::Label if open.self_closing => (Body::Raw(String::new()), false),
            Content::Label => {
                let (raw, ending) = self.label_body(tag);
                let (label, cleaned) = text::label(raw);
                if cleaned {
                    self.note(at, Problem::LabelCleaned(tag));
                }
                if ending == Ending::Stopped {
                    self.note(at, Problem::NeverClosed(tag));
                }
                (Body::Raw(label), ending == Ending::StillArriving)
            }
            Content::Raw | Content::Table => {
                let (raw, still_open) = if open.self_closing {
                    ("", false)
                } else {
                    self.raw_body(tag)
                };
                let body = match spec.content {
                    Content::Table => Body::Table(table::parse(raw)?),
                    _ => Body::Raw(text::raw(raw, start)),
                };
                (body, still_open)
            }
        };
        if still_open {
            self.note(at, Problem::NeverClosed(tag));
        }
        self.top().nodes.push(Node::Element(Element {
            tag,
            attrs,
            body,
            open: still_open,
        }));
        Ok(())
    }

    /// A tag that is not in the catalog is left out and what it holds stays. A name that does
    /// not look like a tag's (`<T>`, `<TOKEN>`) is something a person meant to write.
    fn unknown(&mut self, name: &str, end: usize) -> Result<(), Refusal> {
        let at = self.at;
        if name.len() < 3 || !name.bytes().any(|b| b.is_ascii_lowercase()) {
            self.keep(at + 1);
            return Ok(());
        }
        if !self.src[at..].starts_with("</") {
            self.note(at, Problem::UnknownTag(name.to_string()));
        }
        // On a line of its own it stood around a block: what it held is tidied by itself.
        if self.line().1 {
            self.flush_text()?;
        }
        self.at = end;
        Ok(())
    }

    /// `<Step>` after a `<Step>` nobody closed is the next step, not a step inside it.
    fn close_sibling(&mut self, tag: Tag, spec: &Spec) -> Result<(), Refusal> {
        if spec.parent.is_none() {
            return Ok(());
        }
        let Some(same) = self.frames.iter().rposition(|f| f.tag == Some(tag)) else {
            return Ok(());
        };
        if self.frames[same + 1..].iter().any(|f| f.tag == spec.parent) {
            return Ok(());
        }
        self.close_down_to(same, true)
    }

    /// The text up to the tag's own closing tag, and whether that tag is still to come.
    fn raw_body(&mut self, tag: Tag) -> (&'a str, bool) {
        let rest = &self.src[self.at..];
        match find_closer(rest, tag.name()) {
            Some((start, end)) => {
                self.at += end;
                (&rest[..start], false)
            }
            None => {
                self.at = self.src.len();
                // A closing tag that is still arriving is not part of the text.
                let kept = rest
                    .rfind('<')
                    .filter(|&lt| arriving_closer(&rest[lt..], tag.name()))
                    .unwrap_or(rest.len());
                (&rest[..kept], true)
            }
        }
    }

    /// A label's text: up to its closing tag, or to the next tag or blank line when that was
    /// forgotten, so one missing `</Choice>` does not put the rest of the view on a button.
    fn label_body(&mut self, tag: Tag) -> (&'a str, Ending) {
        let rest = &self.src[self.at..];
        let bytes = rest.as_bytes();
        for (i, byte) in bytes.iter().enumerate() {
            let stop = match byte {
                b'<' => {
                    if let Some(end) = closer_at(rest, i, tag.name()) {
                        self.at += end;
                        return (&rest[..i], Ending::Closed);
                    }
                    let name = bytes.get(i + 1 + usize::from(bytes.get(i + 1) == Some(&b'/')));
                    match name {
                        None => Some(Ending::StillArriving),
                        Some(b) if b.is_ascii_uppercase() => Some(Ending::Stopped),
                        Some(_) => None,
                    }
                }
                b'\n' => {
                    let next = &rest[i + 1..];
                    next.find('\n')
                        .filter(|&n| next[..n].trim().is_empty())
                        .map(|_| Ending::Stopped)
                }
                _ => None,
            };
            if let Some(ending) = stop {
                self.at += i;
                return (&rest[..i], ending);
            }
        }
        self.at = self.src.len();
        (rest, Ending::StillArriving)
    }

    fn close(&mut self, name: &str, end: usize) -> Result<(), Refusal> {
        let at = self.at;
        let Some(tag) = Tag::named(name) else {
            return self.unknown(name, end);
        };
        self.at = end;
        let Some(depth) = self.frames.iter().rposition(|f| f.tag == Some(tag)) else {
            // `<Stat ...></Stat>` is a tag that stands alone, written the long way.
            if tag.spec().content != Content::Empty {
                self.note(at, Problem::NothingToClose(tag));
            }
            return Ok(());
        };
        self.close_down_to(depth, false)
    }

    /// Ends the open tags down to the one at `depth`. Those inside it were never closed, and
    /// with `forgotten` neither was it.
    fn close_down_to(&mut self, depth: usize, forgotten: bool) -> Result<(), Refusal> {
        while self.frames.len() > depth {
            if forgotten || self.frames.len() - 1 > depth {
                let top = self.top();
                let (tag, opened) = (top.tag.expect("below the view's own frame"), top.at);
                self.note(opened, Problem::NeverClosed(tag));
            }
            self.pop(false)?;
        }
        Ok(())
    }

    /// Ends the open tag and hands it to its parent.
    fn pop(&mut self, still_open: bool) -> Result<(), Refusal> {
        self.flush_text()?;
        let frame = self.frames.pop().expect("only called with a tag open");
        let tag = frame.tag.expect("the view's own frame is never popped");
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
            let top = self.top();
            let (tag, at) = (top.tag.expect("below the view's own frame"), top.at);
            self.note(at, Problem::NeverClosed(tag));
            self.pop(true)?;
        }
        self.flush_text()?;
        let root = self.frames.pop().expect("the view's own frame");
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
                None if spec.open_attrs && is_name(name) => Kind::Text,
                None if spec.open_attrs => {
                    self.note(at, Problem::NotAName(name.to_string()));
                    continue;
                }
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

/// Where `</name>` ends when it stands at `at`, with any space before its `>`.
fn closer_at(rest: &str, at: usize, name: &str) -> Option<usize> {
    let after = rest[at..].strip_prefix("</")?.strip_prefix(name)?;
    let close = after.trim_start().strip_prefix('>')?;
    Some(rest.len() - close.len())
}

/// The first `</name>` in `rest`: where it starts and ends.
fn find_closer(rest: &str, name: &str) -> Option<(usize, usize)> {
    let mut from = 0;
    while let Some(n) = rest[from..].find("</") {
        let at = from + n;
        if let Some(end) = closer_at(rest, at, name) {
            return Some((at, end));
        }
        from = at + 2;
    }
    None
}

/// `tail`, the end of the text from its last `<`, is the start of `</name>`.
fn arriving_closer(tail: &str, name: &str) -> bool {
    let whole = format!("</{name}");
    whole.starts_with(tail)
        || tail
            .strip_prefix(&whole)
            .is_some_and(|space| space.trim().is_empty())
}

enum Span {
    /// The span ends this many bytes on.
    Closed(usize),
    /// No end yet, and the line is still arriving: this much waits as text.
    Waiting(usize),
    None,
}

/// Looks along the line for a code span's closing run: one of exactly `run` backticks.
fn closing_run(after: &str, run: usize) -> Span {
    let bytes = &after.as_bytes()[..after.len().min(MAX_SPAN_BYTES)];
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\n' => return Span::None,
            b'`' => {
                let from = i;
                while i < bytes.len() && bytes[i] == b'`' {
                    i += 1;
                }
                // A run at the very end may still be growing.
                if i - from == run && (i < bytes.len() || bytes.len() < after.len()) {
                    return Span::Closed(i);
                }
                if i - from == run {
                    return Span::Waiting(i);
                }
            }
            _ => i += 1,
        }
    }
    if bytes.len() < after.len() {
        Span::None
    } else {
        Span::Waiting(bytes.len())
    }
}

/// Where a code fence's closing run ends: on a later line that starts with at least `run`
/// backticks. What follows them on that line is read on.
fn closing_fence(after: &str, run: usize) -> Option<usize> {
    let mut at = after.find('\n')? + 1;
    loop {
        let line = &after[at..];
        let end = line.find('\n').map_or(line.len(), |n| n + 1);
        let marks = line.trim_start_matches([' ', '\t']);
        let ticks = marks.len() - marks.trim_start_matches('`').len();
        if ticks >= run {
            return Some(at + (line.len() - marks.len()) + ticks);
        }
        if at + end >= after.len() {
            return None;
        }
        at += end;
    }
}

/// A braced value that is plainly a number, a flag, a quoted text or a list of them is that;
/// the rest is an expression.
fn braced(inner: String) -> Value {
    if let Some(n) = finite(&inner) {
        return Value::Number(n);
    }
    if let Some(flag) = flag(&inner) {
        return Value::Flag(flag);
    }
    if let Some(text) = quoted(&inner) {
        return Value::Text(text.to_string());
    }
    if let Some(items) = inner.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        let items: Option<Vec<&str>> = items
            .split(',')
            .map(str::trim)
            .map(|i| quoted(i).or_else(|| finite(i).map(|_| i)))
            .collect();
        if let Some(items) = items {
            return Value::Text(items.join(", "));
        }
    }
    Value::Expr(inner)
}

fn quoted(s: &str) -> Option<&str> {
    ['"', '\'', '`'].into_iter().find_map(|quote| {
        let inner = s.strip_prefix(quote)?.strip_suffix(quote)?;
        (!inner.contains(quote) && !inner.contains("${")).then_some(inner)
    })
}

fn flag(s: &str) -> Option<bool> {
    let s = s.trim();
    if s.eq_ignore_ascii_case("true") {
        Some(true)
    } else if s.eq_ignore_ascii_case("false") {
        Some(false)
    } else {
        None
    }
}

fn literal(written: Written) -> Option<Value> {
    Some(match written {
        Written::Alone => Value::Flag(true),
        Written::Quoted(s) | Written::Bare(s) => Value::Text(s),
        Written::Braced(inner) => braced(inner),
    })
}

/// A value `State` declares: one that is known now. `runs="4"` is the number an agent meant.
fn declared(written: Written) -> Option<Value> {
    match literal(written)? {
        Value::Expr(_) => None,
        Value::Text(s) => Some(typed(s)),
        value => Some(value),
    }
}

/// Words as the value they spell: a number, yes or no, or the words.
pub(crate) fn typed(s: String) -> Value {
    match (finite(&s).filter(|n| format_number(*n) == s), flag(&s)) {
        (Some(n), _) => Value::Number(n),
        (None, Some(flag)) => Value::Flag(flag),
        (None, None) => Value::Text(s),
    }
}

/// Fits a written value to the kind its attribute takes, as an agent plausibly meant it:
/// `columns="3"` is the number, `open="true"` the flag.
fn check(kind: Kind, written: Written) -> Option<Value> {
    // A number written for a text is the text as written: `value={12.50}` shows 12.50.
    if let (Kind::Text, Written::Braced(inner)) = (kind, &written)
        && finite(inner).is_some()
    {
        return Some(Value::Text(inner.clone()));
    }
    let value = literal(written)?;
    match (kind, value) {
        (Kind::Condition, Value::Text(s)) => Some(Value::Expr(s)),
        (Kind::Condition, v @ (Value::Expr(_) | Value::Flag(_))) => Some(v),
        (Kind::Condition, Value::Number(_)) => None,
        (Kind::Name, Value::Text(s) | Value::Expr(s)) => is_name(&s).then_some(Value::Text(s)),
        (Kind::Name, _) => None,
        (Kind::OneOf(words), Value::Text(s)) => {
            let word = s.trim().to_ascii_lowercase();
            words.contains(&word.as_str()).then_some(Value::Text(word))
        }
        (_, v @ Value::Expr(_)) => Some(v),
        (Kind::OneOf(_), _) => None,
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
        (Kind::Flag, Value::Text(s)) => flag(&s).map(Value::Flag),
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
