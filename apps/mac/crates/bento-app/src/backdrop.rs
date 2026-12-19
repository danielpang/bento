//! What the window shows behind everything: Bento's own color, Liquid Glass over the desktop, or
//! a picture. The frame and the panes take the theme's color at the chosen opacity over it.
//!
//! Unsplash pictures are downloaded into `mac-app/backgrounds` and reused from disk.

mod unsplash;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rune::{Color, El, ImageCache, ImageFilter, MaterialParams, SurfaceFit, SystemMaterial, TextEdit, el};

use crate::data;
use crate::state::State;
use crate::theme::Tokens;

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Kind {
    #[default]
    Solid,
    Glass,
    Image,
}

pub struct Art {
    pub id: &'static str,
    pub name: &'static str,
    /// The picture's path on `images.unsplash.com`.
    photo: &'static str,
    /// Its page on unsplash.com, after `/illustrations/` or `/photos/`.
    pub page: &'static str,
}

pub const ART: &[Art] = &[
    Art { id: "sunset", name: "Low sun", photo: "vector-1781768177994-51791ce7e9f1", page: "illustrations/pixel-art-landscape-with-low-sun-vlhTe4FKKyA" },
    Art { id: "forest", name: "Pink forest", photo: "vector-1777393500711-d582236df4bc", page: "illustrations/forest-with-dark-trees-and-pink-foliage-RqK9eJ_YCWk" },
    Art { id: "clouds", name: "Clouds", photo: "vector-1763449576708-00622c19a854", page: "illustrations/pink-pixel-art-clouds-on-grid-oT639KoYTKM" },
    Art { id: "waves", name: "Waves", photo: "vector-1753790541118-9636eafd17ce", page: "illustrations/repeating-pattern-of-blue-pixelated-waves-9km4MLt9xZM" },
    Art { id: "confetti", name: "Confetti", photo: "vector-1765956990591-a8817f69c8d4", page: "illustrations/colorful-pixelated-shapes-on-dark-background-VFD7Njx03Ss" },
    Art { id: "glitch", name: "Glitch city", photo: "photo-1765445774015-da30988cd25f", page: "photos/glitchy-abstract-cityscape-with-vibrant-colors-0RRmG9HvbzE" },
];

/// The picture behind the window: a preset, an Unsplash image ID, or a local file.
#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Picture {
    Art(&'static str),
    Unsplash(String),
    File(PathBuf),
}

impl Default for Picture {
    fn default() -> Self {
        Picture::Art(ART[0].id)
    }
}

/// How much of the theme's color covers the glass or the picture, 0 to 1.
pub const GLASS_TINT: f32 = 0.6;
pub const IMAGE_TINT: f32 = 0.7;

pub struct Backdrop {
    pub kind: Kind,
    pub glass_tint: f32,
    pub image_tint: f32,
    pub picture: Picture,
    pub unsplash_link: TextEdit,
    pub unsplash_error: Option<&'static str>,
    pending_import: Option<Arc<()>>,
    cache: Option<Arc<ImageCache>>,
    /// Decoded pictures and thumbnails, by file path.
    images: HashMap<PathBuf, rune::Image>,
    /// Downloads under way, by file path.
    fetching: HashSet<PathBuf>,
    /// Downloads that failed, so a picker that mounts again does not ask forever.
    failed: HashSet<PathBuf>,
}

impl Default for Backdrop {
    fn default() -> Self {
        Backdrop {
            kind: Kind::Solid,
            glass_tint: GLASS_TINT,
            image_tint: IMAGE_TINT,
            picture: Picture::default(),
            unsplash_link: TextEdit::new(""),
            unsplash_error: None,
            pending_import: None,
            cache: None,
            images: HashMap::new(),
            fetching: HashSet::new(),
            failed: HashSet::new(),
        }
    }
}

pub enum Msg {
    Fetched { path: PathBuf, result: Result<(), String> },
    Imported { request: Arc<()>, result: Result<(String, rune::Image), &'static str> },
}

/// Where a picture or its thumbnail is kept once downloaded.
pub fn art_file(art: &Art, thumb: bool) -> PathBuf {
    folder().join(if thumb { format!("{}-thumb.jpg", art.id) } else { format!("{}.jpg", art.id) })
}

fn folder() -> PathBuf {
    data::data_dir().join("mac-app").join("backgrounds")
}

fn imports_folder() -> PathBuf {
    folder().join("unsplash")
}

fn image_cache(s: &mut State) -> &Arc<ImageCache> {
    let bus = s.conn.bus.clone();
    s.backdrop.cache.get_or_insert_with(|| Arc::new(ImageCache::new(Arc::new(move || bus.send(crate::media::Msg::Decoded)))))
}

fn settings_file() -> PathBuf {
    data::data_dir().join("mac-app").join("background.json")
}

fn url(art: &Art, thumb: bool) -> String {
    let width = if thumb { 480 } else { 2560 };
    format!("https://images.unsplash.com/{}?w={width}&fm=jpg&q=80", art.photo)
}

pub fn find(id: &str) -> Option<&'static Art> {
    ART.iter().find(|a| a.id == id)
}

impl Backdrop {
    pub fn tint(&self) -> f32 {
        match self.kind {
            Kind::Solid => 1.0,
            Kind::Glass => self.glass_tint,
            Kind::Image => self.image_tint,
        }
    }

    /// The decoded image at `path`, if it is on disk and decoded.
    pub fn image(&self, path: &Path) -> Option<&rune::Image> {
        self.images.get(path).filter(|i| i.size().is_some())
    }

    pub fn fetching(&self, path: &Path) -> bool {
        self.fetching.contains(path)
    }

    pub fn failed(&self, path: &Path) -> bool {
        self.failed.contains(path)
    }

    pub fn importing(&self) -> bool {
        self.pending_import.is_some()
    }

    /// The file the window draws in image mode.
    pub fn picture_file(&self) -> PathBuf {
        match &self.picture {
            Picture::Art(id) => art_file(find(id).unwrap_or(&ART[0]), false),
            Picture::Unsplash(id) => unsplash::file(&imports_folder(), id),
            Picture::File(p) => p.clone(),
        }
    }
}

/// Starts decoding `path` if it is on disk, and downloads it from `url` first if not.
pub fn want(s: &mut State, path: &Path, url: Option<String>) {
    let b = &mut s.backdrop;
    if b.images.contains_key(path) || b.fetching.contains(path) || b.failed.contains(path) {
        return;
    }
    if path.exists() {
        let image = match std::fs::read(path) {
            Ok(bytes) => image_cache(s).load(bytes),
            Err(e) => {
                b.failed.insert(path.to_owned());
                s.toast(format!("Could not read {}: {e}", path.display()));
                return;
            }
        };
        s.backdrop.images.insert(path.to_owned(), image);
        return;
    }
    let Some(url) = url else {
        b.failed.insert(path.to_owned());
        return;
    };
    b.fetching.insert(path.to_owned());
    let bus = s.conn.bus.clone();
    let to = path.to_owned();
    std::thread::spawn(move || {
        let result = download(&url, &to);
        bus.send(Msg::Fetched { path: to, result });
    });
}

/// Asks for a piece of art's thumbnail, or the picture itself.
pub fn want_art(s: &mut State, art: &Art, thumb: bool) {
    want(s, &art_file(art, thumb), Some(url(art, thumb)));
}

/// Downloads with the Mac's own curl, into a temporary name that is moved into place only once whole.
fn download(url: &str, to: &Path) -> Result<(), String> {
    let dir = to.parent().ok_or("no folder")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let part = to.with_extension("part");
    let out = std::process::Command::new("curl")
        .args(["--fail", "--silent", "--show-error", "--location", "--max-time", "90", "--output"])
        .arg(&part)
        .arg(url)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let _ = std::fs::remove_file(&part);
        let why = String::from_utf8_lossy(&out.stderr).trim().to_owned();
        return Err(if why.is_empty() { "the download failed".into() } else { why });
    }
    std::fs::rename(&part, to).map_err(|e| e.to_string())
}

pub fn import_unsplash(s: &mut State) {
    if s.backdrop.importing() || s.backdrop.kind != Kind::Image || s.backdrop.unsplash_link.text.trim().is_empty() {
        return;
    }
    let Some(link) = unsplash::parse(&s.backdrop.unsplash_link.text) else {
        s.backdrop.unsplash_error = Some(unsplash::INVALID_LINK);
        return;
    };
    let request = Arc::new(());
    s.backdrop.pending_import = Some(request.clone());
    s.backdrop.unsplash_error = None;
    let cache = image_cache(s).clone();
    let bus = s.conn.bus.clone();
    std::thread::spawn(move || {
        let result = unsplash::import(link, &imports_folder(), &cache);
        bus.send(Msg::Imported { request, result });
    });
}

pub fn apply(s: &mut State, m: Msg) {
    let (path, result) = match m {
        Msg::Fetched { path, result } => (path, result),
        Msg::Imported { request, result } => {
            // A later background choice wins over an import that was still running.
            if !s.backdrop.pending_import.as_ref().is_some_and(|pending| Arc::ptr_eq(pending, &request)) {
                return;
            }
            s.backdrop.pending_import = None;
            match result {
                Ok((id, image)) => {
                    s.backdrop.images.insert(unsplash::file(&imports_folder(), &id), image);
                    s.backdrop.unsplash_link = TextEdit::new("");
                    choose_picture(s, Picture::Unsplash(id));
                }
                Err(error) => s.backdrop.unsplash_error = Some(error),
            }
            return;
        }
    };
    s.backdrop.fetching.remove(&path);
    match result {
        Ok(()) => want(s, &path, None),
        Err(why) => {
            s.backdrop.failed.insert(path.clone());
            if s.backdrop.kind == Kind::Image && s.backdrop.picture_file() == path {
                s.toast(format!("Bento could not download the picture. Check your connection and pick it again. ({why})"));
            }
        }
    }
}

/// Shows `kind`, asking for the picture when it needs one.
pub fn choose_kind(s: &mut State, kind: Kind) {
    if kind != Kind::Image {
        s.backdrop.pending_import = None;
        s.backdrop.unsplash_error = None;
    }
    s.backdrop.kind = kind;
    if kind == Kind::Image {
        show_picture(s);
    }
    save(s);
}

pub fn choose_tint(s: &mut State, tint: f32, done: bool) {
    let tint = tint.clamp(0.0, 1.0);
    match s.backdrop.kind {
        Kind::Glass => s.backdrop.glass_tint = tint,
        Kind::Image => s.backdrop.image_tint = tint,
        Kind::Solid => {}
    }
    if done {
        save(s);
    }
}

pub fn choose_picture(s: &mut State, picture: Picture) {
    s.backdrop.pending_import = None;
    s.backdrop.unsplash_error = None;
    s.backdrop.kind = Kind::Image;
    s.backdrop.picture = picture;
    // A pick asks again after a failure: the connection may be back.
    let path = s.backdrop.picture_file();
    s.backdrop.failed.remove(&path);
    show_picture(s);
    save(s);
}

fn show_picture(s: &mut State) {
    match s.backdrop.picture.clone() {
        Picture::Art(id) => {
            if let Some(art) = find(id) {
                want_art(s, art, false);
            }
        }
        Picture::Unsplash(id) => want(s, &unsplash::file(&imports_folder(), &id), None),
        Picture::File(p) => want(s, &p, None),
    }
}

pub fn load(s: &mut State) {
    let Ok(text) = std::fs::read_to_string(settings_file()) else { return };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return };
    let b = &mut s.backdrop;
    b.kind = match v["kind"].as_str() {
        Some("glass") => Kind::Glass,
        Some("image") => Kind::Image,
        _ => Kind::Solid,
    };
    let tint = |key: &str, or: f32| v[key].as_f64().map_or(or, |t| (t as f32).clamp(0.0, 1.0));
    b.glass_tint = tint("glassTint", GLASS_TINT);
    b.image_tint = tint("imageTint", IMAGE_TINT);
    if let Some(id) = v["art"].as_str().and_then(find).map(|a| a.id) {
        b.picture = Picture::Art(id);
    } else if let Some(id) = v["unsplash"].as_str().filter(|id| unsplash::valid_image_id(id)) {
        b.picture = Picture::Unsplash(id.to_owned());
    } else if let Some(p) = v["file"].as_str().filter(|p| !p.is_empty()) {
        b.picture = Picture::File(PathBuf::from(p));
    }
    if b.kind == Kind::Image {
        show_picture(s);
    }
}

fn save(s: &mut State) {
    let b = &s.backdrop;
    let mut v = serde_json::json!({
        "kind": match b.kind { Kind::Solid => "solid", Kind::Glass => "glass", Kind::Image => "image" },
        "glassTint": b.glass_tint,
        "imageTint": b.image_tint,
    });
    match &b.picture {
        Picture::Art(id) => v["art"] = (*id).into(),
        Picture::Unsplash(id) => v["unsplash"] = id.clone().into(),
        Picture::File(p) => v["file"] = p.to_string_lossy().into_owned().into(),
    }
    let path = settings_file();
    let result = path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&path, v.to_string()));
    if let Err(e) = result {
        s.toast(e.to_string());
    }
}

/// What the window draws under the shell, filling it, or nothing for Bento's own color.
/// `under` is the color the theme puts behind the panes, which tints the glass or picture.
pub fn layer(s: &State, under: Color, t: &Tokens) -> Option<El> {
    let b = &s.backdrop;
    let tint = el().key("backdrop-tint").w_full().h_full().fill(under.alpha(b.tint()));
    let base = el().key("backdrop").pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).a11y_hidden();
    match b.kind {
        Kind::Solid => None,
        // The native glass replaces this element's own fill, so the tint is a child drawn over it.
        Kind::Glass => Some(base.system_material_with(SystemMaterial::Glass, MaterialParams::new()).child(tint)),
        Kind::Image => {
            // Until the picture is decoded the window keeps its own color.
            let picture = b.image(&b.picture_file()).map(|img| el().key("backdrop-picture").pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).pixels_fit(img.pixels(), SurfaceFit::Fill).image_filter(filter(img)));
            let base = base.fill(if picture.is_some() { Color::TRANSPARENT } else { t.bg });
            Some(base.children(picture).child(tint.pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))))
        }
    }
}

pub mod fixtures {
    use super::*;

    /// A small pixel art night scene, drawn here so a headless render has a picture without the network.
    pub fn scene(s: &mut State, path: &Path, variant: usize) {
        let (w, h) = (96u32, 60u32);
        let mut px = vec![0u8; (w * h * 4) as usize];
        let mut put = |x: u32, y: u32, c: [u8; 3]| {
            if x < w && y < h {
                let i = ((y * w + x) * 4) as usize;
                let c = [c[variant % 3], c[(variant + 1) % 3], c[(variant + 2) % 3]];
                px[i..i + 4].copy_from_slice(&[c[0], c[1], c[2], 255]);
            }
        };
        let sky = [[26, 20, 52], [44, 28, 78], [78, 40, 104], [132, 58, 116], [196, 92, 110], [240, 148, 98]];
        for y in 0..h {
            let band = sky[((y * sky.len() as u32) / 38).min(sky.len() as u32 - 1) as usize];
            for x in 0..w {
                put(x, y, band);
            }
        }
        for (x, y) in [(8, 4), (23, 9), (41, 3), (57, 11), (70, 6), (88, 4), (15, 15), (80, 14), (33, 13)] {
            put(x, y, [250, 240, 210]);
        }
        for y in 0..12u32 {
            for x in 0..12u32 {
                let (dx, dy) = (x as i32 - 6, y as i32 - 6);
                if dx * dx + dy * dy <= 30 {
                    put(62 + x, 22 + y, [255, 214, 120]);
                }
            }
        }
        let ridge = |x: u32, base: f32, amp: f32, f: f32| (base + amp * ((x as f32) * f).sin() + amp * 0.5 * ((x as f32) * f * 2.3).cos()) as u32;
        for x in 0..w {
            for y in ridge(x, 36.0, 4.0, 0.11)..h {
                put(x, y, [60, 36, 86]);
            }
            for y in ridge(x, 44.0, 3.0, 0.19)..h {
                put(x, y, [34, 24, 58]);
            }
            for y in 52..h {
                put(x, y, if (x + y) % 7 == 0 { [36, 64, 70] } else { [18, 18, 36] });
            }
        }
        for t in [6u32, 19, 27, 74, 86, 91] {
            for y in 40..52 {
                let half = (y - 40) / 3;
                for x in t.saturating_sub(half)..=t + half {
                    put(x, y, [16, 30, 34]);
                }
            }
        }
        let image = image_cache(s).rgba(w, h, px);
        let _ = image.wait();
        s.backdrop.images.insert(path.to_owned(), image);
    }

    /// Every picture and thumbnail stood in for, so a scene shows the picker and the window filled.
    pub fn pictures(s: &mut State) {
        for (i, art) in ART.iter().enumerate() {
            scene(s, &art_file(art, true), i);
            scene(s, &art_file(art, false), i);
        }
    }

    pub fn glass(s: &mut State) {
        s.backdrop.kind = Kind::Glass;
    }

    pub fn picture(s: &mut State) {
        pictures(s);
        s.backdrop.kind = Kind::Image;
        s.backdrop.picture = Picture::Art(ART[0].id);
    }
}

/// Small pictures are pixel art drawn at its own size, so they scale up as crisp squares.
fn filter(img: &rune::Image) -> ImageFilter {
    match img.size() {
        Some([w, _]) if w < 800 => ImageFilter::Nearest,
        _ => ImageFilter::Linear,
    }
}
