//! A view arrives a piece at a time, so the reader is fed every prefix of real views and a
//! great deal of text nobody would write. It must never panic, never pass a limit, and never
//! move a part it has already read: a renderer keys what it drew by that part's path.

mod support;

use bento_view::{MAX_DEPTH, MAX_NODES, Tag, View, parse};

use support::{FIXTURES, depth, elements, shape};

fn prefixes(src: &str) -> impl Iterator<Item = &str> {
    (0..=src.len())
        .filter(|&end| src.is_char_boundary(end))
        .map(|end| &src[..end])
}

/// Every part of `earlier` is where it was, and still what it was, in `later`.
fn assert_grew(earlier: &View, later: &View, src: &str) {
    let now = shape(later);
    for part in shape(earlier) {
        assert!(
            now.contains(&part),
            "{part:?} moved or went as the text grew to:\n{src}"
        );
    }
}

fn assert_holds(view: &View) {
    assert!(elements(view).len() <= MAX_NODES);
    assert!(depth(view) <= MAX_DEPTH);
}

/// Checks every prefix of `src`, each against the one before.
fn feed(src: &str) {
    let mut last: Option<View> = None;
    let mut refused = false;
    for prefix in prefixes(src) {
        let Ok(view) = parse(prefix) else {
            (last, refused) = (None, true);
            continue;
        };
        assert!(
            !refused,
            "a refused view was read again as the text grew to:\n{prefix}"
        );
        assert_holds(&view);
        if let Some(earlier) = &last {
            assert_grew(earlier, &view, prefix);
        }
        last = Some(view);
    }
}

#[test]
fn every_prefix_of_every_fixture_reads_and_only_grows() {
    for (_, src) in FIXTURES {
        feed(src);
    }
}

/// A small generator with a fixed seed: the same text on every run and every machine.
struct Dice(u64);

impl Dice {
    fn roll(&mut self, sides: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 % sides as u64) as usize
    }

    fn pick<'a>(&mut self, from: &[&'a str]) -> &'a str {
        from[self.roll(from.len())]
    }
}

const SCRAPS: &[&str] = &[
    "<",
    ">",
    "</",
    "/>",
    "=",
    "\"",
    "'",
    "{",
    "}",
    "`",
    "``",
    "```",
    "\n",
    "\n\n",
    " ",
    "  ",
    "\t",
    "|",
    "---",
    ":",
    "&lt;",
    "&amp;",
    "\\",
    "é",
    "日本",
    "🙂",
    "a",
    "word ",
    "1",
    "-2.5",
    "true",
    "title",
    "tone",
    "bind",
    "when",
    "label",
    "columns",
    "value",
    "file",
    "src",
    "open",
    "info",
    "<div>",
    "</div>",
    "<script>",
    "<!--",
    "-->",
    "Vec<String>",
    "| a | b |\n|---|---|\n| 1 | 2 |\n",
    "- item\n",
    "# Heading\n",
    "{a + b}",
    "{\"}\"}",
];

fn soup(dice: &mut Dice, pieces: usize) -> String {
    let mut out = String::new();
    for _ in 0..pieces {
        match dice.roll(10) {
            0..=2 => {
                let tag = Tag::ALL[dice.roll(Tag::ALL.len())];
                out.push('<');
                out.push_str(tag.name());
                for attr in tag
                    .spec()
                    .attrs
                    .iter()
                    .filter(|_| dice.roll(2) == 0)
                    .collect::<Vec<_>>()
                {
                    out.push(' ');
                    out.push_str(attr.name);
                    out.push_str(dice.pick(&[
                        "=\"x\"", "={3}", "={a > b}", "", "=bare", "=\"", "={", "='y'",
                    ]));
                }
                out.push_str(dice.pick(&[">", ">", "/>", " >", ""]));
            }
            3..=4 => {
                out.push_str("</");
                out.push_str(Tag::ALL[dice.roll(Tag::ALL.len())].name());
                out.push_str(dice.pick(&[">", ">", " >", ""]));
            }
            5 => out.push_str(dice.pick(&[
                "<Foo>",
                "</Foo>",
                "<Foo/>",
                "<Bar a=\"1\">",
                "<A",
                "<Z9 x",
            ])),
            _ => out.push_str(dice.pick(SCRAPS)),
        }
    }
    out
}

#[test]
fn text_nobody_would_write_never_breaks_the_reader() {
    let mut dice = Dice(0x9E37_79B9_7F4A_7C15);
    for _ in 0..20_000 {
        let pieces = 1 + dice.roll(60);
        let src = soup(&mut dice, pieces);
        if let Ok(view) = parse(&src) {
            assert_holds(&view);
        }
    }
}

#[test]
fn text_nobody_would_write_only_grows_as_it_arrives() {
    let mut dice = Dice(0xD1B5_4A32_D192_ED03);
    for _ in 0..1_500 {
        let pieces = 1 + dice.roll(40);
        feed(&soup(&mut dice, pieces));
    }
}

#[test]
fn a_fixture_with_a_piece_changed_never_breaks_the_reader() {
    let mut dice = Dice(0x2545_F491_4F6C_DD1D);
    for (_, src) in FIXTURES {
        for _ in 0..25 {
            let mut text = src.to_string();
            for _ in 0..1 + dice.roll(4) {
                let mut at = dice.roll(text.len());
                while !text.is_char_boundary(at) {
                    at -= 1;
                }
                if dice.roll(2) == 0 {
                    text.insert_str(at, dice.pick(SCRAPS));
                } else {
                    let mut end = (at + dice.roll(12)).min(text.len());
                    while !text.is_char_boundary(end) {
                        end -= 1;
                    }
                    text.replace_range(at..end, "");
                }
            }
            feed(&text);
        }
    }
}

#[test]
fn the_largest_block_of_the_worst_text_reads_in_good_time() {
    let line = |piece: &str| {
        format!(
            "{}\n",
            piece.repeat((bento_view::MAX_BYTES - 1) / piece.len())
        )
    };
    let cases = [
        line("<A b={"),
        line("<Card title=\""),
        line("<State a b c d e f g h i j k l m n o p q r s t u v w x y z aa bb cc dd ee ff gg hh "),
        line("`a` "),
        line("x ``` y ``` "),
        line("` `` ``` ```` ````` "),
        line("<Badge>"),
        format!(
            "<Table>\n{}\n{}</Table>",
            "|x".repeat(100_000),
            "|\n".repeat(400)
        ),
        format!("<State {}/>", "a ".repeat(100_000)),
        "<".repeat(bento_view::MAX_BYTES),
        "`".repeat(bento_view::MAX_BYTES),
        "<Card a a a a ".repeat(bento_view::MAX_BYTES / 14),
        "` `` ``` ".repeat(bento_view::MAX_BYTES / 9),
        "<Code>".repeat(bento_view::MAX_BYTES / 6),
        "</Card>".repeat(bento_view::MAX_BYTES / 7),
        "<Foo>".repeat(bento_view::MAX_BYTES / 5),
        "<Card title=\"".repeat(bento_view::MAX_BYTES / 13),
        "<Show when={".repeat(bento_view::MAX_BYTES / 12),
    ];
    let started = std::time::Instant::now();
    for src in &cases {
        let _ = parse(src);
    }
    let took = started.elapsed();
    println!("worst cases took {took:?}");
    assert!(took.as_secs() < 5, "took {took:?}");
}
