//! Bento's tokens, from `apps/web/src/styles.css`, the editor themes a person can pick instead, and the kit built on them.

use rune::color::Color;
use rune::{El, TextStyle, row, text};
use rune_kit::{Kit, Markdown, PaletteSeed};

pub mod catalog;
pub mod custom;
pub mod file;
pub mod guide;
pub mod library;
pub mod scene;
pub mod shader;
pub mod trial;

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

/// `c`'s `0xrrggbb` code.
pub fn to_hex(c: Color) -> u32 {
    let ch = |v: f32| (rune::color::srgb_encode(v.clamp(0.0, 1.0)) * 255.0).round() as u32;
    (ch(c.r) << 16) | (ch(c.g) << 8) | ch(c.b)
}

#[derive(Clone)]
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
    /// The primary key's face (`metal::KEY`), which `on_brand` reads on.
    pub key: Color,
    pub focus: Color,
    /// Reduce Motion is on: decorative loops stand still.
    pub still: bool,
}

/// The tokens of theme `id`, one of `custom` or [`catalog::THEMES`], dark or light; an unknown
/// id is Bento's.
pub fn tokens(id: &str, dark: bool, custom: &[custom::Custom]) -> Tokens {
    if let Some(t) = custom.iter().find(|t| t.id == id) {
        return derive(t.palette(dark), dark);
    }
    match &catalog::find(id).variants {
        None => bento(dark),
        Some((d, l)) => derive(if dark { d } else { l }, dark),
    }
}

/// A theme's moving background: one of the fills Bento draws, with its dials, or a shader
/// the theme's author wrote.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Motion<'a> {
    Style(scene::Look),
    Shader(&'a shader::Shader),
}

/// The moving background of theme `id`, when it has one.
pub fn motion<'a>(id: &str, custom: &'a [custom::Custom]) -> Option<Motion<'a>> {
    match custom.iter().find(|t| t.id == id) {
        Some(t) => t.motion(),
        None => catalog::find_scene(id).map(|scene| Motion::Style(scene.look())),
    }
}

/// The fill theme `id` moves with, when that is what it has.
pub fn look(id: &str, custom: &[custom::Custom]) -> Option<scene::Look> {
    match custom.iter().find(|t| t.id == id) {
        Some(t) => t.scene,
        None => catalog::find_scene(id).map(scene::Scene::look),
    }
}

/// WCAG contrast between two opaque colors.
pub fn contrast(a: Color, b: Color) -> f32 {
    let (hi, lo) = if a.luminance() > b.luminance() { (a, b) } else { (b, a) };
    (hi.luminance() + 0.05) / (lo.luminance() + 0.05)
}

/// `color` moved toward the far end of the scale until it reaches `ratio` on every surface.
fn legible(color: Color, surfaces: &[Color], ratio: f32, dark: bool) -> Color {
    let end = if dark { Color::WHITE } else { Color::BLACK };
    (0..=50)
        .map(|i| mix(color, end, i as f32 / 50.0))
        .find(|c| surfaces.iter().all(|s| contrast(*c, *s) >= ratio))
        .unwrap_or(end)
}

/// The tokens a palette paints with, each color lifted until it reads on the surfaces.
pub fn derive(p: &catalog::Palette, dark: bool) -> Tokens {
    let (bg, panel, raised) = (c(p.bg), c(p.panel), c(p.raised));
    let on = [bg, panel, raised];
    let read = |color: Color, ratio: f32| legible(color, &on, ratio, dark);
    let text = read(c(p.text), 7.0);
    let dim = read(p.dim.map_or_else(|| mix(text, bg, 0.3), c), 4.5);
    let brand = read(c(p.accent), 4.5);
    let running = read(c(p.blue), 4.5);
    // Text on a brand fill: the theme's own ink when it reads, else black or white.
    let on_brand = [bg, text, c(0x111111), Color::WHITE].into_iter().find(|i| contrast(*i, brand) >= 4.5).unwrap_or(Color::BLACK);
    Tokens {
        bg,
        panel,
        raised,
        line: c(p.line),
        text,
        dim,
        faint: read(mix(dim, bg, 0.25), 4.5),
        brand,
        running,
        succeeded: read(c(p.green), 4.5),
        failed: read(c(p.red), 4.5),
        gated: read(c(p.yellow), 4.5),
        idle: read(mix(dim, bg, 0.45), 3.0),
        on_brand,
        key: brand,
        focus: running,
        still: false,
    }
}

fn bento(dark: bool) -> Tokens {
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
            key: c(0xff8a3d),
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
            key: c(0xff8a3d),
            focus: c(0x0f62d6),
            still: false,
        }
    }
}

/// The ink on the gold key (`metal::KEY_GOLD`), which is gold in every theme.
pub const ON_GOLD: u32 = 0x1c0e04;

impl Tokens {
    /// The ink for a label on a metal key of `material`.
    pub fn on_key(&self, material: u32) -> Color {
        if material == crate::metal::KEY_GOLD { c(ON_GOLD) } else { self.on_brand }
    }
}

pub fn kit(t: &Tokens) -> Kit {
    let mut k = Kit::from_palette(PaletteSeed { bg: t.bg, fg: t.text, accent: t.brand });
    k.radius.md = 7.0;
    // The kit's scrim (black at 30%) is invisible over a near black window,
    // so a dark theme needs more.
    let dark = t.bg.luminance() < 0.2;
    k.c.scrim = Color::BLACK.alpha(if dark { 0.62 } else { 0.28 });
    // Panes float as cards over a backdrop a step deeper than the window's color.
    let dark = t.text.luminance() > t.bg.luminance();
    k.c.bg_base = if dark { mix(t.bg, t.text, 0.045) } else { t.raised };
    k.c.bg_deep = if dark { mix(t.bg, Color::BLACK, 0.55) } else { mix(t.bg, t.text, 0.05) };
    k.c.border_muted = rune::theme::for_blend(t.text.alpha(if dark { 0.12 } else { 0.13 }), k.c.bg_base);
    k
}

/// Setting a look also makes Rune draw tooltips on macOS, where AppKit's own
/// come late and untinted.
pub fn tooltip(t: &Tokens) -> rune::HelpLook {
    rune::HelpLook::system(t.text.luminance() > t.bg.luminance())
        .fill(Color { a: 1.0, ..t.raised })
        .ink(t.text)
        .ring(1.0, t.line)
        .radius(8.0)
        .padding(10.0, 6.0)
        .max_width(Some(260.0))
        .delay(0.4)
        .skip_delay(0.3)
        .fade(0.12, 0.08, 0.97)
        .shadows(elevation(t))
}

/// A pane's drop shadows: a far and a near drop, and in dark themes a lit top edge.
pub fn elevation(t: &Tokens) -> [rune::Shadow; 3] {
    let drop = |y: f32, blur: f32, spread: f32, color| rune::Shadow { x: 0.0, y, blur, spread, color, inset: false };
    if t.text.luminance() > t.bg.luminance() {
        [drop(8.0, 16.0, 0.0, Color::BLACK.alpha(0.45)), drop(4.0, 8.0, 0.0, Color::BLACK.alpha(0.35)), drop(-0.5, 0.0, 0.0, Color::WHITE.alpha(0.07))]
    } else {
        [drop(8.0, 16.0, 0.0, Color::BLACK.alpha(0.06)), drop(4.0, 8.0, -1.0, Color::BLACK.alpha(0.10)), drop(0.0, 0.0, 0.0, Color::TRANSPARENT)]
    }
}

/// `content` as a card of its own beside the main pane, the way the window shows a side drawer.
pub fn floating_pane(content: El, t: &Tokens, k: &Kit) -> El {
    let card = rune::col()
        .key("floating-pane")
        .w_full()
        .h_full()
        .fill(k.c.bg_base)
        .radius(k.radius.lg)
        .border(1.0, k.c.border_muted)
        .clip_rounded(k.radius.lg)
        .child(content.grow(1.0).min_h(0.0));
    let card = elevation(t).into_iter().fold(card, El::box_shadow);
    rune::col().w_full().h_full().px(8.0).pb(8.0).child(card)
}

/// A drawer's first row, as tall as the page's toolbar, so its title sits on the page title's line.
pub fn pane_head(head: El) -> El {
    head.w_full().min_h(rune_kit::shell::TOOLBAR_HEIGHT).center_y()
}

pub fn label(s: impl Into<String>, size: f32, weight: f32, color: Color) -> El {
    text(s.into()).font(TextStyle::new(size, weight)).color(color)
}

pub fn mono(s: impl Into<String>, size: f32, color: Color) -> El {
    text(s.into()).font(TextStyle::new(size, 450.0).mono()).color(color)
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

/// Markdown an agent or a person wrote. Every place that draws it starts here, so a block the
/// app learns to draw (a diagram) is drawn in all of them.
pub fn markdown(s: impl Into<String>) -> Markdown {
    // The kit lays a diagram out for its own widest size, whatever column it is in, so a
    // narrower column (a drawer) scrolls it sideways instead of cutting it off. A frame with a
    // key keeps the kit's cache, which a renderer of our own would turn off.
    Markdown::new(s).selectable(true).diagram_frame(|card, _| row().w_full().scroll_x().child(card)).diagram_frame_key("scroll")
}

/// `source` as a Markdown code block in `lang`. The fence outruns any backticks inside.
pub fn fenced(lang: &str, source: &str) -> String {
    let mut run = 0;
    let mut longest = 0;
    for c in source.chars() {
        run = if c == '`' { run + 1 } else { 0 };
        longest = longest.max(run);
    }
    let fence = "`".repeat(longest.max(2) + 1);
    format!("{fence}{lang}\n{}\n{fence}", source.trim_end())
}

/// Markdown a person or agent wrote, wrapping anywhere, with links opening in Bento's browser.
pub fn prose_markdown(s: impl Into<String>) -> Markdown {
    let s = s.into();
    // A link handler turns off the kit's cache, so only text that can hold a link pays for it.
    let linked = s.contains("://") || s.contains("www.");
    let md = markdown(s).wrap_anywhere(true);
    if linked { md.on_link_tx(|s: &mut crate::state::State, url: &str, tx: &mut rune::Tx| crate::browser::open_link(s, tx, url)) } else { md }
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

/// A label whose web addresses open when clicked.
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
        e = e.link(rune::Link::new(r, url.clone()).href(url).help("Open this link").hover(rune::LinkPaint::new().underline(t.brand)));
    }
    e.on_link(|s: &mut crate::state::State, url: &str, tx: &mut rune::Tx| crate::browser::open_link(s, tx, url))
}

#[cfg(test)]
mod theme_tests {
    use super::{catalog::THEMES, contrast, tokens};

    #[test]
    fn every_theme_reads_in_both_modes() {
        for theme in THEMES {
            for dark in [true, false] {
                let t = tokens(theme.id, dark, &[]);
                let at = |what: &str, color, ratio: f32| {
                    for (name, surface) in [("bg", t.bg), ("panel", t.panel), ("raised", t.raised)] {
                        let got = contrast(color, surface);
                        assert!(got >= ratio - 0.05, "{} {} {what} on {name}: {got:.2} < {ratio}", theme.id, if dark { "dark" } else { "light" });
                    }
                };
                at("text", t.text, if theme.variants.is_some() { 7.0 } else { 4.5 });
                at("dim", t.dim, 4.5);
                at("faint", t.faint, 4.5);
                for (what, color) in [("brand", t.brand), ("running", t.running), ("succeeded", t.succeeded), ("failed", t.failed), ("gated", t.gated)] {
                    at(what, color, 4.5);
                }
                at("idle", t.idle, 3.0);
                assert!(contrast(t.on_brand, t.key) >= 4.5, "{} on_brand", theme.id);
                assert_eq!(dark, t.bg.luminance() < t.text.luminance(), "{} is the wrong way round", theme.id);
            }
        }
    }

    #[test]
    fn an_unknown_theme_is_bento() {
        assert_eq!(tokens("gone", true, &[]).brand, tokens("bento", true, &[]).brand);
    }

    #[test]
    fn a_custom_theme_paints_with_its_own_colors() {
        use super::custom::{Custom, set};
        use super::{c, to_hex};
        let mut mine = Custom::new("custom-1".into(), "Mine".into(), super::catalog::variants("nord"));
        set(&mut mine.dark, 0, 0x101820);
        set(&mut mine.dark, 6, 0xffb3d9);
        let t = tokens("custom-1", true, std::slice::from_ref(&mine));
        assert_eq!(to_hex(t.bg), 0x101820);
        assert_eq!(to_hex(t.brand), 0xffb3d9);
        assert_eq!(to_hex(c(0x3a7bd5)), 0x3a7bd5);
    }
}

#[cfg(test)]
mod link_tests {
    use super::urls;

    #[test]
    fn addresses_are_found_without_the_sentence_around_them() {
        let text = "Pushed to pull request #381: https://github.com/collective-sw/bento/pull/381. See (http://localhost:3000/x)";
        let found: Vec<&str> = urls(text).into_iter().map(|r| &text[r]).collect();
        assert_eq!(found, ["https://github.com/collective-sw/bento/pull/381", "http://localhost:3000/x"]);
        assert!(urls("no links, nor https:// alone").is_empty());
    }
}
