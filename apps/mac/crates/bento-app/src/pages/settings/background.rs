//! Appearance's Background panel: Bento's color, Liquid Glass, or a picture behind the panes.

use std::path::{Path, PathBuf};

use rune::{El, FileDialogOptions, SurfaceFit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Kit, SegmentedControl, Slider, Spinner, TextInput};

use super::{note, panel, title_row};
use crate::backdrop::{self, ART, Kind, Picture};
use crate::icons;
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

const KINDS: [(Kind, &str, &rune::Icon); 3] = [(Kind::Solid, "Solid", &icons::SOLID), (Kind::Glass, "Glass", &icons::GLASS), (Kind::Image, "Picture", &icons::IMAGE)];

const PICTURES: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "bmp"];

/// A picture card's size: four to a row in the settings column.
const CARD_W: f32 = 136.0;
const THUMB_H: f32 = 84.0;

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let at = KINDS.iter().position(|(kind, ..)| *kind == b.kind);
    let labels = KINDS.map(|(_, name, _)| name);
    let mut kinds = SegmentedControl::new(&labels, at).label("Background").fit();
    for (i, (_, _, glyph)) in KINDS.iter().enumerate() {
        kinds = kinds.icon(i, glyph);
    }
    let kinds = kinds.on_pick(|s: &mut State, i, _: &mut Tx| backdrop::choose_kind(s, KINDS[i].0)).build(k).key("background-kind");
    let about = match b.kind {
        Kind::Solid => "Your theme's own colors, solid.",
        Kind::Glass => "Liquid Glass across the whole window, with your desktop and the windows behind Bento showing through.",
        Kind::Image => "Pick a preset, choose a picture from your Mac, or paste an Unsplash link. Bento downloads online pictures the first time you pick them.",
    };
    let mut p = panel("appearance-background", t).child(title_row("Background", Some(kinds), t)).child(note(about, t));
    if b.kind != Kind::Solid {
        p = p.child(tint_row(s, t, k));
    }
    if b.kind == Kind::Image {
        p = p.child(pictures(s, t, k)).child(unsplash_link(s, t, k));
    }
    p
}

/// How much of the theme's color covers the glass or the picture.
fn tint_row(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let name = "Opacity";
    let help = match b.kind {
        Kind::Glass => "How much of your theme's color covers the glass. Lower shows more of your desktop.",
        _ => "How much of your theme's color covers the picture. Higher keeps text easier to read.",
    };
    let value = b.tint();
    let percent = format!("{:.0}%", value * 100.0);
    let slider = Slider::new("background-tint", value)
        .range(0.0..=1.0)
        .step(0.01)
        .label(name)
        .hide_label()
        .value_text(percent.clone())
        .width(340.0)
        .on_change(|s: &mut State, v, done| backdrop::choose_tint(s, v, done))
        .build(k);
    row()
        .key("background-tint-row")
        .w_full()
        .gap(12.0)
        .center_y()
        .help(help.to_owned())
        .child(label(name, 12.5, 450.0, t.text).w(64.0))
        .child(slider)
        .child(spacer())
        .child(label(percent, 12.5, 450.0, t.dim).w(40.0).a11y_hidden())
}

fn pictures(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let mut grid = row().key("background-pictures").w_full().gap(12.0).flex_wrap().role("radiogroup").label("Picture");
    for art in ART {
        let on = b.picture == Picture::Art(art.id);
        let id = art.id;
        let card = card(s, &format!("background-art-{id}"), art.name, &backdrop::art_file(art, true), on, t, k)
            .help(format!("{} on Unsplash (unsplash.com/{})", art.name, art.page))
            .on_mount(move |s: &mut State, _: &mut Tx| {
                if let Some(art) = backdrop::find(id) {
                    backdrop::want_art(s, art, true);
                }
            })
            .on_press(move |s: &mut State| backdrop::choose_picture(s, Picture::Art(id)));
        grid = grid.child(card);
    }
    if let Picture::File(path) = &b.picture {
        let name = path.file_stem().map_or_else(|| "Your picture".to_owned(), |n| n.to_string_lossy().into_owned());
        let shown = path.clone();
        let card = card(s, "background-file", &name, path, true, t, k)
            .help(path.display().to_string())
            .on_mount(move |s: &mut State, _: &mut Tx| backdrop::want(s, &shown, None));
        grid = grid.child(card);
    } else if let Picture::Unsplash { name, .. } = &b.picture {
        let name = name.as_deref().unwrap_or("Unsplash picture");
        grid = grid.child(card(s, "background-unsplash", name, &b.picture_file(), true, t, k).help(name.to_owned()));
    }
    grid.child(
        col()
            .key("background-choose")
            .w(CARD_W)
            .h(THUMB_H + 38.0)
            .gap(8.0)
            .center()
            .radius(10.0)
            .border(1.0, t.line)
            .role("button")
            .label("Choose a picture")
            .help("Use a picture from your Mac")
            .focusable(true)
            .touch(t)
            .on_press(choose_file)
            .child(el().w(32.0).h(32.0).radius(16.0).center().fill(t.text.alpha(0.07)).child(rune::icon(&icons::PLUS, 16.0).color(t.dim)))
            .child(label("Your own", 12.5, 450.0, t.dim)),
    )
}

fn unsplash_link(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let busy = b.importing();
    let field = TextInput::new(&b.unsplash_link)
        .label("Unsplash link")
        .placeholder("https://unsplash.com/photos/…")
        .width(None)
        .spellcheck(false)
        .disabled(busy)
        .on_edit(|s: &mut State| &mut s.backdrop.unsplash_link)
        .on_change(|s: &mut State, _: &mut Tx| s.backdrop.unsplash_error = None)
        .on_submit(|s: &mut State, _: &mut Tx| backdrop::import_unsplash(s))
        .build(k)
        .key("background-unsplash-link");
    let name = TextInput::new(&b.unsplash_name)
        .label("Picture name (optional)")
        .placeholder("Unsplash picture")
        .width(None)
        .disabled(busy)
        .on_edit(|s: &mut State| &mut s.backdrop.unsplash_name)
        .on_submit(|s: &mut State, _: &mut Tx| backdrop::import_unsplash(s))
        .build(k)
        .key("background-unsplash-name");
    let button = Button::new(if busy { "Downloading…" } else { "Use picture" })
        .variant(ButtonVariant::Neutral)
        .disabled(busy || b.unsplash_link.text.trim().is_empty())
        .on_press(backdrop::import_unsplash)
        .build(k)
        .key("background-unsplash-use");
    let mut form = col()
        .key("background-unsplash-form")
        .w_full()
        .gap(6.0)
        .child(label("Unsplash link", 12.5, 550.0, t.text).a11y_hidden())
        .child(field)
        .child(label("Picture name (optional)", 12.5, 550.0, t.text).a11y_hidden())
        .child(row().w_full().gap(8.0).center_y().child(col().grow(1.0).shrink().child(name)).child(button));
    if let Some(error) = b.unsplash_error {
        form = form.child(label(error, 12.5, 450.0, t.failed));
    }
    form
}

fn choose_file(_: &mut State, tx: &mut Tx) {
    let options = FileDialogOptions { title: "Choose a background picture".into(), ..Default::default() }.filter("Pictures", PICTURES);
    tx.open_files(options, |s: &mut State, result, _| match result {
        Ok(Some(paths)) => {
            if let Some(path) = paths.into_iter().next() {
                backdrop::choose_picture(s, Picture::File(PathBuf::from(path)));
            }
        }
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

/// A picture in the grid: its thumbnail (or what keeps it from showing) and its name.
fn card(s: &State, key: &str, name: &str, thumb: &Path, on: bool, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let frame = el().w_full().h(THUMB_H).radius(6.0).clip_rounded(6.0).center().fill(t.text.alpha(0.06));
    let face = match b.image(thumb) {
        Some(img) => frame.pixels_fit(img.pixels(), SurfaceFit::Fill),
        None if b.failed(thumb) => frame.child(rune::icon(&icons::IMAGE, 18.0).color(t.faint)).help("Bento could not download this picture"),
        None => frame.child(Spinner::new().size(14.0).color(t.faint).build(k)),
    };
    let mut title = row()
        .w_full()
        .h(18.0)
        .px(2.0)
        .gap(6.0)
        .center_y()
        .child(label(name.to_owned(), 12.5, if on { 600.0 } else { 450.0 }, t.text).truncate().shrink())
        .child(spacer());
    if on && b.fetching(&b.picture_file()) {
        title = title.child(label("Downloading", 11.5, 450.0, t.faint));
    } else if on {
        title = title.child(rune::icon(&icons::CHECK, 12.0).color(t.brand));
    }
    col()
        .key(key.to_owned())
        .w(CARD_W)
        .gap(8.0)
        .padding(6.0)
        .radius(10.0)
        .border(if on { 2.0 } else { 1.0 }, if on { t.brand } else { t.line })
        .role("radio")
        .label(name.to_owned())
        .checked(on)
        .focusable(true)
        .touch(t)
        .child(face)
        .child(title)
}
