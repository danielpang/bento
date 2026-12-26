//! Where custom themes live: a folder each under `themes` in the app's data folder, holding a
//! `theme.json` (`file`). Reading the folders is the one way a theme gets into the app, whoever
//! wrote it.

use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};

use super::custom::{self, Custom};
use super::{catalog, file, shader};

const FILE: &str = "theme.json";
const ROTATION: &str = "rotation.json";
const LEGACY: &str = "custom-themes.json";

pub fn dir() -> PathBuf {
    crate::data::data_dir().join("mac-app").join("themes")
}

pub fn folder(dir: &Path, id: &str) -> PathBuf {
    dir.join(id)
}

/// The text of a theme's file: an error when there is none, and inside it why one that is
/// there cannot be used. Never reads past the limit, whatever the path turns out to be.
fn text_of(path: &Path) -> io::Result<Result<String, String>> {
    use std::io::Read;
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or(FILE);
    // A pipe or a device would never end, or never answer.
    if !std::fs::metadata(path)?.is_file() {
        return Ok(Err(format!("{name} is not a file.")));
    }
    let mut bytes = Vec::new();
    if let Err(e) = std::fs::File::open(path).and_then(|f| f.take(file::MAX_BYTES + 1).read_to_end(&mut bytes)) {
        return Ok(Err(format!("{name} could not be read: {e}")));
    }
    if bytes.len() as u64 > file::MAX_BYTES {
        return Ok(Err(format!("{name} is larger than {} KB.", file::MAX_BYTES / 1024)));
    }
    Ok(String::from_utf8(bytes).map_err(|_| format!("{name} is not text.")))
}

/// The theme in `folder`, whose id is `id`: an error when it has no `theme.json`, and inside
/// it why the one there cannot be used.
fn read(folder: &Path, id: &str) -> io::Result<Result<Custom, String>> {
    let beside = |name: &str| match text_of(&folder.join(name)) {
        Ok(text) => text,
        Err(e) if e.kind() == io::ErrorKind::NotFound => Err("it is not in the theme's folder.".to_owned()),
        Err(e) => Err(e.to_string()),
    };
    Ok(text_of(&folder.join(FILE))?.and_then(|text| file::read_in(id, &text, &beside)))
}

/// What is wrong with the theme in `folder`, for `--check-theme`: nothing when it reads as
/// written.
pub fn check(folder: &Path) -> Result<Custom, String> {
    let name = std::fs::canonicalize(folder).ok().and_then(|path| path.file_name().and_then(|n| n.to_str()).map(str::to_owned)).unwrap_or_default();
    let listed = file::valid_id(&name);
    let theme = read(folder, if listed { &name } else { "theme" }).map_err(|e| format!("{FILE} could not be read: {e}"))??;
    let unlisted = (!listed).then(|| format!("Bento lists a theme only from a folder named in lowercase letters, digits and hyphens that is not one of its own themes' ids, and \"{name}\" is not."));
    match theme.problem.iter().cloned().chain(unlisted).collect::<Vec<_>>() {
        problems if problems.is_empty() => Ok(theme),
        problems => Err(problems.join(" ")),
    }
}

/// `theme` with a shader the editor made placed in a file it may write: its own, unless a
/// file of that name holds something its author wrote, which no save replaces.
fn placed(folder: &Path, theme: &Custom) -> Custom {
    let mut theme = theme.clone();
    let Some(shader) = theme.shader.as_mut().filter(|shader| shader.unsaved) else { return theme };
    let Some(name) = shader.file.clone().filter(|name| shader::valid_file(name)) else { return theme };
    let bentos = |path: &Path| match std::fs::read_to_string(path) {
        Ok(text) => text == *shader.source || shader::STARTERS.iter().any(|(.., source)| *source == text),
        Err(e) => e.kind() == io::ErrorKind::NotFound,
    };
    let stem = name.trim_end_matches(".wgsl");
    let free = std::iter::once(name.clone()).chain((2..100).map(|n| format!("{stem}-{n}.wgsl"))).find(|name| bentos(&folder.join(name)));
    shader.file = free.or(Some(name));
    theme
}

/// Keeps the format guide in the themes folder as this version of the app reads themes.
pub fn keep_guide(dir: &Path) {
    let (path, guide) = (dir.join("README.md"), super::guide::text());
    let ours = |held: &str| held.starts_with(super::guide::HEADING);
    match std::fs::read_to_string(&path) {
        Ok(held) if held == guide || !ours(&held) => {}
        Err(e) if e.kind() != io::ErrorKind::NotFound => {}
        _ => {
            let _ = replace(&path, &guide);
        }
    }
}

/// Writes a shader the editor made to its file in the theme's folder. A file already there
/// is its author's unless the editor changed the source.
fn keep_shader(folder: &Path, theme: &Custom, always: bool) -> io::Result<()> {
    let Some(shader) = &theme.shader else { return Ok(()) };
    let Some(name) = shader.file.as_deref().filter(|name| shader::valid_file(name) && !shader.source.is_empty()) else { return Ok(()) };
    let path = folder.join(name);
    if always || shader.unsaved || !path.exists() {
        replace(&path, &shader.source)?;
    }
    Ok(())
}

/// What a write to `path` builds on: nothing when no file is there, and an error when one is
/// there that cannot be read, since writing over it would lose what its author meant.
fn existing(path: &Path) -> io::Result<Option<String>> {
    let spoiled = |why: String| io::Error::new(io::ErrorKind::InvalidData, format!("{why} Fix or delete it first."));
    match text_of(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e),
        Ok(Err(why)) => Err(spoiled(why)),
        Ok(Ok(text)) if file::object(&text).is_none() => Err(spoiled(format!("{FILE} has a mistake in it."))),
        Ok(Ok(text)) => Ok(Some(text)),
    }
}

/// Every theme under `dir`, by name. A theme whose file cannot be read keeps what `last`, the
/// themes read before, held for it, and says why in `problem`.
pub fn load(dir: &Path, last: &[Custom]) -> Vec<Custom> {
    let mut themes = Vec::new();
    for entry in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let name = entry.file_name();
        let Some(id) = name.to_str().filter(|id| file::valid_id(id)) else { continue };
        let Ok(theme) = read(&entry.path(), id) else { continue };
        themes.push(theme.unwrap_or_else(|why| {
            let kept = last.iter().find(|t| t.id == id).cloned();
            Custom { problem: Some(why), unread: true, ..kept.unwrap_or_else(|| Custom::based_on(id.to_owned(), id.to_owned(), catalog::BENTO)) }
        }));
    }
    themes.sort_by(|a, b| (a.name.to_lowercase(), &a.id).cmp(&(b.name.to_lowercase(), &b.id)));
    themes
}

fn replace(path: &Path, text: &str) -> io::Result<()> {
    let dir = path.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(text.as_bytes())?;
    temp.persist(path)?;
    Ok(())
}

fn refused(id: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, format!("\"{id}\" cannot name a theme"))
}

/// Writes `theme` to its folder, over the colors of the file already there.
pub fn save(dir: &Path, theme: &Custom) -> io::Result<()> {
    if !file::valid_id(&theme.id) {
        return Err(refused(&theme.id));
    }
    let path = folder(dir, &theme.id).join(FILE);
    let before = existing(&path)?;
    let theme = &placed(&folder(dir, &theme.id), theme);
    // The shader first: a theme file never names a shader that is not there yet.
    keep_shader(&folder(dir, &theme.id), theme, false)?;
    replace(&path, &file::write(theme, before.as_deref()))
}

/// Removes theme `id`'s folder and all in it.
pub fn remove(dir: &Path, id: &str) -> io::Result<()> {
    if !file::valid_id(id) {
        return Err(refused(id));
    }
    match std::fs::remove_dir_all(folder(dir, id)) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Copies theme `from`'s folder to a new theme `to`, named `name`.
pub fn copy(dir: &Path, from: &Custom, to: &str, name: &str) -> io::Result<()> {
    if !file::valid_id(to) || !file::valid_id(&from.id) {
        return Err(refused(to));
    }
    let source = existing(&folder(dir, &from.id).join(FILE))?;
    let copy = Custom { id: to.to_owned(), name: name.to_owned(), problem: None, ..from.clone() };
    keep_shader(&folder(dir, to), &copy, true)?;
    // A shader that could not be read as text is still the theme's, and goes along as it is.
    if let Some(name) = copy.shader.as_ref().filter(|shader| shader.source.is_empty()).and_then(|shader| shader.file.as_deref()).filter(|name| shader::valid_file(name)) {
        let from = folder(dir, &from.id).join(name);
        if from.is_file() {
            std::fs::create_dir_all(folder(dir, to))?;
            std::fs::copy(from, folder(dir, to).join(name))?;
        }
    }
    replace(&folder(dir, to).join(FILE), &file::write(&copy, source.as_deref()))
}

/// Moves the themes of the one file they were all kept in (`mac_app`'s `custom-themes.json`)
/// to folders, each under the id it had, and returns their ids. The file is renamed once
/// every theme is written, so a failure is tried again on the next launch.
pub fn migrate(mac_app: &Path, dir: &Path) -> Vec<String> {
    let old = mac_app.join(LEGACY);
    let Ok(text) = std::fs::read_to_string(&old) else { return Vec::new() };
    let themes = custom::from_legacy(&text);
    let mut moved = Vec::new();
    for t in &themes {
        if !file::valid_id(&t.id) || folder(dir, &t.id).join(FILE).exists() {
            continue;
        }
        if save(dir, t).is_err() {
            return moved;
        }
        moved.push(t.id.clone());
    }
    let _ = std::fs::rename(&old, mac_app.join(format!("{LEGACY}.migrated")));
    moved
}

/// The ids of the themes Next Theme and Previous Theme go through.
pub fn rotation(dir: &Path) -> Vec<String> {
    let Ok(text) = std::fs::read_to_string(dir.join(ROTATION)) else { return Vec::new() };
    let v: Value = serde_json::from_str(&text).unwrap_or_default();
    let ids = v.get("themes").and_then(Value::as_array).into_iter().flatten();
    let mut out: Vec<String> = Vec::new();
    for id in ids.filter_map(Value::as_str) {
        if !out.iter().any(|o| o == id) {
            out.push(id.to_owned());
        }
    }
    out
}

pub fn save_rotation(dir: &Path, ids: &[String]) -> io::Result<()> {
    replace(&dir.join(ROTATION), &format!("{}\n", serde_json::to_string_pretty(&json!({ "version": 1, "themes": ids })).unwrap_or_default()))
}

/// The theme after `current` (before it, going back) among `all` that `starred` holds, or
/// among all of them when it holds fewer than two, since one theme is nothing to go through.
/// None when there is no other theme to show.
pub fn step<'a>(all: &[&'a str], starred: &[String], current: &str, forward: bool) -> Option<&'a str> {
    let any = all.iter().filter(|id| starred.iter().any(|s| s == *id)).count() > 1;
    let at = all.iter().position(|id| *id == current).unwrap_or(0);
    let n = all.len();
    (1..=n)
        .map(|i| all[if forward { (at + i) % n } else { (at + n - i % n) % n }])
        .find(|id| *id != current && (!any || starred.iter().any(|s| s == id)))
}

/// How long the folder is quiet before a change is acted on, so a save in several writes is
/// read once, and the longest a folder that never goes quiet is left unread.
const QUIET: Duration = Duration::from_millis(200);
const RESTLESS: Duration = Duration::from_secs(2);

/// Calls `changed` after anything under `dir` changes, for as long as the app runs.
pub fn watch(dir: PathBuf, changed: impl Fn() + Send + 'static) {
    std::thread::spawn(move || {
        let (tx, rx) = std::sync::mpsc::channel();
        let Ok(mut watcher) = rune_fs_watch::Watcher::new(move |_| {
            let _ = tx.send(());
        }) else {
            return;
        };
        if watcher.watch(&dir, rune_fs_watch::RecursiveMode::Recursive).is_err() {
            return;
        }
        // Whatever changed between the launch's read and the watch starting.
        changed();
        while rx.recv().is_ok() {
            let since = std::time::Instant::now();
            while since.elapsed() < RESTLESS && rx.recv_timeout(QUIET).is_ok() {}
            changed();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::custom::set;

    fn themes() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn saved_themes_come_back_by_name() {
        let dir = themes();
        let mut sea = Custom::based_on("sea".into(), "deep sea".into(), "nord");
        set(&mut sea.dark, 6, 0x123456);
        let ember = Custom::based_on("ember".into(), "Ember".into(), "bento");
        save(dir.path(), &ember).unwrap();
        save(dir.path(), &sea).unwrap();
        std::fs::create_dir(dir.path().join("Not A Theme")).unwrap();
        std::fs::create_dir(dir.path().join("empty")).unwrap();
        save_rotation(dir.path(), &["sea".into()]).unwrap();
        assert_eq!(load(dir.path(), &[]), vec![sea, ember]);
        assert!(load(&dir.path().join("missing"), &[]).is_empty());
    }

    #[test]
    fn a_broken_file_keeps_the_last_good_theme() {
        let dir = themes();
        let mut sea = Custom::based_on("sea".into(), "Sea".into(), "nord");
        set(&mut sea.dark, 0, 0x010203);
        save(dir.path(), &sea).unwrap();
        let good = load(dir.path(), &[]);
        let path = folder(dir.path(), "sea").join(FILE);
        let written = std::fs::read_to_string(&path).unwrap();
        std::fs::write(&path, "{ not json").unwrap();
        let broken = load(dir.path(), &good);
        assert_eq!((broken[0].dark.bg, broken[0].unread), (0x010203, true));
        assert!(broken[0].problem.as_deref().unwrap().contains("not valid JSON"));
        let cold = load(dir.path(), &[]);
        assert_eq!((cold[0].name.as_str(), cold[0].dark), ("sea", Custom::based_on("sea".into(), "sea".into(), "bento").dark));
        assert!(cold[0].problem.is_some());
        std::fs::write(&path, written).unwrap();
        assert_eq!(load(dir.path(), &broken), vec![sea]);
    }

    const RINGS: &str = "fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> { return bento_color(0u) * fract(length(uv) - t); }\n";

    fn shader_theme(dir: &Path, id: &str, source: &str) {
        std::fs::create_dir_all(folder(dir, id)).unwrap();
        std::fs::write(folder(dir, id).join("rings.wgsl"), source).unwrap();
        std::fs::write(folder(dir, id).join(FILE), r##"{"name":"Rings","scene":{"kind":"shader","file":"rings.wgsl","params":[0.5]}}"##).unwrap();
    }

    #[test]
    fn a_shader_is_read_from_the_themes_folder_and_never_written_back() {
        let dir = themes();
        shader_theme(dir.path(), "rings", RINGS);
        let rings = load(dir.path(), &[]).remove(0);
        let shader = rings.shader.clone().unwrap();
        assert_eq!((&*shader.source, shader.error.clone(), rings.problem.clone()), (RINGS, None, None));
        // The author changes the file while the editor holds the theme it read before.
        let path = folder(dir.path(), "rings").join("rings.wgsl");
        std::fs::write(&path, RINGS.replace("0u", "1u")).unwrap();
        save(dir.path(), &rings).unwrap();
        assert!(std::fs::read_to_string(&path).unwrap().contains("1u"), "a save keeps the author's file");
        assert_eq!(check(&folder(dir.path(), "rings")).unwrap().name, "Rings");
    }

    #[test]
    fn a_shader_the_editor_made_is_saved_and_copied_with_its_theme() {
        let dir = themes();
        let mut sea = Custom::based_on("sea".into(), "Sea".into(), "nord");
        sea.shader = Some(shader::Shader::starter(0, &sea.dark, &sea.light));
        save(dir.path(), &sea).unwrap();
        let path = folder(dir.path(), "sea").join(shader::FILE);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), shader::STARTERS[0].2);
        let read = load(dir.path(), &[]).remove(0);
        assert!(read.problem.is_none() && !read.shader.as_ref().unwrap().unsaved && read.shader.as_ref().unwrap().starter_index() == Some(0));
        copy(dir.path(), &read, "sea-copy", "Sea copy").unwrap();
        assert_eq!(std::fs::read_to_string(folder(dir.path(), "sea-copy").join(shader::FILE)).unwrap(), shader::STARTERS[0].2);
        assert_eq!(load(dir.path(), &[])[1].shader, read.shader);
        // Back to a still theme: the scene leaves the file, and the shader's own file is the author's to delete.
        save(dir.path(), &Custom { shader: None, ..read }).unwrap();
        assert!(load(dir.path(), &[])[0].motion().is_none() && path.exists());
    }

    #[test]
    fn a_starter_never_replaces_a_shader_its_author_wrote() {
        let dir = themes();
        let mut sea = Custom::based_on("sea".into(), "Sea".into(), "nord");
        sea.shader = Some(shader::Shader::starter(0, &sea.dark, &sea.light));
        save(dir.path(), &sea).unwrap();
        let own = folder(dir.path(), "sea").join(shader::FILE);
        // Another starter over an untouched one takes its place.
        sea.shader = Some(shader::Shader::starter(1, &sea.dark, &sea.light));
        save(dir.path(), &sea).unwrap();
        assert_eq!(std::fs::read_to_string(&own).unwrap(), shader::STARTERS[1].2);
        std::fs::write(&own, RINGS).unwrap();
        sea.shader = Some(shader::Shader::starter(2, &sea.dark, &sea.light));
        save(dir.path(), &sea).unwrap();
        assert_eq!(std::fs::read_to_string(&own).unwrap(), RINGS);
        let read = load(dir.path(), &[]).remove(0);
        let shader = read.shader.unwrap();
        assert_eq!((shader.file.as_deref(), shader.starter_index()), (Some("scene-2.wgsl"), Some(2)));
    }

    #[test]
    fn a_copy_takes_a_shader_that_could_not_be_read_and_a_check_names_a_folder_bento_skips() {
        let dir = themes();
        shader_theme(dir.path(), "rings", RINGS);
        std::fs::write(folder(dir.path(), "rings").join("rings.wgsl"), [0xff, 0xfe, 0x00]).unwrap();
        let rings = load(dir.path(), &[]).remove(0);
        assert!(rings.problem.as_deref().unwrap().contains("is not text"));
        copy(dir.path(), &rings, "rings-copy", "Rings copy").unwrap();
        assert_eq!(std::fs::read(folder(dir.path(), "rings-copy").join("rings.wgsl")).unwrap(), [0xff, 0xfe, 0x00]);
        shader_theme(dir.path(), "My Theme", RINGS);
        assert!(check(&dir.path().join("My Theme")).unwrap_err().contains("lists a theme only from a folder"));
    }

    #[test]
    fn a_shader_with_a_mistake_or_no_file_says_so_and_is_kept() {
        let dir = themes();
        shader_theme(dir.path(), "rings", "fn scene() {}");
        let broken = load(dir.path(), &[]).remove(0);
        assert!(broken.problem.as_deref().unwrap().contains("rings.wgsl does not compile"), "{:?}", broken.problem);
        assert!(check(&folder(dir.path(), "rings")).unwrap_err().contains("does not compile"));
        std::fs::remove_file(folder(dir.path(), "rings").join("rings.wgsl")).unwrap();
        let gone = load(dir.path(), &[]).remove(0);
        assert!(gone.problem.as_deref().unwrap().contains("rings.wgsl could not be read"), "{:?}", gone.problem);
        save(dir.path(), &gone).unwrap();
        let text = std::fs::read_to_string(folder(dir.path(), "rings").join(FILE)).unwrap();
        assert!(text.contains("rings.wgsl") && text.contains("0.5"), "saving colors keeps a scene whose shader is missing: {text}");
        assert!(check(&dir.path().join("nowhere")).is_err());
    }

    #[test]
    fn nothing_saves_over_a_file_it_could_not_read() {
        let dir = themes();
        let path = folder(dir.path(), "sea").join(FILE);
        std::fs::create_dir(folder(dir.path(), "sea")).unwrap();
        std::fs::write(&path, r##"{"name":"Sea","colors":{"dark":{"bg":"#010203"}},}"##).unwrap();
        let shown = load(dir.path(), &[]).remove(0);
        assert!(save(dir.path(), &shown).unwrap_err().to_string().contains("Fix or delete it first"));
        assert!(copy(dir.path(), &shown, "sea-copy", "Sea copy").is_err());
        assert!(std::fs::read_to_string(&path).unwrap().contains("#010203"));
        assert!(!folder(dir.path(), "sea-copy").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_pipe_named_like_a_theme_is_never_opened() {
        let dir = themes();
        std::fs::create_dir(folder(dir.path(), "pipe")).unwrap();
        let path = folder(dir.path(), "pipe").join(FILE);
        let name = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
        let read = load(dir.path(), &[]);
        assert!(read[0].unread && read[0].problem.as_deref().unwrap().contains("not a file"));
        assert!(save(dir.path(), &read[0]).is_err());
    }

    #[test]
    fn a_file_past_the_limit_is_not_read() {
        let dir = themes();
        std::fs::create_dir(dir.path().join("big")).unwrap();
        std::fs::write(folder(dir.path(), "big").join(FILE), format!("{{\"name\":\"{}\"}}", "x".repeat(file::MAX_BYTES as usize))).unwrap();
        assert!(load(dir.path(), &[])[0].problem.as_deref().unwrap().contains("larger than 256 KB"));
    }

    #[test]
    fn nothing_is_written_or_removed_outside_a_themes_folder() {
        let dir = themes();
        let inside = dir.path().join("themes");
        std::fs::create_dir(&inside).unwrap();
        std::fs::write(dir.path().join("keep"), "x").unwrap();
        for bad in ["..", "../keep", "", "nord", "A"] {
            assert!(remove(&inside, bad).is_err(), "{bad}");
            assert!(save(&inside, &Custom::based_on(bad.into(), "x".into(), "bento")).is_err(), "{bad}");
        }
        assert!(dir.path().join("keep").exists());
        assert!(remove(&inside, "never-made").is_ok());
    }

    #[test]
    fn a_copy_keeps_everything_but_the_name() {
        let dir = themes();
        std::fs::create_dir(dir.path().join("sea")).unwrap();
        std::fs::write(folder(dir.path(), "sea").join(FILE), r##"{"name":"Sea","base":"nord","scene":{"style":"waves"},"colors":{"dark":{"accent":"#123456"}}}"##).unwrap();
        let sea = load(dir.path(), &[]).remove(0);
        copy(dir.path(), &sea, "sea-copy", "Sea copy").unwrap();
        let both = load(dir.path(), &[]);
        assert_eq!(both[1], Custom { id: "sea-copy".into(), name: "Sea copy".into(), ..sea });
        let text = std::fs::read_to_string(folder(dir.path(), "sea-copy").join(FILE)).unwrap();
        assert!(text.contains("waves"));
    }

    #[test]
    fn the_one_file_becomes_folders_once() {
        let home = themes();
        let dir = home.path().join("themes");
        let old = home.path().join(LEGACY);
        std::fs::write(&old, r##"{"version":1,"themes":[{"id":"custom-1","name":"Ember","dark":{"bg":"#120d14","accent":"#ff5f8f"},"light":{}},{"id":"custom-BAD","name":"No folder can have this name"},{"id":"custom-4","name":"Sea","light":{"bg":"#101010","text":"#f0f0f0"}}]}"##).unwrap();
        assert_eq!(migrate(home.path(), &dir), ["custom-1", "custom-4"]);
        assert!(!old.exists() && home.path().join("custom-themes.json.migrated").exists());
        let read = load(&dir, &[]);
        assert_eq!(read.iter().map(|t| (t.id.as_str(), t.name.as_str())).collect::<Vec<_>>(), [("custom-1", "Ember"), ("custom-4", "Sea")]);
        assert_eq!((read[0].dark.bg, read[0].dark.accent, read[0].problem.clone()), (0x120d14, 0xff5f8f, None));
        assert_eq!((read[1].light.bg, read[1].light.text, read[1].problem.clone()), (0x101010, 0xf0f0f0, None), "a light variant that was dark stays as it was");
        assert!(migrate(home.path(), &dir).is_empty());
    }

    #[test]
    fn a_migration_never_overwrites_a_folder() {
        let home = themes();
        let dir = home.path().join("themes");
        let mut mine = Custom::based_on("custom-1".into(), "Edited since".into(), "bento");
        set(&mut mine.dark, 6, 0x00ff00);
        save(&dir, &mine).unwrap();
        std::fs::write(home.path().join(LEGACY), r##"{"themes":[{"id":"custom-1","name":"Old"}]}"##).unwrap();
        assert!(migrate(home.path(), &dir).is_empty());
        assert_eq!(load(&dir, &[]), vec![mine]);
    }

    #[test]
    fn a_theme_written_into_a_new_folder_is_noticed() {
        let dir = themes();
        let (tx, rx) = std::sync::mpsc::channel();
        watch(dir.path().to_owned(), move || {
            let _ = tx.send(());
        });
        // The watch starts on its own thread.
        std::thread::sleep(Duration::from_millis(300));
        save(dir.path(), &Custom::based_on("sea".into(), "Sea".into(), "nord")).unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(5)).is_ok(), "a new folder");
        while rx.recv_timeout(Duration::from_millis(600)).is_ok() {}
        std::fs::write(folder(dir.path(), "sea").join(FILE), r#"{"name":"Deep"}"#).unwrap();
        assert!(rx.recv_timeout(Duration::from_secs(5)).is_ok(), "a file inside a folder made after the watch began");
    }

    #[test]
    fn rotation_reads_what_it_wrote() {
        let dir = themes();
        assert!(rotation(dir.path()).is_empty());
        save_rotation(dir.path(), &["tide".into(), "sea".into()]).unwrap();
        assert_eq!(rotation(dir.path()), ["tide", "sea"]);
        std::fs::write(dir.path().join(ROTATION), r#"{"themes":["a","a",3,"b"]}"#).unwrap();
        assert_eq!(rotation(dir.path()), ["a", "b"]);
        std::fs::write(dir.path().join(ROTATION), "nope").unwrap();
        assert!(rotation(dir.path()).is_empty());
    }

    #[test]
    fn next_and_previous_go_round_the_starred_themes() {
        let all = ["a", "b", "c", "d"];
        let starred = |ids: &[&str]| ids.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        let (bd, none) = (starred(&["d", "b", "gone"]), starred(&[]));
        assert_eq!(step(&all, &bd, "b", true), Some("d"));
        assert_eq!(step(&all, &bd, "d", true), Some("b"));
        assert_eq!(step(&all, &bd, "b", false), Some("d"));
        assert_eq!(step(&all, &bd, "a", true), Some("b"), "from a theme outside the rotation");
        assert_eq!(step(&all, &bd, "c", false), Some("b"));
        assert_eq!(step(&all, &none, "d", true), Some("a"), "nothing starred goes through them all");
        assert_eq!(step(&all, &none, "a", false), Some("d"));
        assert_eq!(step(&all, &starred(&["gone"]), "a", true), Some("b"));
        assert_eq!(step(&all, &starred(&["b"]), "b", true), Some("c"), "one starred theme is no rotation");
        assert_eq!(step(&all, &starred(&["b", "b"]), "c", false), Some("b"));
        assert_eq!(step(&["a"], &none, "a", true), None);
        assert_eq!(step(&[], &none, "a", true), None);
    }
}
