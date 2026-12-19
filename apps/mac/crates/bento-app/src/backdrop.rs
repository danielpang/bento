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
    /// A photo is fetched this many pixels wide and drawn with nearest filtering, which turns
    /// it into pixel art. PNG, because JPEG's blocks would show at that scale.
    pixels: Option<u32>,
}

pub const ART: &[Art] = &[
    Art { id: "clouds", name: "Clouds", photo: "vector-1763449576708-00622c19a854", page: "illustrations/pink-pixel-art-clouds-on-grid-oT639KoYTKM", pixels: None },
    Art { id: "waves", name: "Waves", photo: "vector-1753790541118-9636eafd17ce", page: "illustrations/repeating-pattern-of-blue-pixelated-waves-9km4MLt9xZM", pixels: None },
    Art { id: "lilac", name: "Lilac", photo: "vector-1794126777853-a617f9649325", page: "illustrations/pixel-art-purple-abstract-pattern-Cr6cNrxFnKE", pixels: None },
    Art { id: "dunes", name: "Dunes", photo: "vector-1794126616555-03aa74f7e0fa", page: "illustrations/abstract-pixel-art-pattern-kndNHImJ0AY", pixels: None },
    Art { id: "marble", name: "Marble", photo: "photo-1797440701761-0cd2e578b601", page: "photos/swirling-blue-and-purple-abstract-pattern-0XpgMf6BXwI", pixels: None },
    Art { id: "deep-sea", name: "Deep sea", photo: "photo-1640697687394-d02650d7ecc6", page: "photos/a-blue-and-black-abstract-painting-cMcIlCyA1Bw", pixels: None },
    Art { id: "lava", name: "Lava", photo: "photo-1553949345-eb786bb3f7ba", page: "photos/blue-and-orange-abstract-painting-yn97LNy0bao", pixels: None },
    Art { id: "seafoam", name: "Seafoam", photo: "photo-1596468138838-0f34c2d0773b", page: "photos/blue-and-white-abstract-painting-wtljKRoxsZE", pixels: None },
    Art { id: "canyon", name: "Canyon", photo: "photo-1643048529646-0b457e105e37", page: "photos/a-close-up-of-an-abstract-painting-with-blue-red-and-yellow-colors-vuQpEYEP11M", pixels: None },
    Art { id: "night-city", name: "Night city", photo: "flagged/photo-1577912504896-abc46b500434", page: "photos/aerial-photography-of-city-at-night-M94UCAMycqA", pixels: Some(360) },
    Art { id: "harbour-dusk", name: "Harbour dusk", photo: "photo-1789024254860-0896a9b189a2", page: "photos/hong-kong-skyline-at-night-rvlur_Z0JP4", pixels: Some(360) },
    Art { id: "harbour-lights", name: "Harbour lights", photo: "photo-1750700206243-52c6e2e87632", page: "photos/nighttime-skyline-of-hong-kong-lit-up-cZ2PwQJ8Fpw", pixels: Some(360) },
    Art { id: "kowloon", name: "Kowloon", photo: "photo-1620002741994-40bee45a74a7", page: "photos/aerial-view-of-city-buildings-during-night-time-E4ZSF_ohe-E", pixels: Some(360) },
    Art { id: "tokyo-tower", name: "Tokyo tower", photo: "photo-1544768784-2d876c85ff15", page: "photos/city-during-nighttime-plX7xeNb3Yo", pixels: Some(360) },
    Art { id: "blue-hour", name: "Blue hour", photo: "photo-1660292318896-0c684c801e3f", page: "photos/a-city-at-night-BpuF14DFbYs", pixels: Some(360) },
    Art { id: "river-city", name: "River city", photo: "photo-1578592325919-ca966e981cb5", page: "photos/aerial-view-photography-of-city-truHgj5kdDA", pixels: Some(360) },
];

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Picture {
    Art(&'static str),
    Unsplash { id: String, name: Option<String> },
    File(PathBuf),
}

impl Picture {
    fn from_settings(v: &serde_json::Value) -> Option<Self> {
        if let Some(art) = v["art"].as_str().and_then(find) {
            Some(Self::Art(art.id))
        } else if let Some(id) = v["unsplash"].as_str().filter(|id| unsplash::valid_image_id(id)) {
            let name = v["unsplashName"].as_str().and_then(picture_name);
            Some(Self::Unsplash { id: id.to_owned(), name })
        } else {
            v["file"].as_str().filter(|p| !p.is_empty()).map(|p| Self::File(PathBuf::from(p)))
        }
    }

    fn write_settings(&self, v: &mut serde_json::Value) {
        match self {
            Self::Art(id) => v["art"] = (*id).into(),
            Self::Unsplash { id, name } => {
                v["unsplash"] = id.as_str().into();
                if let Some(name) = name {
                    v["unsplashName"] = name.as_str().into();
                }
            }
            Self::File(p) => v["file"] = p.to_string_lossy().into_owned().into(),
        }
    }
}

fn picture_name(text: &str) -> Option<String> {
    let name = text.trim();
    (!name.is_empty()).then(|| name.to_owned())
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
    pub unsplash_name: TextEdit,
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
            unsplash_name: TextEdit::new(""),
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
    Imported { request: Arc<()>, name: Option<String>, result: Result<(String, rune::Image), &'static str> },
}

/// Where a picture or its thumbnail is kept once downloaded.
pub fn art_file(art: &Art, thumb: bool) -> PathBuf {
    let ext = if art.pixels.is_some() { "png" } else { "jpg" };
    folder().join(if thumb { format!("{}-thumb.{ext}", art.id) } else { format!("{}.{ext}", art.id) })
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
    match art.pixels {
        Some(width) => format!("https://images.unsplash.com/{}?w={width}&fm=png", art.photo),
        None => {
            let width = if thumb { 480 } else { 2560 };
            format!("https://images.unsplash.com/{}?w={width}&fm=jpg&q=80", art.photo)
        }
    }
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
            Picture::Unsplash { id, .. } => unsplash::file(&imports_folder(), id),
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
    let name = picture_name(&s.backdrop.unsplash_name.text);
    s.backdrop.pending_import = Some(request.clone());
    s.backdrop.unsplash_error = None;
    let cache = image_cache(s).clone();
    let bus = s.conn.bus.clone();
    std::thread::spawn(move || {
        let result = unsplash::import(link, &imports_folder(), &cache);
        bus.send(Msg::Imported { request, name, result });
    });
}

pub fn apply(s: &mut State, m: Msg) {
    let (path, result) = match m {
        Msg::Fetched { path, result } => (path, result),
        Msg::Imported { request, name, result } => {
            // A later background choice wins over an import that was still running.
            if !s.backdrop.pending_import.as_ref().is_some_and(|pending| Arc::ptr_eq(pending, &request)) {
                return;
            }
            s.backdrop.pending_import = None;
            match result {
                Ok((id, image)) => {
                    s.backdrop.images.insert(unsplash::file(&imports_folder(), &id), image);
                    s.backdrop.unsplash_link = TextEdit::new("");
                    s.backdrop.unsplash_name = TextEdit::new("");
                    choose_picture(s, Picture::Unsplash { id, name });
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
        Picture::Unsplash { id, .. } => want(s, &unsplash::file(&imports_folder(), &id), None),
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
    if let Some(picture) = Picture::from_settings(&v) {
        b.picture = picture;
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
    b.picture.write_settings(&mut v);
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const ID: &str = "photo-1578592325919-ca966e981cb5";

    #[test]
    fn a_custom_unsplash_name_is_trimmed_and_saved_with_the_image_id() {
        let picture = Picture::Unsplash { id: ID.into(), name: picture_name("  Côte at dusk  ") };
        let mut settings = json!({});
        picture.write_settings(&mut settings);
        assert_eq!(settings, json!({"unsplash": ID, "unsplashName": "Côte at dusk"}));
        assert_eq!(Picture::from_settings(&settings), Some(picture));
    }

    #[test]
    fn blank_names_and_older_unsplash_settings_stay_unnamed() {
        assert_eq!(picture_name("  \t"), None);
        let picture = Picture::Unsplash { id: ID.into(), name: None };
        assert_eq!(Picture::from_settings(&json!({"unsplash": ID})), Some(picture.clone()));
        assert_eq!(Picture::from_settings(&json!({"unsplash": ID, "unsplashName": "  "})), Some(picture));
    }
}

/// Small pictures are pixel art drawn at its own size, so they scale up as crisp squares.
fn filter(img: &rune::Image) -> ImageFilter {
    match img.size() {
        Some([w, _]) if w < 800 => ImageFilter::Nearest,
        _ => ImageFilter::Linear,
    }
}
