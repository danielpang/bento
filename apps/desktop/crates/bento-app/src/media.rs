//! Files in a conversation: the images and PDFs an agent saved, drawn where the transcript says
//! it saved them, and the files a person sent. Every conversation draws them through here, so
//! sessions, workstreams, card drawers and swarms show a file the same way.
//!
//! Agent bytes are untrusted: only raster images are decoded, into pixels. Anything else is a
//! chip that hands the file to the Mac's own app for it (Preview for a PDF).

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};

use bento_client::{Client, MediaFile};
use rune::{El, Image, ImageCache, Pixels, SurfaceFit, Tx, col, el, row};
use rune_kit::{IconButtonVariant, Kit};

use crate::icons;
use crate::pages::artifacts::Load;
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

/// The tallest an image is drawn in a conversation, in points. Its width is the conversation's.
const PREVIEW_H: f32 = 480.0;
/// The longest side a still is decoded to for the conversation, in pixels.
const PREVIEW_PX: f32 = 1800.0;
/// The longest side a still is decoded to over the window, in pixels.
const FULL_PX: f32 = 6016.0;

pub struct Loaded {
    bytes: Arc<[u8]>,
    image: Option<Picture>,
    /// The image at its own size, decoded once it is shown over the window.
    full: OnceLock<Picture>,
}

/// An image that decodes off the UI thread.
#[derive(Clone, Default)]
struct Picture(Arc<OnceLock<Option<Decoded>>>);

enum Decoded {
    /// A still's own pixels. Rune draws an `Image` this large some frames after it is asked to, and
    /// evicts it past a budget, on screen or not. Bare pixels are drawn in the frame they are in.
    Still(Pixels),
    Moving(Image),
}

impl Picture {
    /// Decodes a still to at most `px` on its longest side. `done` wakes the window.
    fn decode(cache: &Arc<ImageCache>, bytes: Arc<[u8]>, mime: &str, px: f32, done: impl FnOnce() + Send + 'static) -> Picture {
        let picture = Picture::default();
        let (into, cache) = (picture.0.clone(), cache.clone());
        let may_move = !matches!(mime, "image/png" | "image/jpeg");
        std::thread::spawn(move || {
            let _ = into.set(Self::read(&cache, bytes, may_move, px));
            done();
        });
        picture
    }

    fn read(cache: &ImageCache, bytes: Arc<[u8]>, may_move: bool, px: f32) -> Option<Decoded> {
        if may_move {
            let image = cache.load(bytes.clone());
            image.wait().ok()?;
            if image.is_animated() {
                return Some(Decoded::Moving(image));
            }
        }
        let image = cache.load_scaled(bytes, px, 1.0);
        image.wait().ok()?;
        let (w, h, rgba) = image.to_rgba()?;
        let pixels = Pixels::new();
        // Fills in once its smaller levels are built, and wakes the window through the cache.
        cache.rgba_into(&pixels, w, h, rgba);
        Some(Decoded::Still(pixels))
    }

    fn failed(&self) -> bool {
        matches!(self.0.get(), Some(None))
    }

    /// The pixels and their size, once there are any.
    fn shown(&self) -> Option<(&Pixels, u32, u32)> {
        let (pixels, w, h) = match self.0.get()?.as_ref()? {
            Decoded::Still(p) => (p, p.size().0, p.size().1),
            Decoded::Moving(i) => (i.pixels(), i.size()?[0], i.size()?[1]),
        };
        (w > 0 && h > 0).then_some((pixels, w, h))
    }
}

#[derive(Default)]
pub struct Media {
    cache: Option<Arc<ImageCache>>,
    files: HashMap<String, Load<Loaded>>,
    /// The image shown full size, over the window.
    pub zoomed: Option<MediaFile>,
    /// Files to hand to their app once their bytes arrive.
    opening: Vec<MediaFile>,
    /// Card pictures on screen that are being fetched again.
    refreshing: std::collections::HashSet<String>,
    /// When each file last failed to arrive.
    failed: HashMap<String, std::time::Instant>,
}

/// A file that failed is not asked for again sooner, however often its element mounts.
const RETRY_AFTER: std::time::Duration = std::time::Duration::from_secs(10);

pub enum Msg {
    Bytes { file: MediaFile, result: Result<Vec<u8>, bento_client::Error> },
    /// An image finished decoding; the frame it wakes redraws it.
    Decoded,
}

pub fn apply(s: &mut State, m: Msg) {
    let Msg::Bytes { file, result } = m else { return };
    // A picture already shown stays unless the file now holds something else.
    if s.media.refreshing.remove(&file.id)
        && let Some(Load::Ready(shown)) = s.media.files.get(&file.id)
        && result.as_ref().map_or(true, |bytes| bytes[..] == shown.bytes[..])
    {
        return;
    }
    let (bus, done) = (s.conn.bus.clone(), s.conn.bus.clone());
    let cache = s.media.cache.get_or_insert_with(|| Arc::new(ImageCache::new(Arc::new(move || bus.send(Msg::Decoded)))));
    let loaded = Load::from(result.map(|bytes| {
        let bytes: Arc<[u8]> = bytes.into();
        let image = file.is_image().then(|| Picture::decode(cache, bytes.clone(), &file.mime, PREVIEW_PX, move || done.send(Msg::Decoded)));
        Loaded { bytes, image, full: OnceLock::new() }
    }));
    match &loaded {
        Load::Failed { .. } => s.media.failed.insert(file.id.clone(), std::time::Instant::now()),
        _ => s.media.failed.remove(&file.id),
    };
    if let Some(at) = s.media.opening.iter().position(|f| f.id == file.id) {
        s.media.opening.remove(at);
        match &loaded {
            Load::Ready(l) => hand_off(s, &file, &l.bytes),
            Load::Failed { message, .. } => s.toast(format!("Could not open {}: {message}", file.name())),
            Load::Loading => {}
        }
    }
    s.media.files.insert(file.id.clone(), loaded);
}

/// A picture in a card's work that a view named. It is kept and shown like a saved artifact,
/// under an id no artifact has.
struct CardPicture<'a> {
    feature: &'a str,
    src: &'a str,
}

impl CardPicture<'_> {
    const MARK: &'static str = "card-picture\n";

    fn of(id: &str) -> Option<CardPicture<'_>> {
        let (feature, src) = id.strip_prefix(Self::MARK)?.split_once('\n')?;
        Some(CardPicture { feature, src })
    }
}

/// The file for the picture at `src` in the work of the card `feature`. None unless `src` is
/// named as a picture, since the name is what the system goes by when it is opened.
pub fn card_picture(feature: &str, src: &str) -> Option<MediaFile> {
    let src = src.trim();
    let mime = match src.rsplit_once('.')?.1.to_ascii_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => return None,
    };
    let fits = !src.contains('\n') && !feature.contains('\n');
    fits.then(|| MediaFile { id: format!("{}{feature}\n{src}", CardPicture::MARK), path: src.to_owned(), kind: "image".into(), mime: mime.into() })
}

/// How far a picture has come, as a view's part can keep it while it is drawn.
#[derive(Clone)]
pub struct Seen(Came);

#[derive(Clone)]
enum Came {
    Waiting,
    Drawn(Picture),
    Missing,
}

impl Seen {
    /// It could not be fetched or is not a picture.
    pub fn missing(&self) -> bool {
        matches!(self.0, Came::Missing)
    }
}

pub fn seen(s: &State, file: &MediaFile) -> Seen {
    Seen(match s.media.files.get(&file.id) {
        Some(Load::Ready(Loaded { image: Some(image), .. })) if !image.failed() => Came::Drawn(image.clone()),
        Some(Load::Failed { .. } | Load::Ready(_)) => Came::Missing,
        _ => Came::Waiting,
    })
}

/// `el` asks for `file` whenever it comes on screen.
pub fn asking(el: El, file: &MediaFile) -> El {
    let wanted = file.clone();
    el.on_mount(move |s: &mut State, tx: &mut Tx| {
        s.enter_window(tx);
        request(s, &wanted)
    })
}

/// One picture in a conversation: a placeholder until it arrives, and a press shows it over
/// the window.
pub fn picture(file: &MediaFile, seen: &Seen, key: &str, alt: Option<&str>, t: &Tokens) -> El {
    let shown = match &seen.0 {
        Came::Drawn(image) => thumbnail(image, key, t),
        Came::Waiting | Came::Missing => placeholder(key, t),
    };
    let zoomed = file.clone();
    asking(shown, file)
        .role("button")
        .label(alt.map_or_else(|| format!("Show {}", file.name()), |alt| format!("Show {}: {alt}", file.name())))
        .help(alt.unwrap_or(file.name()).to_owned())
        .focusable(true)
        .pressable(t)
        .on_press(move |s: &mut State| s.media.zoomed = Some(zoomed.clone()))
}

/// Fetches a file. A saved artifact never changes, so it is fetched once. A card's picture is
/// a file an agent can write again, so it is fetched again each time it comes on screen, and
/// so is anything that failed.
fn request(s: &mut State, file: &MediaFile) {
    let shown = match s.media.files.get(&file.id) {
        Some(Load::Loading) => return,
        Some(Load::Ready(_)) if CardPicture::of(&file.id).is_none() || s.media.refreshing.contains(&file.id) => return,
        Some(Load::Ready(_)) => true,
        Some(Load::Failed { .. }) if s.media.failed.get(&file.id).is_some_and(|at| at.elapsed() < RETRY_AFTER) => return,
        _ => false,
    };
    let f = file.clone();
    let id = f.id.clone();
    let fetch = move |c: Client| match CardPicture::of(&id) {
        Some(picture) => c.feature_image(picture.feature, picture.src),
        None => c.artifact_content(&id),
    };
    if !s.conn.spawn(move |c: Client| Msg::Bytes { result: fetch(c), file: f }) {
        return;
    }
    if shown {
        s.media.refreshing.insert(file.id.clone());
    } else {
        s.media.files.insert(file.id.clone(), Load::Loading);
    }
}

/// Opens a file in the app the Mac uses for it, fetching it first if need be.
fn open(s: &mut State, file: &MediaFile) {
    if let Some(Load::Ready(l)) = s.media.files.get(&file.id) {
        let bytes = l.bytes.clone();
        hand_off(s, file, &bytes);
        return;
    }
    if !s.media.opening.iter().any(|f| f.id == file.id) {
        s.media.opening.push(file.clone());
    }
    s.media.files.remove(&file.id);
    request(s, file);
}

/// Writes the bytes to a private temporary folder and asks the system to open them.
fn hand_off(s: &mut State, file: &MediaFile, bytes: &[u8]) {
    let safe: String = file.name().chars().map(|c| if c.is_alphanumeric() || matches!(c, '.' | '-' | '_') { c } else { '_' }).collect();
    let dir = std::env::temp_dir().join("bento-files").join(file.id.chars().filter(char::is_ascii_alphanumeric).collect::<String>());
    let path = dir.join(if safe.trim_matches('.').is_empty() { "file".to_owned() } else { safe });
    let opened = std::fs::create_dir_all(&dir)
        .and_then(|()| std::fs::write(&path, bytes))
        .and_then(|()| std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(&path).spawn().map(drop));
    if let Err(e) = opened {
        s.toast(format!("Could not open {}: {e}", file.name()));
    }
}

/// Shows one of `feature`'s artifacts from a list: an image over the window, a page or document
/// in the browser's reader, a theme on its card, anything else in its Mac app.
pub fn show_artifact(s: &mut State, feature: &str, a: &bento_client::RunArtifact, tx: &mut Tx) {
    let file = MediaFile { id: a.id.clone(), path: a.path.clone(), kind: a.kind.clone(), mime: a.mime.clone() };
    if file.is_image() {
        request(s, &file);
        s.media.zoomed = Some(file);
    } else if matches!(a.kind.as_str(), "markdown" | "mermaid" | "html") {
        let Some(url) = s.conn.client.as_ref().map(|c| c.artifact_preview_url(&a.id)) else { return };
        crate::browser::open_link(s, tx, &url);
    } else if a.kind == "theme" {
        crate::pages::artifacts::reveal(s, feature, &a.id);
    } else {
        open(s, &file);
    }
}

/// The glyph for a file by its MIME type.
pub fn glyph(mime: &str) -> &'static rune::Icon {
    if mime.starts_with("image/") {
        &icons::IMAGE
    } else if mime.starts_with("audio/") {
        &icons::AUDIO
    } else if mime == "application/pdf" {
        &icons::PDF
    } else {
        &icons::ARTIFACTS
    }
}

/// A file as a chip: its glyph and name, then whatever the caller adds (a size, a remove key).
pub fn chip(key: impl rune::IntoMemoKey, mime: &str, name: &str, t: &Tokens) -> El {
    row()
        .key(key)
        .h(30.0)
        .pl(8.0)
        .pr(8.0)
        .gap(6.0)
        .center_y()
        .radius(8.0)
        .fill(t.raised)
        .border(1.0, t.line)
        .max_w(240.0)
        .child(rune::icon(glyph(mime), 14.0).color(t.dim))
        .child(label(name.to_owned(), 12.5, 500.0, t.text).truncate().shrink().min_w(0.0))
}

/// The files a run saved, in its transcript: images as thumbnails that open full size, the rest
/// as chips that open in their app. A theme opens on its card, under `feature`.
pub fn strip(s: &State, files: &[MediaFile], feature: Option<&str>, key: &str, t: &Tokens) -> El {
    let mut images = col().w_full().gap(8.0).items_start();
    let mut chips = row().w_full().gap(8.0).flex_wrap().items_start();
    for (i, f) in files.iter().enumerate() {
        let k = format!("{key}-{i}");
        let loaded = s.media.files.get(&f.id);
        let shown = match loaded {
            Some(Load::Ready(Loaded { image: Some(img), .. })) if !img.failed() => Some(thumbnail(img, &k, t)),
            Some(Load::Failed { .. }) | Some(Load::Ready(_)) => None,
            _ if f.is_image() => Some(placeholder(&k, t)),
            _ => None,
        };
        let file = f.clone();
        let is_preview = shown.is_some();
        let offered = feature.filter(|_| f.kind == "theme").map(str::to_owned);
        let el = match shown {
            None if offered.is_some() => chip(k, &f.mime, f.name(), t)
                .role("button")
                .label(format!("Show {}", f.name()))
                .help("Show the theme")
                .focusable(true)
                .touch(t)
                .on_press(move |s: &mut State| crate::pages::artifacts::reveal(s, offered.as_deref().unwrap_or_default(), &file.id)),
            Some(thumb) => thumb
                .role("button")
                .label(format!("Show {}", f.name()))
                .help(f.name().to_owned())
                .focusable(true)
                .pressable(t)
                .on_press(move |s: &mut State| s.media.zoomed = Some(file.clone())),
            None => chip(k, &f.mime, f.name(), t)
                .role("button")
                .label(format!("Open {}", f.name()))
                .help("Open in its app")
                .focusable(true)
                .touch(t)
                .on_press(move |s: &mut State| open(s, &file)),
        };
        let wanted = f.clone();
        let el = if wanted.is_image() { el.on_mount(move |s: &mut State, tx: &mut Tx| {
            s.enter_window(tx);
            request(s, &wanted)
        }) } else { el };
        if is_preview {
            images = images.child(el);
        } else {
            chips = chips.child(el);
        }
    }
    col().key(key.to_owned()).w_full().gap(8.0).child(images).child(chips)
}

fn fit(w: u32, h: u32, max_w: f32, max_h: f32) -> (f32, f32) {
    let (w, h) = (w.max(1) as f32, h.max(1) as f32);
    let scale = (max_w / w).min(max_h / h).min(1.0);
    (w * scale, h * scale)
}

fn thumbnail(img: &Picture, key: &str, t: &Tokens) -> El {
    let Some((pixels, w, h)) = img.shown() else { return placeholder(key, t) };
    // Never drawn past its own size, so a small image stays sharp.
    let (_, max_h) = fit(w, h, w as f32, PREVIEW_H);
    el().key(key.to_owned())
        .w_full()
        .max_w(w as f32)
        .max_h(max_h)
        .aspect_fit(w as f32 / h as f32)
        .radius(8.0)
        .border(1.0, t.line)
        .pixels_fit(pixels, SurfaceFit::Fill)
}

fn placeholder(key: &str, t: &Tokens) -> El {
    col()
        .key(key.to_owned())
        .w(160.0)
        .h(110.0)
        .radius(8.0)
        .fill(t.raised)
        .border(1.0, t.line)
        .center()
        .child(rune::icon(&icons::IMAGE, 18.0).color(t.faint))
}

/// The zoomed image over the window, with a key to open it in Preview.
pub fn lightbox(s: &State, k: &Kit, layer: &mut Vec<El>) {
    let Some(file) = &s.media.zoomed else { return };
    let Some(Load::Ready(Loaded { image: Some(preview), bytes, full })) = s.media.files.get(&file.id) else { return };
    let full = s.media.cache.as_ref().filter(|_| !bytes.is_empty()).map(|c| {
        full.get_or_init(|| {
            let bus = s.conn.bus.clone();
            Picture::decode(c, bytes.clone(), &file.mime, FULL_PX, move || bus.send(Msg::Decoded))
        })
    });
    let Some((pixels, w, h)) = full.and_then(Picture::shown).or_else(|| preview.shown()) else { return };
    let max_w = (s.window_w - 160.0).clamp(320.0, 1400.0);
    let (iw, ih) = fit(w, h, max_w - 48.0, 640.0);
    let opened = file.clone();
    let open_key = icons::button(&icons::OPEN, "Open in Preview")
        .variant(IconButtonVariant::Neutral)
        .on_press(move |s: &mut State| open(s, &opened))
        .build(k)
        .key("media-zoom-open");
    let body = col()
        .w_full()
        .gap(10.0)
        .items_center()
        .child(el().key("media-zoom-image").w(iw).h(ih).radius(6.0).pixels_fit(pixels, SurfaceFit::Fill))
        .child(row().w_full().justify_end().child(open_key));
    rune_kit::Dialog::new("media-zoom", file.name().to_owned())
        .width(iw + 48.0)
        .fit()
        .open(true)
        .click_outside(true)
        .on_close(|s: &mut State| {
            // The full size copy is large, and only this shows it.
            if let Some(file) = s.media.zoomed.take() && let Some(Load::Ready(l)) = s.media.files.get_mut(&file.id) {
                l.full = OnceLock::new();
            }
        })
        .child(body)
        .build(k, layer);
}

/// What a person's message says, and the names of the files it carried. The server writes the
/// files under the words (`withAttachedFiles`), each as a quoted workspace path.
pub fn split_attached(text: &str) -> (&str, Vec<String>) {
    let Some((words, list)) = text.split_once(ATTACHED_HEAD) else { return (text, Vec::new()) };
    let names = list
        .lines()
        .filter_map(|line| serde_json::from_str::<String>(line.trim()).ok())
        .map(|path| {
            let base = path.rsplit('/').next().unwrap_or(&path);
            // The server numbers each file ("2-plan.pdf") to keep two of one name apart.
            base.split_once('-').filter(|(n, _)| !n.is_empty() && n.chars().all(|c| c.is_ascii_digit())).map_or(base, |(_, rest)| rest).to_owned()
        })
        .collect();
    (if words == NO_WORDS { "" } else { words }, names)
}

/// The line the app draws for a message it is sending, in the shape the server's copy will have.
pub fn with_attached(text: &str, names: &[&str]) -> String {
    if names.is_empty() {
        return text.to_owned();
    }
    let list: Vec<String> = names.iter().enumerate().map(|(i, n)| serde_json::to_string(&format!("{}-{n}", i + 1)).unwrap_or_default()).collect();
    format!("{}{ATTACHED_HEAD}{}", if text.is_empty() { NO_WORDS } else { text }, list.join("\n"))
}

const ATTACHED_HEAD: &str = "\n\nAttached files in your workspace (use your file or image-reading tools to inspect them):\n";
const NO_WORDS: &str = "Please review the attached files.";

/// The files under a person's message, as chips.
pub fn sent_files(names: &[String], key: &str, t: &Tokens) -> El {
    names.iter().enumerate().fold(row().key(key.to_owned()).gap(6.0).flex_wrap().justify_end(), |r, (i, n)| {
        r.child(chip(format!("{key}-{i}"), crate::attach::mime_of(std::path::Path::new(n)), n, t))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_still_becomes_pixels_and_a_broken_image_says_so() {
        let cache = Arc::new(ImageCache::new(Arc::new(|| {})));
        let read = |bytes: Vec<u8>, mime: &str| {
            let (tx, rx) = std::sync::mpsc::channel();
            let p = Picture::decode(&cache, bytes.into(), mime, 300.0, move || tx.send(()).unwrap());
            rx.recv().unwrap();
            p
        };
        let png = Pixels::from_rgba(600, 400, vec![90; 600 * 400 * 4]).to_png().unwrap();
        for mime in ["image/png", "image/webp"] {
            let p = read(png.clone(), mime);
            let Some(Some(Decoded::Still(pixels))) = p.0.get() else { panic!("not a still") };
            crate::backdrop::fixtures::wait(pixels);
            assert_eq!(p.shown().map(|(_, w, h)| (w, h)), Some((300, 200)));
        }
        assert!(read(b"not an image".to_vec(), "image/png").failed());
    }

    #[test]
    fn a_message_and_its_files_come_apart() {
        let server = "Fix the header\n\nAttached files in your workspace (use your file or image-reading tools to inspect them):\n\"/w/.bento-input-1/1-shot.png\"\n\"/w/.bento-input-1/2-spec v2.pdf\"";
        assert_eq!(split_attached(server), ("Fix the header", vec!["shot.png".to_owned(), "spec v2.pdf".to_owned()]));
        assert_eq!(split_attached("Just words"), ("Just words", vec![]));
        let sent = with_attached("", &["shot.png"]);
        assert_eq!(split_attached(&sent), ("", vec!["shot.png".to_owned()]));
        assert_eq!(with_attached("hi", &[]), "hi");
    }

    #[test]
    fn only_a_file_named_as_a_picture_is_fetched_as_one() {
        for src in ["docs/shot.png", "a/b.JPG", " shot.webp ", "x.gif", "x.jpeg"] {
            let file = card_picture("f", src).expect(src);
            let from = CardPicture::of(&file.id).expect("a card's picture");
            assert_eq!((from.feature, from.src, file.is_image()), ("f", src.trim(), true));
        }
        // The system opens a file by its name, so a script named as one is never a picture.
        for src in ["run.command", "page.svg", "notes", "shot.png\nx", "a.png.sh"] {
            assert!(card_picture("f", src).is_none(), "{src}");
        }
        assert!(CardPicture::of("a-saved-artifact").is_none());
    }

    #[test]
    fn a_thumbnail_keeps_its_shape_and_never_grows() {
        assert_eq!(fit(640, 440, 320.0, 220.0), (320.0, 220.0));
        assert_eq!(fit(100, 50, 320.0, 220.0), (100.0, 50.0));
        assert_eq!(fit(1000, 2000, 320.0, 220.0), (110.0, 220.0));
        assert_eq!(fit(1000, 2000, 1000.0, PREVIEW_H), (240.0, 480.0));
    }
}

/// Scene fixtures: files already fetched, so a headless frame draws them.
pub mod scenes {
    use super::*;

    /// A saved image, drawn as a small mock of a window, already loaded.
    pub fn image(s: &mut State, id: &str, name: &str) -> MediaFile {
        let (w, h) = (960u32, 600u32);
        let mut px = vec![0u8; (w * h * 4) as usize];
        let fill = |px: &mut [u8], x0: u32, y0: u32, x1: u32, y1: u32, c: [u8; 3]| {
            for y in y0..y1.min(h) {
                for x in x0..x1.min(w) {
                    let i = ((y * w + x) * 4) as usize;
                    px[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
                }
            }
        };
        fill(&mut px, 0, 0, w, h, [24, 24, 27]);
        fill(&mut px, 0, 0, w, 44, [33, 33, 37]);
        fill(&mut px, 0, 44, 200, h, [29, 29, 33]);
        for (i, y) in [72u32, 112, 152, 192].iter().enumerate() {
            fill(&mut px, 20, *y, if i == 0 { 180 } else { 150 }, y + 22, if i == 0 { [58, 48, 42] } else { [44, 44, 49] });
        }
        fill(&mut px, 236, 76, 560, 96, [230, 230, 233]);
        fill(&mut px, 236, 108, 460, 120, [120, 120, 128]);
        for (col_x, accent) in [(236u32, [235, 120, 52]), (476, [92, 140, 235]), (716, [120, 190, 120])] {
            fill(&mut px, col_x, 150, col_x + 220, 560, [33, 33, 38]);
            fill(&mut px, col_x, 150, col_x + 220, 154, accent);
            for row_y in [176u32, 266, 356] {
                fill(&mut px, col_x + 14, row_y, col_x + 206, row_y + 74, [44, 44, 50]);
                fill(&mut px, col_x + 26, row_y + 16, col_x + 160, row_y + 26, [200, 200, 205]);
                fill(&mut px, col_x + 26, row_y + 38, col_x + 120, row_y + 46, [110, 110, 118]);
            }
        }
        let image = Picture::default();
        let _ = image.0.set(Some(Decoded::Still(Pixels::from_rgba(w, h, px))));
        s.media.files.insert(id.to_owned(), Load::Ready(Loaded { bytes: Arc::from(Vec::new()), image: Some(image), full: OnceLock::new() }));
        MediaFile { id: id.to_owned(), path: format!("artifacts/{name}"), kind: "image".into(), mime: "image/png".into() }
    }

    /// A picture in a card's work that a view names, already loaded.
    pub fn card_image(s: &mut State, feature: &str, src: &str) {
        if let Some(file) = card_picture(feature, src) {
            image(s, &file.id, file.name());
        }
    }

    pub fn pdf(id: &str, name: &str) -> MediaFile {
        MediaFile { id: id.to_owned(), path: format!("artifacts/{name}"), kind: "file".into(), mime: "application/pdf".into() }
    }

    /// The events of a turn that sent a mockup and a brief, and got a screenshot and a PDF back.
    pub fn turn(s: &mut State) -> Vec<bento_client::AgentEvent> {
        use bento_client::{AgentEvent, MessageRole, ToolPhase};
        let shot = image(s, "shot", "board-header.png");
        let tool = |name: &str| AgentEvent::Tool { name: name.into(), phase: ToolPhase::Start, detail: None, raw: None };
        vec![
            AgentEvent::Message { role: MessageRole::User, text: with_attached("Make the board header match this mockup.", &["header-mockup.png", "brief.pdf"]) },
            tool("Read"),
            tool("Edit"),
            tool("Bash"),
            AgentEvent::Message { role: MessageRole::Assistant, text: "The header now uses the mockup's spacing and the lane accents. Here is a screenshot of the board, and the notes for review.".into() },
            AgentEvent::Media { text: "Kept 2 artifacts from this run.".into(), files: vec![shot, pdf("notes", "review-notes.pdf")] },
        ]
    }
}
