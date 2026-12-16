//! Bento's tokens, from `apps/web/src/styles.css`, and the kit built on them.

use rune::color::Color;
use rune::{El, TextStyle, text};
use rune_kit::{Kit, Markdown, PaletteSeed};

/// `base` with `f` of `over` mixed in, as CSS `color-mix(in srgb, over f, base)`.
pub fn mix(base: Color, over: Color, f: f32) -> Color {
    let enc = |v: f32| rune::color::srgb_encode(v);
    let dec = |v: f32| rune::color::srgb_decode(v);
    let m = |a: f32, b: f32| dec(enc(a) + (enc(b) - enc(a)) * f);
    Color { r: m(base.r, over.r), g: m(base.g, over.g), b: m(base.b, over.b), a: 1.0 }
}

pub fn c(hex: u32) -> Color {
    let ch = |shift: u32| rune::color::srgb_decode(((hex >> shift) & 0xff) as f32 / 255.0);
    Color { r: ch(16), g: ch(8), b: ch(0), a: 1.0 }
}

pub struct Tokens {
    pub bg: Color,
    pub panel: Color,
    pub raised: Color,
    pub line: Color,
    pub text: Color,
    pub dim: Color,
    pub faint: Color,
    pub brand: Color,
    pub running: Color,
    pub succeeded: Color,
    pub failed: Color,
    pub gated: Color,
    pub idle: Color,
    pub on_brand: Color,
    pub focus: Color,
    /// Reduce Motion is on: decorative loops stand still.
    pub still: bool,
}

pub fn tokens(dark: bool) -> Tokens {
    if dark {
        Tokens {
            bg: c(0x0e0d0b),
            panel: c(0x161411),
            raised: c(0x1d1b17),
            line: c(0x2a2722),
            text: c(0xededed),
            dim: c(0xa8a49b),
            faint: c(0x8b867c),
            brand: c(0xff8a3d),
            running: c(0x4da3ff),
            succeeded: c(0x3fbf7f),
            failed: c(0xff6b5e),
            gated: c(0xf2c40d),
            idle: c(0x6d675c),
            on_brand: c(0x1c0e04),
            focus: c(0x4da3ff),
            still: false,
        }
    } else {
        Tokens {
            bg: c(0xf2f1ed),
            panel: c(0xf9f8f5),
            raised: c(0xffffff),
            line: c(0xe2dfd8),
            text: c(0x1d1a14),
            dim: c(0x575145),
            faint: c(0x6b6455),
            brand: c(0xb34a00),
            running: c(0x0f62d6),
            succeeded: c(0x0d7a4a),
            failed: c(0xc22f21),
            gated: c(0x806000),
            idle: c(0x746d5f),
            on_brand: c(0x1c0e04),
            focus: c(0x0f62d6),
            still: false,
        }
    }
}

pub fn kit(t: &Tokens) -> Kit {
    let mut k = Kit::from_palette(PaletteSeed { bg: t.bg, fg: t.text, accent: t.brand });
    k.radius.md = 7.0;
    // The kit's scrim (black at 30%) is invisible over a near black window,
    // so a dark theme needs more.
    let dark = t.bg.luminance() < 0.2;
    k.c.scrim = Color::BLACK.alpha(if dark { 0.62 } else { 0.28 });
    k
}

pub fn label(s: impl Into<String>, size: f32, weight: f32, color: Color) -> El {
    text(s).font(TextStyle::new(size, weight)).color(color)
}

pub fn mono(s: impl Into<String>, size: f32, color: Color) -> El {
    text(s).font(TextStyle::new(size, 450.0).mono()).color(color)
}

/// Pointer feedback for a clickable element the kit did not build.
pub trait Touch {
    /// A hover and a pressed wash over the element's own fill.
    fn touch(self, t: &Tokens) -> Self;
    /// The pressed wash alone, for an element with its own hover fill.
    fn pressable(self, t: &Tokens) -> Self;
}

impl Touch for El {
    fn touch(self, t: &Tokens) -> Self {
        self.hover(t.text.alpha(0.07)).pressable(t)
    }

    fn pressable(self, t: &Tokens) -> Self {
        self.press(t.text.alpha(0.13))
    }
}

/// The widths a dialog comes in, so two of a kind are never a few points apart.
pub mod dialog {
    /// A question with its buttons.
    pub const CONFIRM: f32 = 440.0;
    /// A form.
    pub const FORM: f32 = 520.0;
    /// A step with choices side by side.
    pub const WIDE: f32 = 760.0;
}

/// What a person or an agent wrote in a transcript, selectable with the mouse. It leaves its
/// own selection group off, so the transcript around it (`selection_group(true)`) is one
/// selection, as a web page is: a drag runs from one message into the next, and Cmd+A, Cmd+C
/// copies the whole conversation.
pub fn prose(s: impl Into<String>, k: &Kit) -> El {
    let s = s.into();
    // A link handler turns off the kit's cache, so only text that can hold a link pays for it.
    let linked = s.contains("://") || s.contains("www.");
    let md = Markdown::new(s).selectable(true);
    let md = if linked { md.on_link_tx(open_link::<crate::state::State>) } else { md };
    md.build(k).selection_group(false)
}

fn open_link<S>(_: &mut S, url: &str, tx: &mut rune::Tx) {
    let url = if url.starts_with("www.") { format!("https://{url}") } else { url.to_owned() };
    // A link the system cannot open has nothing to say back here.
    let _ = tx.open_url(&url);
}

/// The web addresses in `text`, as byte ranges, with the punctuation a sentence puts after one left out.
pub fn urls(text: &str) -> Vec<std::ops::Range<usize>> {
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = ["https://", "http://"].iter().filter_map(|p| text[from..].find(p)).min() {
        let start = from + i;
        let mut end = text[start..].find(char::is_whitespace).map_or(text.len(), |n| start + n);
        while end > start && text[..end].ends_with(['.', ',', ';', ':', '!', '?', ')', ']', '}', '"', '\'', '>']) {
            end -= 1;
        }
        if end - start > "https://".len() {
            out.push(start..end);
        }
        from = end.max(start + 1);
    }
    out
}

/// A label whose web addresses open in the browser when clicked.
pub fn linked_label(s: impl Into<String>, size: f32, weight: f32, color: Color, t: &Tokens) -> El {
    let s = s.into();
    let ranges = urls(&s);
    if ranges.is_empty() {
        return label(s, size, weight, color);
    }
    let spans = ranges.iter().map(|r| rune::Span::new(r.start, r.end).color(t.brand)).collect();
    let mut e = rune::rich(s.clone(), spans).font(TextStyle::new(size, weight)).color(color);
    for r in ranges {
        let url = s[r.clone()].to_owned();
        e = e.link(rune::Link::new(r, url.clone()).href(url).help("Open in your browser").hover(rune::LinkPaint::new().underline(t.brand)));
    }
    e.on_link(|s: &mut crate::state::State, url: &str, tx: &mut rune::Tx| open_link(s, url, tx))
}

#[cfg(test)]
mod link_tests {
    use super::urls;

    #[test]
    fn addresses_are_found_without_the_sentence_around_them() {
        let text = "Pushed to pull request #381: https://github.com/danielpang/bento/pull/381. See (http://localhost:3000/x)";
        let found: Vec<&str> = urls(text).into_iter().map(|r| &text[r]).collect();
        assert_eq!(found, ["https://github.com/danielpang/bento/pull/381", "http://localhost:3000/x"]);
        assert!(urls("no links, nor https:// alone").is_empty());
    }
}
