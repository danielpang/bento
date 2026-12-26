//! What the window shows behind everything: Bento's own color, Liquid Glass over the desktop, or
//! a picture. The frame and the panes take the theme's color at the chosen opacity over it.
//!
//! Unsplash pictures are downloaded into `mac-app/backgrounds` and reused from disk.

pub mod local;
mod unsplash;

use local::LocalPicture;

use std::collections::{HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use rune::{Color, El, ImageCache, ImageFilter, MaterialParams, Pixels, SurfaceFit, SystemMaterial, TextEdit, el};

use crate::data;
use crate::state::State;
use crate::theme::Tokens;
use crate::theme::{Motion, trial};

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Kind {
    #[default]
    Solid,
    Glass,
    Image,
    /// The chosen theme's own moving background; Bento's color under a theme that has none.
    Scene,
}

pub struct Art {
    pub id: &'static str,
    pub name: &'static str,
    /// The picture's path on `images.unsplash.com`, empty for one built into the app.
    photo: &'static str,
    /// Its page on unsplash.com, after `/illustrations/` or `/photos/`.
    pub page: &'static str,
    /// The picture and its thumbnail, for one built into the app.
    pub bundled: Option<(&'static [u8], &'static [u8])>,
}

const fn bento(id: &'static str, name: &'static str, picture: &'static [u8], thumb: &'static [u8]) -> Art {
    Art { id, name, photo: "", page: "", bundled: Some((picture, thumb)) }
}

pub const ART: &[Art] = &[
    bento("bento-light", "Bento light", include_bytes!("../assets/backgrounds/bento-light.jpg"), include_bytes!("../assets/backgrounds/bento-light-thumb.jpg")),
    bento("bento-dark", "Bento dark", include_bytes!("../assets/backgrounds/bento-dark.jpg"), include_bytes!("../assets/backgrounds/bento-dark-thumb.jpg")),
    Art { id: "clouds", name: "Clouds", photo: "vector-1763449576708-00622c19a854", page: "illustrations/pink-pixel-art-clouds-on-grid-oT639KoYTKM", bundled: None },
    Art { id: "waves", name: "Waves", photo: "vector-1753790541118-9636eafd17ce", page: "illustrations/repeating-pattern-of-blue-pixelated-waves-9km4MLt9xZM", bundled: None },
    Art { id: "lilac", name: "Lilac", photo: "vector-1794126777853-a617f9649325", page: "illustrations/pixel-art-purple-abstract-pattern-Cr6cNrxFnKE", bundled: None },
    Art { id: "dunes", name: "Dunes", photo: "vector-1794126616555-03aa74f7e0fa", page: "illustrations/abstract-pixel-art-pattern-kndNHImJ0AY", bundled: None },
    Art { id: "marble", name: "Marble", photo: "photo-1797440701761-0cd2e578b601", page: "photos/swirling-blue-and-purple-abstract-pattern-0XpgMf6BXwI", bundled: None },
    Art { id: "deep-sea", name: "Deep sea", photo: "photo-1640697687394-d02650d7ecc6", page: "photos/a-blue-and-black-abstract-painting-cMcIlCyA1Bw", bundled: None },
    Art { id: "lava", name: "Lava", photo: "photo-1553949345-eb786bb3f7ba", page: "photos/blue-and-orange-abstract-painting-yn97LNy0bao", bundled: None },
    Art { id: "seafoam", name: "Seafoam", photo: "photo-1596468138838-0f34c2d0773b", page: "photos/blue-and-white-abstract-painting-wtljKRoxsZE", bundled: None },
    Art { id: "canyon", name: "Canyon", photo: "photo-1643048529646-0b457e105e37", page: "photos/a-close-up-of-an-abstract-painting-with-blue-red-and-yellow-colors-vuQpEYEP11M", bundled: None },
    Art { id: "night-city", name: "Night city", photo: "flagged/photo-1577912504896-abc46b500434", page: "photos/aerial-photography-of-city-at-night-M94UCAMycqA", bundled: None },
    Art { id: "harbour-dusk", name: "Harbour dusk", photo: "photo-1789024254860-0896a9b189a2", page: "photos/hong-kong-skyline-at-night-rvlur_Z0JP4", bundled: None },
    Art { id: "harbour-lights", name: "Harbour lights", photo: "photo-1750700206243-52c6e2e87632", page: "photos/nighttime-skyline-of-hong-kong-lit-up-cZ2PwQJ8Fpw", bundled: None },
    Art { id: "kowloon", name: "Kowloon", photo: "photo-1620002741994-40bee45a74a7", page: "photos/aerial-view-of-city-buildings-during-night-time-E4ZSF_ohe-E", bundled: None },
    Art { id: "tokyo-tower", name: "Tokyo tower", photo: "photo-1544768784-2d876c85ff15", page: "photos/city-during-nighttime-plX7xeNb3Yo", bundled: None },
    Art { id: "blue-hour", name: "Blue hour", photo: "photo-1660292318896-0c684c801e3f", page: "photos/a-city-at-night-BpuF14DFbYs", bundled: None },
    Art { id: "river-city", name: "River city", photo: "photo-1578592325919-ca966e981cb5", page: "photos/aerial-view-photography-of-city-truHgj5kdDA", bundled: None },
];

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum Picture {
    Art(&'static str),
    Unsplash(String),
    File(PathBuf),
}

impl Picture {
    fn from_settings(v: &serde_json::Value) -> Option<Self> {
        if let Some(art) = v["art"].as_str().and_then(find) {
            Some(Self::Art(art.id))
        } else if let Some(id) = v["unsplash"].as_str().filter(|id| unsplash::valid_image_id(id)) {
            Some(Self::Unsplash(id.to_owned()))
        } else {
            v["file"].as_str().filter(|p| !p.is_empty()).map(|p| Self::File(PathBuf::from(p)))
        }
    }

    fn write_settings(&self, v: &mut serde_json::Value) {
        match self {
            Self::Art(id) => v["art"] = (*id).into(),
            Self::Unsplash(id) => v["unsplash"] = id.as_str().into(),
            Self::File(p) => v["file"] = p.to_string_lossy().into_owned().into(),
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct UnsplashPicture {
    pub id: String,
    pub name: String,
}

pub const UNSPLASH_NAME: &str = "Unsplash picture";

fn remember_import(pictures: &mut Vec<UnsplashPicture>, id: String, name: Option<String>) {
    if let Some(picture) = pictures.iter_mut().find(|p| p.id == id) {
        if let Some(name) = name {
            picture.name = name;
        }
        return;
    }
    let name = name.unwrap_or_else(|| {
        let used: HashSet<_> = pictures.iter().map(|p| p.name.as_str()).collect();
        std::iter::once(UNSPLASH_NAME.to_owned())
            .chain((1..).map(|i| format!("{UNSPLASH_NAME} ({i})")))
            .find(|name| !used.contains(name.as_str()))
            .expect("the library has finitely many names")
    });
    pictures.push(UnsplashPicture { id, name });
}

fn read_imports(v: &serde_json::Value) -> Vec<UnsplashPicture> {
    let mut pictures = Vec::new();
    for entry in v["unsplashPictures"].as_array().into_iter().flatten() {
        if let Some(id) = entry["id"].as_str().filter(|id| unsplash::valid_image_id(id)) {
            remember_import(&mut pictures, id.to_owned(), entry["name"].as_str().and_then(picture_name));
        }
    }
    // Older settings saved only the selected import.
    if let Some(Picture::Unsplash(id)) = Picture::from_settings(v) && !pictures.iter().any(|p| p.id == id) {
        remember_import(&mut pictures, id, v["unsplashName"].as_str().and_then(picture_name));
    }
    pictures
}

fn read_local_pictures(v: &serde_json::Value) -> Vec<LocalPicture> {
    let mut seen = HashSet::new();
    let entries = v["localPictures"].as_array().into_iter().flatten().filter_map(|entry| {
        Some((entry["path"].as_str()?, entry["name"].as_str().and_then(picture_name)))
    });
    entries.chain(v["file"].as_str().map(|path| (path, None))).filter_map(|(path, name)| {
        let path = PathBuf::from(path);
        if !path.is_absolute() || !seen.insert(path.clone()) {
            return None;
        }
        let name = name.unwrap_or_else(|| local::file_name(&path));
        Some(LocalPicture { path, name })
    }).collect()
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
/// The longest side a picture is downloaded at, in pixels: the widest Mac display's.
const PICTURE_PX: u32 = 6016;
/// The longest side pictures were once downloaded at. One this size is fetched again.
const OLD_PICTURE_PX: u32 = 2560;
/// The window a picture is decoded for before the real one is laid out, in pixels.
const FIRST_WINDOW: [f32; 2] = [3072.0, 2048.0];
/// The longest side Rune decodes.
const MAX_SIDE: f32 = 8192.0;
/// The paces on offer for motion nobody is steering, in frames a second. The first is the default.
pub const FPS: [u32; 2] = [30, 60];

fn fps_setting(v: &serde_json::Value) -> u32 {
    v["sceneFps"].as_u64().map(|f| f as u32).filter(|f| FPS.contains(f)).unwrap_or(FPS[0])
}

static LAUNCH_FPS: std::sync::OnceLock<u32> = std::sync::OnceLock::new();

/// The pace this run of the app was started with. Rune fixes it as a window is made.
pub fn launch_fps() -> u32 {
    *LAUNCH_FPS.get_or_init(|| {
        let saved = std::fs::read_to_string(settings_file()).ok().and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok());
        saved.as_ref().map_or(FPS[0], fps_setting)
    })
}

pub fn choose_fps(s: &mut State, fps: u32) {
    if s.backdrop.fps == fps {
        return;
    }
    s.backdrop.fps = fps;
    save(s);
    if fps != launch_fps() {
        s.toast("Saved. Restart Bento to apply it.");
    }
}

/// Whether a theme's scene runs: not under Reduce Motion, behind another window, or in Low Power Mode.
pub fn moves(still: bool, focused: bool) -> bool {
    !still && focused && !low_power()
}

#[cfg(target_os = "macos")]
fn low_power() -> bool {
    objc2_foundation::NSProcessInfo::processInfo().isLowPowerModeEnabled()
}

#[cfg(not(target_os = "macos"))]
fn low_power() -> bool {
    false
}

pub const SCENE_TINT: f32 = 0.45;

pub struct Backdrop {
    pub kind: Kind,
    pub glass_tint: f32,
    pub image_tint: f32,
    pub scene_tint: f32,
    pub fps: u32,
    /// The background an animated theme took over, which leaving the theme brings back.
    pub before_scene: Kind,
    pub picture: Picture,
    pub unsplash_link: TextEdit,
    pub unsplash_name: TextEdit,
    pub unsplash_error: Option<&'static str>,
    pub unsplash_pictures: Vec<UnsplashPicture>,
    pub local_pictures: Vec<LocalPicture>,
    pub local_name: TextEdit,
    // Some while importing; false if a later choice should stay selected.
    pending_import: Option<bool>,
    pub importing_local: bool,
    thumbnails: HashMap<PathBuf, Result<Option<rune::Image>, ()>>,
    cache: Option<Arc<ImageCache>>,
    /// Decoded thumbnails, by file path.
    images: HashMap<PathBuf, rune::Image>,
    /// Decoded full pictures, by file path.
    pictures: HashMap<PathBuf, Full>,
    /// The largest window so far, in pixels.
    window: [f32; 2],
    /// Downloads under way, by file path.
    fetching: HashSet<PathBuf>,
    /// Downloads that failed, so a picker that mounts again does not ask forever.
    failed: HashSet<PathBuf>,
}

/// A picture decoded to cover the window. Not an `Image`: Rune evicts the oldest of those from
/// the GPU, on screen or not, and brings one back some frames later. Bare pixels are uploaded in
/// the frame that draws them.
struct Full {
    /// Empty until decoded.
    pixels: Pixels,
    /// The window it was decoded for.
    window: [f32; 2],
    /// The latest decode asked for. An older one that finishes late is dropped.
    turn: Arc<AtomicU64>,
}

impl Full {
    fn covers(&self, window: [f32; 2]) -> bool {
        self.window[0] >= window[0] && self.window[1] >= window[1]
    }
}

impl Default for Backdrop {
    fn default() -> Self {
        Backdrop {
            kind: Kind::Solid,
            glass_tint: GLASS_TINT,
            image_tint: IMAGE_TINT,
            scene_tint: SCENE_TINT,
            fps: FPS[0],
            before_scene: Kind::Solid,
            picture: Picture::default(),
            unsplash_link: TextEdit::new(""),
            unsplash_name: TextEdit::new(""),
            unsplash_error: None,
            unsplash_pictures: Vec::new(),
            local_pictures: Vec::new(),
            local_name: TextEdit::new(""),
            pending_import: None,
            importing_local: false,
            thumbnails: HashMap::new(),
            cache: None,
            images: HashMap::new(),
            pictures: HashMap::new(),
            window: FIRST_WINDOW,
            fetching: HashSet::new(),
            failed: HashSet::new(),
        }
    }
}

pub enum Msg {
    Fetched { path: PathBuf, thumb: bool, result: Result<(), String> },
    Imported { name: Option<String>, result: Result<String, &'static str> },
    LocalImported { pictures: Vec<LocalPicture>, errors: Vec<String> },
    Thumbnail { path: PathBuf, image: Result<rune::Image, ()> },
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

pub fn image_cache(s: &mut State) -> &Arc<ImageCache> {
    let bus = s.conn.bus.clone();
    s.backdrop.cache.get_or_insert_with(|| Arc::new(ImageCache::new(Arc::new(move || bus.send(crate::media::Msg::Decoded)))))
}

fn settings_file() -> PathBuf {
    data::data_dir().join("mac-app").join("background.json")
}

fn url(art: &Art, thumb: bool) -> String {
    let width = if thumb { 480 } else { PICTURE_PX };
    format!("https://images.unsplash.com/{}?w={width}&fm=jpg&q=80", art.photo)
}

pub fn find(id: &str) -> Option<&'static Art> {
    ART.iter().find(|a| a.id == id)
}

impl Backdrop {
    pub fn tint(&self) -> f32 {
        self.tint_of(self.kind)
    }

    fn tint_of(&self, kind: Kind) -> f32 {
        match kind {
            Kind::Solid => 1.0,
            Kind::Glass => self.glass_tint,
            Kind::Image => self.image_tint,
            Kind::Scene => self.scene_tint,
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

    pub fn selected_local(&self) -> Option<&LocalPicture> {
        let Picture::File(path) = &self.picture else { return None };
        self.local_pictures.iter().find(|p| &p.path == path)
    }

    pub fn thumbnail(&self, path: &Path) -> (Option<&rune::Image>, bool) {
        match self.thumbnails.get(path) {
            Some(Ok(Some(image))) => (Some(image), false),
            Some(Err(())) => (None, true),
            _ => (None, false),
        }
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

/// Decodes a full picture for the window, off the UI thread. A picture already shown stays until
/// the new one is ready. `from` is where a picture saved too small can be had larger.
fn decode(s: &mut State, path: PathBuf, bytes: Arc<[u8]>, from: Option<String>) {
    let cache = image_cache(s).clone();
    let window = s.backdrop.window;
    let full = s.backdrop.pictures.entry(path.clone()).or_insert_with(|| Full { pixels: Pixels::new(), window, turn: Arc::default() });
    full.window = window;
    let (pixels, turn) = (full.pixels.clone(), full.turn.clone());
    let mine = turn.fetch_add(1, Ordering::Relaxed) + 1;
    let show = move |cache: &ImageCache, image: &rune::Image| {
        if turn.load(Ordering::Relaxed) == mine && let Some((w, h, rgba)) = image.to_rgba() {
            cache.rgba_into(&pixels, w, h, rgba);
        }
    };
    std::thread::spawn(move || {
        let Some(image) = cover(&cache, bytes, window) else { return };
        show(&cache, &image);
        let saved = image.size().map_or(0, |[w, h]| w.max(h));
        let Some(url) = from.filter(|_| saved == OLD_PICTURE_PX && window[0].max(window[1]) > saved as f32) else { return };
        let larger = path.with_extension("larger");
        if download(&url, &larger).is_ok()
            && let Ok(bytes) = std::fs::read(&larger)
            && let Some(image) = cover(&cache, bytes.into(), window)
            && std::fs::rename(&larger, &path).is_ok()
        {
            show(&cache, &image);
        }
        let _ = std::fs::remove_file(&larger);
    });
}

/// Decodes a picture just large enough to cover `window`, or at its own size if it is smaller.
fn cover(cache: &ImageCache, bytes: Arc<[u8]>, window: [f32; 2]) -> Option<rune::Image> {
    let px = window[0].max(window[1]);
    let image = cache.load_scaled(bytes.clone(), px, 1.0);
    let [w, h] = image.wait().ok()?.map(|v| v as f32);
    // A picture of another shape than the window needs a longer side to cover it.
    let short = (window[0] / w).max(window[1] / h);
    if short <= 1.0 || w.max(h) < px {
        return Some(image);
    }
    let image = cache.load_scaled(bytes, (px * short).ceil().min(MAX_SIDE), 1.0);
    image.wait().ok()?;
    Some(image)
}

/// Decodes the picture again when a window grows past what it was decoded for.
pub fn resized(s: &mut State, w: f32, h: f32) {
    // Twice the points is every Mac display's pixels, and the steps keep a drag from decoding at each move.
    let need = [w, h].map(|v| (v * 2.0 / 512.0).ceil() * 512.0);
    let b = &mut s.backdrop;
    let window = [b.window[0].max(need[0]), b.window[1].max(need[1])];
    if window != b.window {
        b.window = window;
        if b.kind == Kind::Image {
            show_picture(s);
        }
    }
}

/// Decodes a full picture or a thumbnail if it is on disk, and downloads it from `url` first if not.
fn want(s: &mut State, path: &Path, url: Option<String>, thumb: bool) {
    let b = &mut s.backdrop;
    if b.images.contains_key(path) || b.pictures.get(path).is_some_and(|f| f.covers(b.window)) || b.fetching.contains(path) || b.failed.contains(path) {
        return;
    }
    if path.exists() {
        match std::fs::read(path) {
            Ok(bytes) if thumb => {
                let image = image_cache(s).load(bytes);
                s.backdrop.images.insert(path.to_owned(), image);
            }
            Ok(bytes) => decode(s, path.to_owned(), bytes.into(), url),
            Err(e) => {
                b.failed.insert(path.to_owned());
                s.toast(format!("Could not read {}: {e}", path.display()));
            }
        }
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
        bus.send(Msg::Fetched { path: to, thumb, result });
    });
}

/// Asks for a piece of art's thumbnail, or the picture itself.
pub fn want_art(s: &mut State, art: &Art, thumb: bool) {
    let path = art_file(art, thumb);
    if let Some((picture, small)) = art.bundled {
        if thumb && !s.backdrop.images.contains_key(&path) {
            let image = image_cache(s).load(small.to_vec());
            s.backdrop.images.insert(path, image);
        } else if !thumb && !s.backdrop.pictures.get(&path).is_some_and(|f| f.covers(s.backdrop.window)) {
            decode(s, path, picture.into(), None);
        }
        return;
    }
    want(s, &path, Some(url(art, thumb)), thumb);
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

pub fn unsplash_file(id: &str) -> PathBuf {
    unsplash::file(&imports_folder(), id)
}

pub fn want_thumbnail(s: &mut State, path: &Path) {
    if s.backdrop.thumbnails.contains_key(path) {
        return;
    }
    let path = path.to_owned();
    s.backdrop.thumbnails.insert(path.clone(), Ok(None));
    let cache = image_cache(s).clone();
    let bus = s.conn.bus.clone();
    std::thread::spawn(move || {
        let image = std::fs::read(&path).map_err(|_| ()).and_then(|bytes| {
            let image = cache.load_scaled(bytes, 240.0, 2.0);
            image.wait().map_err(|_| ())?;
            Ok(image)
        });
        bus.send(Msg::Thumbnail { path, image });
    });
}

pub fn import_local(s: &mut State, paths: Vec<PathBuf>) {
    if paths.is_empty() || s.backdrop.importing() {
        return;
    }
    s.backdrop.pending_import = Some(s.backdrop.kind == Kind::Image);
    s.backdrop.importing_local = true;
    let cache = image_cache(s).clone();
    let bus = s.conn.bus.clone();
    std::thread::spawn(move || {
        let folder = folder().join("local");
        let mut pictures = Vec::new();
        let mut errors = Vec::new();
        for path in paths {
            match local::import(&path, &folder, &cache) {
                Ok((picture, _)) => pictures.push(picture),
                Err(error) => errors.push(format!("{}: {error}", local::file_name(&path))),
            }
        }
        bus.send(Msg::LocalImported { pictures, errors });
    });
}

pub fn rename_local(s: &mut State) {
    let Picture::File(path) = &s.backdrop.picture else { return };
    let Some(name) = picture_name(&s.backdrop.local_name.text) else { return };
    if let Some(picture) = s.backdrop.local_pictures.iter_mut().find(|p| &p.path == path) {
        picture.name = name;
        s.backdrop.local_name = TextEdit::new("");
        save(s);
    }
}

pub fn import_unsplash(s: &mut State) {
    if s.backdrop.importing() || s.backdrop.kind != Kind::Image || s.backdrop.unsplash_link.text.trim().is_empty() {
        return;
    }
    let Some(link) = unsplash::parse(&s.backdrop.unsplash_link.text) else {
        s.backdrop.unsplash_error = Some(unsplash::INVALID_LINK);
        return;
    };
    let name = picture_name(&s.backdrop.unsplash_name.text);
    s.backdrop.pending_import = Some(true);
    s.backdrop.unsplash_error = None;
    let cache = image_cache(s).clone();
    let bus = s.conn.bus.clone();
    std::thread::spawn(move || {
        let result = unsplash::import(link, &imports_folder(), &cache).map(|(id, _)| id);
        bus.send(Msg::Imported { name, result });
    });
}

pub fn apply(s: &mut State, m: Msg) {
    let (path, thumb, result) = match m {
        Msg::Fetched { path, thumb, result } => (path, thumb, result),
        Msg::Thumbnail { path, image } => {
            s.backdrop.thumbnails.insert(path, image.map(Some));
            return;
        }
        Msg::LocalImported { pictures, errors } => {
            let activate = s.backdrop.pending_import.take().unwrap_or(false);
            s.backdrop.importing_local = false;
            if let Some(last) = pictures.last() {
                let path = last.path.clone();
                s.backdrop.local_pictures.extend(pictures);
                if activate {
                    choose_picture(s, Picture::File(path));
                } else {
                    save(s);
                }
            }
            if let Some(error) = errors.first() {
                let extra = if errors.len() > 1 { format!(" (and {} more)", errors.len() - 1) } else { String::new() };
                s.toast(format!("Could not add {error}{extra}"));
            }
            return;
        }
        Msg::Imported { name, result } => {
            let Some(activate) = s.backdrop.pending_import.take() else { return };
            match result {
                Ok(id) => {
                    remember_import(&mut s.backdrop.unsplash_pictures, id.clone(), name);
                    let path = unsplash_file(&id);
                    if s.backdrop.thumbnail(&path).1 {
                        s.backdrop.thumbnails.remove(&path);
                        want_thumbnail(s, &path);
                    }
                    s.backdrop.unsplash_link = TextEdit::new("");
                    s.backdrop.unsplash_name = TextEdit::new("");
                    let picture = Picture::Unsplash(id.clone());
                    let shown = s.backdrop.kind == Kind::Image && s.backdrop.picture == picture;
                    if shown {
                        // The file may be newer than what is decoded.
                        release_import(s);
                    }
                    if activate || shown {
                        choose_picture(s, picture);
                    } else {
                        save(s);
                    }
                }
                Err(error) => s.backdrop.unsplash_error = Some(error),
            }
            return;
        }
    };
    s.backdrop.fetching.remove(&path);
    match result {
        Ok(()) => want(s, &path, None, thumb),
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
        keep_background(s);
        release_import(s);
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
        Kind::Scene => s.backdrop.scene_tint = tint,
        Kind::Solid => {}
    }
    if done {
        save(s);
    }
}

fn keep_background(s: &mut State) {
    if let Some(activate) = &mut s.backdrop.pending_import {
        *activate = false;
    }
    s.backdrop.unsplash_error = None;
}

fn release_import(s: &mut State) {
    if matches!(s.backdrop.picture, Picture::Unsplash(_) | Picture::File(_)) {
        let path = s.backdrop.picture_file();
        s.backdrop.pictures.remove(&path);
    }
}

pub fn choose_picture(s: &mut State, picture: Picture) {
    keep_background(s);
    if s.backdrop.picture != picture {
        release_import(s);
        s.backdrop.local_name = TextEdit::new("");
    }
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
        Picture::Unsplash(id) => want(s, &unsplash_file(&id), Some(unsplash::url(&id)), false),
        Picture::File(p) => want(s, &p, None, false),
    }
}

pub fn load(s: &mut State) {
    let Ok(text) = std::fs::read_to_string(settings_file()) else { return };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return };
    let b = &mut s.backdrop;
    let kind = |key: &str| match v[key].as_str() {
        Some("glass") => Kind::Glass,
        Some("image") => Kind::Image,
        Some("scene") => Kind::Scene,
        _ => Kind::Solid,
    };
    b.kind = kind("kind");
    b.before_scene = Some(kind("kindBeforeScene")).filter(|k| *k != Kind::Scene).unwrap_or_default();
    let tint = |key: &str, or: f32| v[key].as_f64().map_or(or, |t| (t as f32).clamp(0.0, 1.0));
    b.glass_tint = tint("glassTint", GLASS_TINT);
    b.image_tint = tint("imageTint", IMAGE_TINT);
    b.scene_tint = tint("sceneTint", SCENE_TINT);
    b.fps = fps_setting(&v);
    b.unsplash_pictures = read_imports(&v);
    b.local_pictures = read_local_pictures(&v);
    if let Some(picture) = Picture::from_settings(&v) {
        b.picture = picture;
    }
    if b.kind == Kind::Image {
        show_picture(s);
    }
}

fn settings(b: &Backdrop) -> serde_json::Value {
    let name = |kind| match kind {
        Kind::Solid => "solid",
        Kind::Glass => "glass",
        Kind::Image => "image",
        Kind::Scene => "scene",
    };
    let mut v = serde_json::json!({
        "kind": name(b.kind),
        "kindBeforeScene": name(b.before_scene),
        "glassTint": b.glass_tint,
        "imageTint": b.image_tint,
        "sceneTint": b.scene_tint,
        "sceneFps": b.fps,
        "unsplashPictures": b.unsplash_pictures.iter().map(|p| serde_json::json!({"id": p.id, "name": p.name})).collect::<Vec<_>>(),
        "localPictures": b.local_pictures.iter().map(|p| serde_json::json!({"path": p.path.to_string_lossy(), "name": p.name})).collect::<Vec<_>>(),
    });
    b.picture.write_settings(&mut v);
    v
}

fn save(s: &mut State) {
    let v = settings(&s.backdrop);
    let path = settings_file();
    let result = (|| -> std::io::Result<()> {
        let dir = path.parent().expect("background settings have a parent directory");
        std::fs::create_dir_all(dir)?;
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        file.write_all(v.to_string().as_bytes())?;
        file.persist(path)?;
        Ok(())
    })();
    if let Err(e) = result {
        s.toast(e.to_string());
    }
}

/// The moving background the window shows: the chosen theme's, while the background is left to it.
/// With it, whose it is, for `metal::scene`.
pub fn scene(s: &State) -> Option<(&str, Motion<'_>)> {
    let id = s.settings.theme.as_str();
    (s.backdrop.kind == Kind::Scene).then(|| crate::theme::motion(id, &s.settings.custom)).flatten().map(|motion| (id, motion))
}

/// A theme's moving background, filling the parent, or nothing for a shader that cannot be
/// drawn. `name` says whose it is. `bg` and `accent` are the theme's own in the variant shown.
pub fn motion(name: &str, motion: Motion, bg: Color, accent: Color, dark: bool, moving: bool) -> Option<El> {
    match motion {
        Motion::Style(look) => Some(crate::metal::scene(name, look, dark, moving)),
        // A person's shader is only ever drawn through here, on trial.
        Motion::Shader(shader) => shader.error.is_none().then(|| trial::draw(shader.mark())).filter(|drawn| *drawn).and_then(|_| shader.el(bg, accent, dark, moving)),
    }
}

/// The background as the window draws it now: a theme being edited shows its own scene, or
/// none, whatever the chosen theme has.
fn shown(s: &State) -> (Kind, Option<(&str, Motion<'_>)>) {
    match crate::pages::settings::editing(s) {
        Some(e) => match e.draft.motion() {
            Some(motion) => (Kind::Scene, Some((crate::pages::settings::DRAFT_SCENE, motion))),
            None => (if s.backdrop.kind == Kind::Scene { Kind::Solid } else { s.backdrop.kind }, None),
        },
        None => (s.backdrop.kind, scene(s)),
    }
}

/// A theme was picked: an animated one takes the background over, and leaving one gives it back.
pub fn follow_theme(s: &mut State) {
    let animated = crate::theme::motion(&s.settings.theme, &s.settings.custom).is_some();
    if animated && s.backdrop.kind != Kind::Scene {
        s.backdrop.before_scene = s.backdrop.kind;
        choose_kind(s, Kind::Scene);
    } else if !animated && s.backdrop.kind == Kind::Scene {
        choose_kind(s, s.backdrop.before_scene);
    }
}

/// How much of the theme's color covers the background the window draws now.
pub fn tint(s: &State) -> f32 {
    s.backdrop.tint_of(shown(s).0)
}

/// What the window draws under the shell, filling it, or nothing for Bento's own color.
/// `under` is the color the theme puts behind the panes, which tints the glass, picture or scene.
/// `dark` is the variant the window wears, and `moving` false rests a scene on one frame.
pub fn layer(s: &State, under: Color, t: &Tokens, dark: bool, moving: bool) -> Option<El> {
    let b = &s.backdrop;
    let (kind, scene) = shown(s);
    let tint = el().key("backdrop-tint").w_full().h_full().fill(under.alpha(b.tint_of(kind)));
    let base = el().key("backdrop").pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).a11y_hidden();
    match kind {
        Kind::Solid => None,
        // The native glass replaces this element's own fill, so the tint is a child drawn over it.
        Kind::Glass => Some(base.system_material_with(SystemMaterial::Glass, MaterialParams::new()).child(tint)),
        Kind::Image => {
            // The window itself is see through, so its own color always lies under the picture.
            let picture = b.pictures.get(&b.picture_file()).map(|f| &f.pixels).filter(|p| p.size().0 > 0).map(|p| el().key("backdrop-picture").pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).pixels_fit(p, SurfaceFit::Fill).image_filter(ImageFilter::Linear));
            Some(base.fill(t.bg).children(picture).child(tint.pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))))
        }
        Kind::Scene => {
            let (name, scene) = scene?;
            Some(base.fill(t.bg).children(motion(name, scene, t.bg, t.brand, dark, moving)).child(tint.pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))))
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
        s.backdrop.pictures.insert(path.to_owned(), Full { pixels: Pixels::from_rgba(w, h, px.clone()), window: [f32::INFINITY; 2], turn: Arc::default() });
        let image = image_cache(s).rgba(w, h, px);
        let _ = image.wait();
        s.backdrop.images.insert(path.to_owned(), image);
    }

    /// Until a picture decodes, for at most ten seconds.
    pub fn wait(p: &Pixels) {
        for _ in 0..1000 {
            if p.size().0 > 0 {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }

    /// Every picture and thumbnail stood in for, so a scene shows the picker and the window filled.
    pub fn pictures(s: &mut State) {
        for (i, art) in ART.iter().enumerate() {
            if art.bundled.is_some() {
                for thumb in [true, false] {
                    want_art(s, art, thumb);
                }
                let _ = s.backdrop.images[&art_file(art, true)].wait();
                wait(&s.backdrop.pictures[&art_file(art, false)].pixels);
                continue;
            }
            scene(s, &art_file(art, true), i);
            scene(s, &art_file(art, false), i);
        }
    }

    pub fn glass(s: &mut State) {
        s.backdrop.kind = Kind::Glass;
    }

    /// The window filled with one of the pictures that ship with the app.
    pub fn bundled(s: &mut State, id: &str) {
        let art = ART.iter().find(|a| a.id == id && a.bundled.is_some()).expect("a bundled picture");
        want_art(s, art, false);
        wait(&s.backdrop.pictures[&art_file(art, false)].pixels);
        s.backdrop.kind = Kind::Image;
        s.backdrop.picture = Picture::Art(art.id);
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
    fn imports_and_selection_are_saved_independently() {
        let mut b = Backdrop::default();
        remember_import(&mut b.unsplash_pictures, ID.into(), picture_name("  Côte at dusk  "));
        remember_import(&mut b.unsplash_pictures, "photo-second".into(), None);
        b.local_pictures.push(LocalPicture { path: "/copy/photo.jpg".into(), name: "My photo".into() });
        b.local_pictures.push(LocalPicture { path: "/copy/other.jpg".into(), name: "My other photo".into() });
        for picture in [Picture::Art(ART[0].id), Picture::Unsplash(ID.into()), Picture::File("/copy/other.jpg".into())] {
            b.picture = picture;
            let v = settings(&b);
            assert_eq!(read_imports(&v), b.unsplash_pictures);
            assert_eq!(read_local_pictures(&v), b.local_pictures);
            assert_eq!(Picture::from_settings(&v), Some(b.picture.clone()));
        }
        assert_eq!(b.unsplash_pictures[0].name, "Côte at dusk");
    }

    #[test]
    fn a_full_picture_decodes_into_pixels_rune_never_evicts() {
        let mut s = State::new();
        want_art(&mut s, &ART[0], false);
        let path = art_file(&ART[0], false);
        fixtures::wait(&s.backdrop.pictures[&path].pixels);
        assert_eq!(s.backdrop.pictures[&path].pixels.size(), (1536, 1024));
        assert!(!s.backdrop.images.contains_key(&path));
    }

    #[test]
    fn a_picture_is_decoded_to_cover_the_window_whatever_its_shape() {
        let cache = ImageCache::new(Arc::new(|| {}));
        let picture = |w: u32, h: u32| -> Arc<[u8]> { Pixels::from_rgba(w, h, vec![90; (w * h * 4) as usize]).to_png().unwrap().into() };
        let size = |bytes, window| cover(&cache, bytes, window).unwrap().size().unwrap();
        assert_eq!(size(picture(1200, 800), [600.0, 300.0]), [600, 400]);
        // A tall picture under a wide window is sized by its width.
        assert_eq!(size(picture(800, 1200), [600.0, 300.0]), [600, 900]);
        assert_eq!(size(picture(400, 300), [600.0, 300.0]), [400, 300]);
    }

    #[test]
    fn a_picture_saved_small_is_replaced_by_a_larger_one_but_never_by_a_bad_download() {
        let dir = tempfile::tempdir().unwrap();
        let png = |w: u32, h: u32| Pixels::from_rgba(w, h, vec![90; (w * h * 4) as usize]).to_png().unwrap();
        let from = dir.path().join("from");
        let shown = |name: &str, served: Vec<u8>| {
            let path = dir.path().join(name);
            std::fs::write(&path, png(OLD_PICTURE_PX, 16)).unwrap();
            std::fs::write(&from, served).unwrap();
            let mut s = State::new();
            want(&mut s, &path, Some(format!("file://{}", from.display())), false);
            // The last thing a decode does is let go of the turn it holds.
            let turn = s.backdrop.pictures[&path].turn.clone();
            while Arc::strong_count(&turn) > 2 {
                std::thread::sleep(std::time::Duration::from_millis(5));
            }
            (std::fs::read(&path).unwrap().len(), path)
        };
        assert_eq!(shown("a.png", png(4000, 25)).0, png(4000, 25).len());
        assert_eq!(shown("b.png", b"<html>sign in".to_vec()).0, png(OLD_PICTURE_PX, 16).len());
    }

    #[test]
    fn a_larger_window_asks_for_the_picture_again_and_keeps_the_one_shown() {
        let mut s = State::new();
        s.backdrop.kind = Kind::Image;
        s.backdrop.picture = Picture::Art(ART[0].id);
        show_picture(&mut s);
        let path = art_file(&ART[0], false);
        fixtures::wait(&s.backdrop.pictures[&path].pixels);
        resized(&mut s, 1200.0, 800.0);
        assert_eq!(s.backdrop.pictures[&path].turn.load(Ordering::Relaxed), 1);
        resized(&mut s, 2560.0, 1440.0);
        assert_eq!(s.backdrop.pictures[&path].turn.load(Ordering::Relaxed), 2);
        assert_eq!(s.backdrop.pictures[&path].pixels.size(), (1536, 1024));
    }

    #[test]
    fn unnamed_unsplash_imports_are_numbered_and_reimports_do_not_duplicate() {
        let mut pictures = Vec::new();
        for id in [ID, "photo-second", "photo-third", ID] {
            remember_import(&mut pictures, id.into(), picture_name("  \t"));
        }
        assert_eq!(pictures.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), [UNSPLASH_NAME, "Unsplash picture (1)", "Unsplash picture (2)"]);
        remember_import(&mut pictures, ID.into(), Some("New title".into()));
        assert_eq!(pictures.len(), 3);
        assert_eq!(pictures[0].name, "New title");
    }

    #[test]
    fn single_picture_settings_are_migrated() {
        let v = json!({"unsplash": ID, "unsplashName": "Old name"});
        assert_eq!(read_imports(&v), [UnsplashPicture { id: ID.into(), name: "Old name".into() }]);
        assert_eq!(read_imports(&json!({"unsplash": ID}))[0].name, UNSPLASH_NAME);
        let v = json!({"file": "/photos/old picture.jpg"});
        assert_eq!(read_local_pictures(&v), [LocalPicture { path: "/photos/old picture.jpg".into(), name: "old picture".into() }]);
    }
}
