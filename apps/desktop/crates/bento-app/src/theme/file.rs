//! One custom theme as text: the `theme.json` in a folder named for the theme's id. The editor,
//! an agent and a person with a text editor all write this one format.

use serde_json::{Map, Value};

use super::Motion;
use super::catalog;
use super::custom::{self, Custom, STYLES};
use super::{scene, shader};

pub const VERSION: u64 = 2;
pub const MAX_BYTES: u64 = 256 * 1024;
const ID_MAX: usize = 40;
const NAME_MAX: usize = 60;
const ABOUT_MAX: usize = 200;

/// One line of at most `max` characters: a name goes on cards, buttons and notices.
fn line(text: &str, max: usize) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(max).collect()
}

/// Whether `id` can name a theme's folder: lowercase letters, digits and hyphens, and not a
/// catalog theme's id.
pub fn valid_id(id: &str) -> bool {
    let plain = !id.is_empty() && id.len() <= ID_MAX && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    plain && !catalog::THEMES.iter().any(|t| t.id == id)
}

/// An id for a theme named `name` that `taken` does not hold.
pub fn free_id(name: &str, taken: impl Fn(&str) -> bool) -> String {
    let mut slug = String::new();
    for ch in name.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
        } else if !slug.is_empty() && !slug.ends_with('-') {
            slug.push('-');
        }
    }
    slug.truncate(ID_MAX - 4);
    let slug = slug.trim_end_matches('-');
    let slug = if slug.is_empty() { "theme" } else { slug };
    (1u32..)
        .map(|n| if n == 1 { slug.to_owned() } else { format!("{slug}-{n}") })
        .find(|id| valid_id(id) && !taken(id))
        .unwrap_or_default()
}

/// The theme in `text`, the `theme.json` of folder `id`. A color it leaves out is its base
/// theme's; one it gets wrong is too, and the theme says so in `problem`.
pub fn read(id: &str, text: &str) -> Result<Custom, String> {
    read_in(id, text, &|_| Err("the theme has no folder".to_owned()))
}

/// `read`, for a theme in a folder: `files` gives the text of another file in it.
pub fn read_in(id: &str, text: &str, files: &dyn Fn(&str) -> Result<String, String>) -> Result<Custom, String> {
    let v: Value = serde_json::from_str(text).map_err(|e| format!("theme.json is not valid JSON: {e}"))?;
    let Some(file) = v.as_object() else { return Err("theme.json must hold one JSON object.".to_owned()) };
    let said = |key: &str| file.get(key).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty());
    let mut problems = Vec::new();
    let base = match said("base") {
        Some(b) if catalog::THEMES.iter().any(|t| t.id == b) => b,
        Some(b) => {
            problems.push(format!("\"{b}\" is not one of Bento's themes, so it builds on Bento's own."));
            catalog::BENTO
        }
        None => catalog::BENTO,
    };
    let mut theme = Custom::based_on(id.to_owned(), line(said("name").unwrap_or(id), NAME_MAX), base);
    theme.about = line(said("about").unwrap_or_default(), ABOUT_MAX);
    let colors = file.get("colors");
    if colors.is_some_and(|c| !c.is_object()) {
        problems.push("colors must be an object holding dark and light.".to_owned());
    }
    for dark in [true, false] {
        let mode = if dark { "dark" } else { "light" };
        let from = *theme.palette(dark);
        let colors = colors.and_then(|c| c.get(mode));
        if colors.is_some_and(|c| !c.is_object()) {
            problems.push(format!("colors.{mode} must be an object of colors."));
        }
        *theme.palette_mut(dark) = custom::palette_from(colors, &from, |key| problems.push(format!("colors.{mode}.{key} is not a color.")));
    }
    match file.get("scene") {
        Some(v) if shader::is_shader(v) => theme.shader = Some(shader::read(v, files, &mut problems)),
        Some(v) => theme.scene = scene::read(v, &mut problems),
        None => {}
    }
    theme.problem = (!problems.is_empty()).then(|| problems.join(" "));
    Ok(theme)
}

/// The object in a `theme.json`, or none when it does not hold one.
pub fn object(text: &str) -> Option<Map<String, Value>> {
    serde_json::from_str::<Value>(text).ok()?.as_object().cloned()
}

/// `theme` as its `theme.json`. Whatever `existing`, the file it replaces, holds that this
/// version does not read is kept, so saving colors never drops a part of the theme.
pub fn write(theme: &Custom, existing: Option<&str>) -> String {
    let mut file = existing.and_then(object).unwrap_or_default();
    let base = Custom::based_on(String::new(), String::new(), &theme.base);
    let version = file.get("version").and_then(Value::as_u64).unwrap_or(0).max(VERSION);
    file.insert("version".to_owned(), version.into());
    file.insert("name".to_owned(), theme.name.clone().into());
    if theme.about.is_empty() {
        file.remove("about");
    } else {
        file.insert("about".to_owned(), theme.about.clone().into());
    }
    file.insert("base".to_owned(), theme.base.clone().into());
    let mut colors = file.get("colors").and_then(Value::as_object).cloned().unwrap_or_default();
    for dark in [true, false] {
        let (own, from, mode) = (theme.palette(dark), base.palette(dark), if dark { "dark" } else { "light" });
        let mut kept = colors.get(mode).and_then(Value::as_object).cloned().unwrap_or_default();
        for (i, (key, ..)) in STYLES.iter().enumerate() {
            if custom::get(own, i) == custom::get(from, i) {
                kept.remove(*key);
            } else {
                kept.insert((*key).to_owned(), custom::hex(custom::get(own, i)).into());
            }
        }
        colors.insert(mode.to_owned(), Value::Object(kept));
    }
    file.insert("colors".to_owned(), Value::Object(colors));
    let scene = match theme.motion() {
        Some(Motion::Shader(shader)) => Some(shader::written(shader, file.get("scene"))),
        Some(Motion::Style(look)) => Some(scene::written(&look, file.get("scene"))),
        // Only a scene this version could draw is one the person took away; any other is not
        // this version's to remove.
        None => file.get("scene").filter(|v| !shader::is_shader(v) && scene::read(v, &mut Vec::new()).is_none()).cloned(),
    };
    match scene {
        Some(scene) => drop(file.insert("scene".to_owned(), scene)),
        None => drop(file.remove("scene")),
    }
    let mut text = serde_json::to_string_pretty(&Value::Object(file)).unwrap_or_default();
    text.push('\n');
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::custom::set;

    #[test]
    fn a_written_theme_reads_back_the_same() {
        let mut t = Custom::based_on("ember".into(), "Ember".into(), "nord");
        t.about = "Warm".into();
        set(&mut t.dark, 6, 0xff5f8f);
        set(&mut t.light, 0, 0xfff4ec);
        let text = write(&t, None);
        assert_eq!(read("ember", &text), Ok(t));
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["colors"]["dark"], serde_json::json!({ "accent": "#ff5f8f" }), "only what differs from the base is written");
        assert_eq!(v["version"], 2);
    }

    #[test]
    fn a_theme_with_another_themes_colors_keeps_them_all() {
        let t = Custom::new("mine".into(), "Mine".into(), catalog::variants("dracula"));
        assert_eq!(read("mine", &write(&t, None)), Ok(t));
    }

    #[test]
    fn saving_keeps_what_this_version_does_not_read() {
        let before = r##"{"version":3,"name":"Old","scene":{"kind":"particles","source":"x"},"colors":{"wide":{"bg":"#111111"},"dark":{"bg":"#000000","glow":"#ff0000"}}}"##;
        let mut t = read("mine", before).unwrap();
        t.name = "New".into();
        let v: Value = serde_json::from_str(&write(&t, Some(before))).unwrap();
        assert_eq!(v["scene"]["source"], "x");
        assert_eq!((&v["version"], &v["colors"]["wide"]["bg"], &v["colors"]["dark"]["glow"]), (&serde_json::json!(3), &serde_json::json!("#111111"), &serde_json::json!("#ff0000")));
        assert_eq!(v["name"], "New");
        assert_eq!(v["colors"]["dark"]["bg"], "#000000");
    }

    #[test]
    fn a_scene_is_read_written_and_removed() {
        let text = r##"{"name":"Sea","scene":{"style":"waves","dark":{"speed":0.3}}}"##;
        let mut t = read("sea", text).unwrap();
        let look = t.scene.unwrap();
        assert_eq!((look.dark.get("speed"), t.problem.clone()), (Some(rune_fx::Value::Number(0.3)), None));
        assert_eq!(read("sea", &write(&t, Some(text))), Ok(t.clone()));
        t.scene = None;
        assert!(object(&write(&t, Some(text))).unwrap().get("scene").is_none());
        let text = r##"{"scene":{"style":"nope","dark":{"speed":1}}}"##;
        let mut broken = read("sea", text).unwrap();
        assert!(broken.scene.is_none() && broken.problem.clone().unwrap().contains("scene.style"));
        broken.name = "Sea".into();
        assert_eq!(object(&write(&broken, Some(text))).unwrap()["scene"]["dark"]["speed"], 1, "a scene that could not be read is not saved over");
    }

    #[test]
    fn a_file_says_only_what_differs() {
        let t = read("mine", r##"{"name":" Sea ","base":"nord","colors":{"dark":{"accent":"rgb(1, 2, 3)"}}}"##).unwrap();
        let nord = Custom::based_on("mine".into(), "Sea".into(), "nord");
        assert_eq!(t.name, "Sea");
        assert_eq!(t.dark.accent, 0x010203);
        assert_eq!(Custom { dark: nord.dark, ..t.clone() }, nord);
        assert_eq!(read("mine", "{}").unwrap(), Custom::based_on("mine".into(), "mine".into(), "bento"));
    }

    #[test]
    fn a_mistake_costs_only_itself_and_is_named() {
        assert!(read("mine", "{").unwrap_err().contains("not valid JSON"));
        assert!(read("mine", "[]").is_err());
        let t = read("mine", r##"{"base":"nope","colors":{"dark":{"text":"oops","bg":"#101010"},"light":{"accent":7}}}"##).unwrap();
        assert_eq!(t.base, "bento");
        assert_eq!(t.dark.bg, 0x101010);
        assert_eq!(t.dark.text, 0xededed);
        let why = t.problem.unwrap();
        assert!(why.contains("\"nope\"") && why.contains("colors.dark.text") && why.contains("colors.light.accent"), "{why}");
    }

    #[test]
    fn colors_in_the_wrong_place_are_named() {
        let why = |text: &str| read("mine", text).unwrap().problem.unwrap_or_default();
        assert!(why(r##"{"colors":"red"}"##).contains("colors must be an object"));
        assert!(why(r##"{"colors":{"dark":[]}}"##).contains("colors.dark must be an object"));
        assert!(why(r##"{"colors":{"light":{"background":"#ffffff"}}}"##).contains("colors.light.background is not a color"));
    }

    #[test]
    fn a_palette_a_person_chose_is_kept_whatever_its_polarity() {
        let t = read("mine", r##"{"colors":{"light":{"bg":"#101010","text":"#f0f0f0"}}}"##).unwrap();
        assert_eq!((t.light.bg, t.light.text, t.problem.clone()), (0x101010, 0xf0f0f0, None));
        assert_eq!(read("mine", &write(&t, None)), Ok(t));
    }

    #[test]
    fn a_name_is_one_short_line() {
        let text = serde_json::json!({ "name": format!("A\nlong {}", "x".repeat(500)), "about": "y".repeat(500) }).to_string();
        let t = read("mine", &text).unwrap();
        assert!(t.name.starts_with("A long x") && t.name.chars().count() == 60);
        assert_eq!(t.about.chars().count(), 200);
    }

    #[test]
    fn ids_are_folder_names() {
        assert!(valid_id("my-theme-2"));
        for bad in ["", "My", "a b", "a/b", "..", "nord", "bento", &"a".repeat(41)] {
            assert!(!valid_id(bad), "{bad}");
        }
        assert_eq!(free_id("My Théme!", |_| false), "my-th-me");
        assert_eq!(free_id("Nord", |_| false), "nord-2");
        assert_eq!(free_id("", |_| false), "theme");
        assert_eq!(free_id("Sea", |id| id == "sea" || id == "sea-2"), "sea-3");
        assert!(valid_id(&free_id(&"long name ".repeat(20), |_| false)));
    }
}
