//! Appearance's Background panel: Bento's color, Liquid Glass, or a picture behind the panes.

use std::path::Path;

use rune::{El, FileDialogOptions, SurfaceFit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Kit, SegmentedControl, Slider, Spinner, TextInput};

use super::{note, panel, title_row};
use crate::backdrop::{self, ART, Kind, Picture};
use crate::icons;
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

const KINDS: [(Kind, &str, &rune::Icon); 4] =
    [(Kind::Scene, "Animated", &icons::SCENE), (Kind::Solid, "Solid", &icons::SOLID), (Kind::Glass, "Glass", &icons::GLASS), (Kind::Image, "Picture", &icons::IMAGE)];

/// The backgrounds on offer: Animated only under a theme that has a moving background.
fn kinds(animated: bool) -> &'static [(Kind, &'static str, &'static rune::Icon)] {
    if animated { &KINDS } else { &KINDS[1..] }
}

/// A picture card's size: four to a row in the settings column.
const CARD_W: f32 = 136.0;
const THUMB_H: f32 = 84.0;

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let animated = crate::theme::catalog::find_scene(&s.settings.theme).is_some();
    let offered = kinds(animated);
    // Left on Animated under a theme with nothing to animate, the window shows the theme's solid color.
    let shown = if b.kind == Kind::Scene && !animated { Kind::Solid } else { b.kind };
    let at = offered.iter().position(|(kind, ..)| *kind == shown);
    let labels: Vec<&str> = offered.iter().map(|(_, name, _)| *name).collect();
    let mut kinds = SegmentedControl::new(&labels, at).label("Background").fit();
    for (i, (_, _, glyph)) in offered.iter().enumerate() {
        kinds = kinds.icon(i, glyph);
    }
    let kinds = kinds.on_pick(move |s: &mut State, i, _: &mut Tx| backdrop::choose_kind(s, offered[i].0)).build(k).key("background-kind");
    let about = match shown {
        Kind::Scene => "Your theme's own moving background. It rests while Bento is behind another window, in Low Power Mode, and when Reduce Motion is on.",
        Kind::Solid => "Your theme's own colors, solid.",
        Kind::Glass => "Liquid Glass across the whole window, with your desktop and the windows behind Bento showing through.",
        Kind::Image => "Pick a preset, add pictures from your Mac, or paste an Unsplash link. Added pictures stay here so you can switch back anytime.",
    };
    let mut p = panel("appearance-background", t).child(title_row("Background", Some(kinds), t)).child(note(about, t));
    if shown != Kind::Solid {
        p = p.child(tint_row(s, t, k));
    }
    if shown == Kind::Scene {
        p = p.child(fps_row(s, t, k));
    }
    if shown == Kind::Image {
        p = p.child(pictures(s, t, k));
        if let Some(picture) = b.selected_local() {
            p = p.child(rename_photo(s, &picture.name, t, k));
        }
        p = p.child(unsplash_link(s, t, k));
    }
    p
}

/// How much of the theme's color covers the glass or the picture.
fn tint_row(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let name = "Opacity";
    let help = match b.kind {
        Kind::Glass => "How much of your theme's color covers the glass. Lower shows more of your desktop.",
        Kind::Scene => "How much of your theme's color covers the moving background. Higher keeps text easier to read.",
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
        .child(label(name, 12.5, 450.0, t.text).w(84.0))
        .child(slider)
        .child(spacer())
        .child(label(percent, 12.5, 450.0, t.dim).w(40.0).a11y_hidden())
}

/// How often the moving background draws.
fn fps_row(s: &State, t: &Tokens, k: &Kit) -> El {
    let fps = s.backdrop.fps;
    let labels: Vec<String> = backdrop::FPS.iter().map(|f| f.to_string()).collect();
    let labels: Vec<&str> = labels.iter().map(String::as_str).collect();
    let pick = SegmentedControl::new(&labels, backdrop::FPS.iter().position(|f| *f == fps))
        .label("Frames a second")
        .fit()
        .on_pick(|s: &mut State, i, _: &mut Tx| backdrop::choose_fps(s, backdrop::FPS[i]))
        .build(k)
        .key("background-fps");
    let pending = fps != backdrop::launch_fps();
    row()
        .key("background-fps-row")
        .w_full()
        .gap(12.0)
        .center_y()
        .help("Frames a second for the moving background and other idle motion. 30 is easier on your battery. Typing and scrolling always run at full speed.".to_owned())
        .child(label("Smoothness", 12.5, 450.0, t.text).w(84.0))
        .child(pick)
        .child(label(if pending { "Applies the next time you open Bento." } else { "frames a second" }, 12.5, 450.0, t.dim))
}

fn pictures(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let mut grid = row().key("background-pictures").w_full().gap(12.0).flex_wrap().role("radiogroup").label("Picture");
    for art in ART {
        let on = b.picture == Picture::Art(art.id);
        let id = art.id;
        let card = card(s, &format!("background-art-{id}"), art.name, Thumbnail::File(&backdrop::art_file(art, true)), on, t, k)
            .help(if art.bundled.is_some() { art.name.to_owned() } else { format!("{} on Unsplash (unsplash.com/{})", art.name, art.page) })
            .on_mount(move |s: &mut State, tx: &mut Tx| {
                s.enter_window(tx);
                if let Some(art) = backdrop::find(id) {
                    backdrop::want_art(s, art, true);
                }
            })
            .on_press(move |s: &mut State| backdrop::choose_picture(s, Picture::Art(id)));
        grid = grid.child(card);
    }
    for (i, picture) in b.local_pictures.iter().enumerate() {
        let pick = Picture::File(picture.path.clone());
        grid = grid.child(saved_picture(s, &format!("background-file-{i}"), &picture.name, picture.path.clone(), pick, t, k));
    }
    for picture in &b.unsplash_pictures {
        let id = &picture.id;
        let pick = Picture::Unsplash(id.clone());
        grid = grid.child(saved_picture(s, &format!("background-unsplash-{id}"), &picture.name, backdrop::unsplash_file(id), pick, t, k));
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
            .label("Add photos")
            .help("Choose one or more photos from your Mac")
            .focusable(true)
            .touch(t)
            .on_press(choose_file)
            .child(el().w(32.0).h(32.0).radius(16.0).center().fill(t.text.alpha(0.07)).child(rune::icon(&icons::PLUS, 16.0).color(t.dim)))
            .child(label(if b.importing_local { "Adding…" } else { "Add photos" }, 12.5, 450.0, t.dim)),
    )
}

fn saved_picture(s: &State, key: &str, name: &str, path: std::path::PathBuf, pick: Picture, t: &Tokens, k: &Kit) -> El {
    card(s, key, name, Thumbnail::Saved(&path), s.backdrop.picture == pick, t, k)
        .help(name.to_owned())
        .on_mount(move |s: &mut State, tx: &mut Tx| {
            s.enter_window(tx);
            backdrop::want_thumbnail(s, &path)
        })
        .on_press(move |s: &mut State| backdrop::choose_picture(s, pick.clone()))
}

fn rename_photo(s: &State, current_name: &str, t: &Tokens, k: &Kit) -> El {
    let name = TextInput::new(&s.backdrop.local_name)
        .label("Rename selected photo")
        .placeholder(current_name)
        .width(None)
        .on_edit(|s: &mut State| &mut s.backdrop.local_name)
        .on_submit(|s: &mut State, _: &mut Tx| backdrop::rename_local(s))
        .build(k)
        .key("background-local-name");
    let button = Button::new("Save name")
        .variant(ButtonVariant::Neutral)
        .disabled(s.backdrop.local_name.text.trim().is_empty())
        .on_press(backdrop::rename_local)
        .build(k)
        .key("background-local-rename");
    col().key("background-rename-photo").w_full().gap(6.0)
        .child(label("Rename selected photo", 12.5, 550.0, t.text).a11y_hidden())
        .child(row().w_full().gap(8.0).center_y().child(col().grow(1.0).shrink().child(name)).child(button))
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
        .placeholder(backdrop::UNSPLASH_NAME)
        .width(None)
        .disabled(busy)
        .on_edit(|s: &mut State| &mut s.backdrop.unsplash_name)
        .on_submit(|s: &mut State, _: &mut Tx| backdrop::import_unsplash(s))
        .build(k)
        .key("background-unsplash-name");
    let button = Button::new(if busy && !b.importing_local { "Downloading…" } else { "Use picture" })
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

fn choose_file(s: &mut State, tx: &mut Tx) {
    if s.backdrop.importing() {
        return;
    }
    let options = FileDialogOptions { title: "Add background photos".into(), ..Default::default() }.filter("Pictures", backdrop::local::EXTENSIONS);
    tx.open_files(options, |s: &mut State, result, _| match result {
        Ok(Some(paths)) => backdrop::import_local(s, paths),
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

enum Thumbnail<'a> {
    File(&'a Path),
    Saved(&'a Path),
}

fn card(s: &State, key: &str, name: &str, thumb: Thumbnail<'_>, on: bool, t: &Tokens, k: &Kit) -> El {
    let b = &s.backdrop;
    let (image, failed) = match thumb {
        Thumbnail::File(path) => (b.image(path), b.failed(path)),
        Thumbnail::Saved(path) => b.thumbnail(path),
    };
    let frame = el().w_full().h(THUMB_H).radius(6.0).clip_rounded(6.0).center().fill(t.text.alpha(0.06));
    let face = match image {
        Some(img) => frame.pixels_fit(img.pixels(), SurfaceFit::Fill),
        None if failed => frame.child(rune::icon(&icons::IMAGE, 18.0).color(t.faint)).help("Bento could not load this picture"),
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
