//! Reads one tag's own text: its name and attributes, before any is checked against the catalog.

use crate::{MAX_ATTRS, MAX_VALUE_BYTES};

/// What stands at a `<`.
#[derive(Debug, PartialEq)]
pub(crate) enum Scan<'a> {
    Open(OpenTag<'a>),
    Close {
        name: &'a str,
        end: usize,
    },
    /// The text ended inside what may be a tag.
    Cut,
    /// Not a tag: the `<` is text.
    Text,
}

#[derive(Debug, PartialEq)]
pub(crate) struct OpenTag<'a> {
    pub name: &'a str,
    pub attrs: Vec<(&'a str, Written)>,
    pub self_closing: bool,
    /// Just past the `>`.
    pub end: usize,
}

/// An attribute's value as it was written.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Written {
    /// No value: the name alone.
    Alone,
    Quoted(String),
    Bare(String),
    Braced(String),
}

struct Cursor<'a> {
    src: &'a str,
    at: usize,
}

impl<'a> Cursor<'a> {
    fn peek(&self) -> Option<u8> {
        self.src.as_bytes().get(self.at).copied()
    }

    fn skip_space(&mut self) {
        while self.peek().is_some_and(|b| b.is_ascii_whitespace()) {
            self.at += 1;
        }
    }

    fn take_while(&mut self, keep: impl Fn(u8) -> bool) -> &'a str {
        let from = self.at;
        while self.peek().is_some_and(&keep) {
            self.at += 1;
        }
        &self.src[from..self.at]
    }
}

/// Reads the tag at `at`, where `src` has a `<`. A tag's name starts with a capital letter.
pub(crate) fn tag(src: &str, at: usize) -> Scan<'_> {
    let mut c = Cursor { src, at: at + 1 };
    let closing = c.peek() == Some(b'/');
    if closing {
        c.at += 1;
    }
    match c.peek() {
        None => return Scan::Cut,
        Some(b) if !b.is_ascii_uppercase() => return Scan::Text,
        Some(_) => {}
    }
    let name = c.take_while(|b| b.is_ascii_alphanumeric());
    if closing {
        c.skip_space();
        return match c.peek() {
            None => Scan::Cut,
            Some(b'>') => Scan::Close {
                name,
                end: c.at + 1,
            },
            Some(_) => Scan::Text,
        };
    }
    match c.peek() {
        None => return Scan::Cut,
        Some(b) if !(b.is_ascii_whitespace() || b == b'/' || b == b'>') => return Scan::Text,
        Some(_) => {}
    }
    let mut attrs = Vec::new();
    loop {
        c.skip_space();
        match c.peek() {
            None => return Scan::Cut,
            Some(b'>') => {
                return Scan::Open(OpenTag {
                    name,
                    attrs,
                    self_closing: false,
                    end: c.at + 1,
                });
            }
            Some(b'/') => {
                c.at += 1;
                return match c.peek() {
                    None => Scan::Cut,
                    Some(b'>') => Scan::Open(OpenTag {
                        name,
                        attrs,
                        self_closing: true,
                        end: c.at + 1,
                    }),
                    Some(_) => Scan::Text,
                };
            }
            Some(b) if !(b.is_ascii_alphabetic() || b == b'_') => return Scan::Text,
            Some(_) => {}
        }
        if attrs.len() == MAX_ATTRS {
            return Scan::Text;
        }
        let attr = c.take_while(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
        c.skip_space();
        if c.peek() != Some(b'=') {
            if c.peek().is_none() {
                return Scan::Cut;
            }
            attrs.push((attr, Written::Alone));
            continue;
        }
        c.at += 1;
        c.skip_space();
        match value(&mut c) {
            Ok(v) => attrs.push((attr, v)),
            Err(stop) => return stop,
        }
    }
}

/// A value ends on the line it starts on and within [`MAX_VALUE_BYTES`], so a quote nobody
/// closed cannot take the rest of the view with it, nor be read again from every `<` inside it.
fn value<'a>(c: &mut Cursor<'a>) -> Result<Written, Scan<'a>> {
    let from = c.at + 1;
    let too_long = |c: &Cursor<'_>| c.at.saturating_sub(from) > MAX_VALUE_BYTES;
    match c.peek() {
        None => Err(Scan::Cut),
        Some(quote @ (b'"' | b'\'')) => {
            c.at += 1;
            loop {
                match c.peek() {
                    None => return Err(Scan::Cut),
                    Some(b'\n') => return Err(Scan::Text),
                    Some(_) if too_long(c) => return Err(Scan::Text),
                    Some(b'\\') if c.src.as_bytes().get(c.at + 1) == Some(&quote) => c.at += 1,
                    Some(b) if b == quote => break,
                    Some(_) => {}
                }
                c.at += 1;
            }
            let inner = &c.src[from..c.at];
            c.at += 1;
            Ok(Written::Quoted(unescape(inner, quote as char)))
        }
        Some(b'{') => {
            let mut depth = 0usize;
            let mut quote = None;
            loop {
                match (c.peek(), quote) {
                    (None, _) => return Err(Scan::Cut),
                    (Some(b'\n'), _) => return Err(Scan::Text),
                    (Some(_), _) if too_long(c) => return Err(Scan::Text),
                    (Some(b), Some(q)) => {
                        if b == q {
                            quote = None;
                        }
                    }
                    (Some(b @ (b'"' | b'\'' | b'`')), None) => quote = Some(b),
                    (Some(b'{'), None) => depth += 1,
                    (Some(b'}'), None) => {
                        depth -= 1;
                        if depth == 0 {
                            let inner = &c.src[from..c.at];
                            c.at += 1;
                            return Ok(Written::Braced(inner.trim().to_string()));
                        }
                    }
                    _ => {}
                }
                c.at += 1;
            }
        }
        Some(_) => {
            let bare = c.take_while(|b| {
                b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b'%')
            });
            if bare.is_empty() || bare.len() > MAX_VALUE_BYTES {
                return Err(Scan::Text);
            }
            if c.peek().is_none() {
                return Err(Scan::Cut);
            }
            Ok(Written::Bare(bare.to_string()))
        }
    }
}

fn unescape(s: &str, quote: char) -> String {
    let s = if s.contains('\\') {
        s.replace(&format!("\\{quote}"), &quote.to_string())
    } else {
        s.to_string()
    };
    if !s.contains('&') {
        return s;
    }
    s.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open(src: &str) -> OpenTag<'_> {
        match tag(src, 0) {
            Scan::Open(t) => t,
            other => panic!("{src:?} read as {other:?}"),
        }
    }

    #[test]
    fn a_tag_reads_every_way_a_value_is_written() {
        let t =
            open(r#"<Code file="src/a.rs" lines='3-9' wrap count={2} mode=bar when={a == "}"}>"#);
        assert_eq!(t.name, "Code");
        assert_eq!(
            t.attrs,
            [
                ("file", Written::Quoted("src/a.rs".into())),
                ("lines", Written::Quoted("3-9".into())),
                ("wrap", Written::Alone),
                ("count", Written::Braced("2".into())),
                ("mode", Written::Bare("bar".into())),
                ("when", Written::Braced(r#"a == "}""#.into())),
            ]
        );
        assert!(!t.self_closing);
    }

    #[test]
    fn a_tag_may_close_itself_and_run_over_lines() {
        let t = open("<Stat\n  label=\"Runs\"\n  value=\"12\"\n/> after");
        assert!(t.self_closing);
        assert_eq!(t.attrs.len(), 2);
        assert_eq!(
            &"<Stat\n  label=\"Runs\"\n  value=\"12\"\n/> after"[t.end..],
            " after"
        );
    }

    #[test]
    fn a_quoted_value_reads_its_entities() {
        let t = open(r#"<Card title="a &lt; b &amp;&amp; &quot;c&quot;">"#);
        assert_eq!(t.attrs[0].1, Written::Quoted(r#"a < b && "c""#.into()));
    }

    #[test]
    fn a_quoted_value_may_hold_its_own_quote_after_a_backslash() {
        let t = open(r#"<Card title="say \"hi\"" hint='it\'s'>"#);
        assert_eq!(t.attrs[0].1, Written::Quoted(r#"say "hi""#.into()));
        assert_eq!(t.attrs[1].1, Written::Quoted("it's".into()));
    }

    #[test]
    fn a_value_or_a_list_of_attributes_past_its_limit_is_not_a_tag() {
        let long = "x".repeat(MAX_VALUE_BYTES + 1);
        assert_eq!(tag(&format!("<Card title=\"{long}\">"), 0), Scan::Text);
        assert_eq!(tag(&format!("<Show when={{{long}}}>"), 0), Scan::Text);
        assert!(matches!(
            tag(&format!("<Card title=\"{}\">", &long[1..]), 0),
            Scan::Open(_)
        ));
        let many = " a".repeat(MAX_ATTRS + 1);
        assert_eq!(tag(&format!("<State{many}/>"), 0), Scan::Text);
        assert!(matches!(
            tag(&format!("<State{}/>", &many[2..]), 0),
            Scan::Open(_)
        ));
    }

    #[test]
    fn a_closing_tag_reads() {
        assert_eq!(
            tag("</Card>", 0),
            Scan::Close {
                name: "Card",
                end: 7
            }
        );
        assert_eq!(
            tag("</Card >", 0),
            Scan::Close {
                name: "Card",
                end: 8
            }
        );
        assert_eq!(tag("</Card x>", 0), Scan::Text);
    }

    #[test]
    fn what_is_not_a_tag_is_text() {
        for src in [
            "<div>",
            "< Card>",
            "<3",
            "<Card,",
            "<Card =>",
            "<Card title=>",
            "<Card 9>",
            "</div>",
            "<Card /x>",
        ] {
            assert_eq!(tag(src, 0), Scan::Text, "{src}");
        }
    }

    #[test]
    fn a_quote_or_brace_left_open_ends_with_its_line() {
        assert_eq!(tag("<Card title=\"oops>\nmore\"", 0), Scan::Text);
        assert_eq!(tag("<Show when={a\n}>", 0), Scan::Text);
    }

    #[test]
    fn text_that_ends_inside_a_tag_is_cut() {
        let whole = r#"<Code file="a.rs" lines={3} wrap mode=bar/>"#;
        for end in 1..whole.len() {
            assert_eq!(tag(&whole[..end], 0), Scan::Cut, "{}", &whole[..end]);
        }
        assert_eq!(tag("</", 0), Scan::Cut);
        assert_eq!(tag("</Car", 0), Scan::Cut);
        assert_eq!(tag("</Card ", 0), Scan::Cut);
    }
}
