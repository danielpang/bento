//! One custom theme as text: the `theme.json` in a folder named for the theme's id. The editor,
//! an agent and a person with a text editor all write this one format.

use serde_json::{Map, Value};

use super::catalog;
use super::custom::{self, Custom, STYLES};

pub const VERSION: u64 = 2;
pub const MAX_BYTES: u64 = 256 * 1024;
const ID_MAX: usize = 40;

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
    let mut theme = Custom::based_on(id.to_owned(), said("name").unwrap_or(id).to_owned(), base);
    theme.about = said("about").unwrap_or_default().to_owned();
    for dark in [true, false] {
        let mode = if dark { "dark" } else { "light" };
        let from = *theme.palette(dark);
        let colors = file.get("colors").and_then(|c| c.get(mode));
        let read = custom::palette_from(colors, &from, |key| problems.push(format!("colors.{mode}.{key} is not a color.")));
        // A palette of the wrong polarity would be lifted to unreadable by the contrast pass.
        let lighter = |hex: u32| super::c(hex).luminance();
        if (lighter(read.bg) > lighter(read.text)) == dark {
            problems.push(format!("The {mode} colors read as a {} theme, so the base theme's are used.", if dark { "light" } else { "dark" }));
        } else {
            *theme.palette_mut(dark) = read;
        }
    }
    theme.problem = (!problems.is_empty()).then(|| problems.join(" "));
    Ok(theme)
}

/// `theme` as its `theme.json`. Whatever `existing`, the file it replaces, holds that this
/// version does not read is kept, so saving colors never drops a part of the theme.
pub fn write(theme: &Custom, existing: Option<&str>) -> String {
    let mut file = existing.and_then(|t| serde_json::from_str::<Value>(t).ok()).and_then(|v| v.as_object().cloned()).unwrap_or_default();
    let base = Custom::based_on(String::new(), String::new(), &theme.base);
    file.insert("version".to_owned(), VERSION.into());
    file.insert("name".to_owned(), theme.name.clone().into());
    if theme.about.is_empty() {
        file.remove("about");
    } else {
        file.insert("about".to_owned(), theme.about.clone().into());
    }
    file.insert("base".to_owned(), theme.base.clone().into());
    let mut colors = Map::new();
    for dark in [true, false] {
        let (own, from) = (theme.palette(dark), base.palette(dark));
        let changed: Map<String, Value> = STYLES
            .iter()
            .enumerate()
            .filter(|(i, _)| custom::get(own, *i) != custom::get(from, *i))
            .map(|(i, (key, ..))| ((*key).to_owned(), custom::hex(custom::get(own, i)).into()))
            .collect();
        colors.insert(if dark { "dark" } else { "light" }.to_owned(), Value::Object(changed));
    }
    file.insert("colors".to_owned(), Value::Object(colors));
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
        let before = r##"{"version":2,"name":"Old","scene":{"style":"waves"},"colors":{"dark":{"bg":"#000000"}}}"##;
        let mut t = read("mine", before).unwrap();
        t.name = "New".into();
        let v: Value = serde_json::from_str(&write(&t, Some(before))).unwrap();
        assert_eq!(v["scene"]["style"], "waves");
        assert_eq!(v["name"], "New");
        assert_eq!(v["colors"]["dark"]["bg"], "#000000");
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
    fn a_palette_of_the_wrong_polarity_falls_back() {
        let t = read("mine", r##"{"colors":{"dark":{"bg":"#ffffff","text":"#000000"},"light":{"bg":"#fafafa"}}}"##).unwrap();
        let bento = Custom::based_on("mine".into(), "mine".into(), "bento");
        assert_eq!(t.dark, bento.dark);
        assert_eq!(t.light.bg, 0xfafafa);
        assert!(t.problem.unwrap().contains("dark colors read as a light theme"));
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
