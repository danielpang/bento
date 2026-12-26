//! Themes a person makes: a name and a dark and a light palette. `file` reads and writes one,
//! and `library` keeps them in the app's data folder.

use serde_json::Value;

use super::catalog::Palette;

/// Every color a custom theme sets: its key in the file, its name in the editor, and what it paints.
pub const STYLES: [(&str, &str, &str); 11] = [
    ("bg", "Background", "The window behind everything"),
    ("panel", "Sidebar", "Sidebars, drawers and settings panels"),
    ("raised", "Cards", "Cards, fields and menus"),
    ("line", "Borders", "Dividers and outlines"),
    ("text", "Text", "Titles and body text"),
    ("dim", "Secondary text", "Labels, hints and timestamps"),
    ("accent", "Accent", "The primary key, selection and links"),
    ("blue", "Running", "Agents at work and focus rings"),
    ("green", "Succeeded", "Finished runs and merged work"),
    ("red", "Failed", "Errors and failed runs"),
    ("yellow", "Waiting", "Cards waiting on a person"),
];

pub fn get(p: &Palette, i: usize) -> u32 {
    match i {
        0 => p.bg,
        1 => p.panel,
        2 => p.raised,
        3 => p.line,
        4 => p.text,
        5 => p.dim.unwrap_or_else(|| super::to_hex(super::mix(super::c(p.text), super::c(p.bg), 0.3))),
        6 => p.accent,
        7 => p.blue,
        8 => p.green,
        9 => p.red,
        _ => p.yellow,
    }
}

pub fn set(p: &mut Palette, i: usize, v: u32) {
    match i {
        0 => p.bg = v,
        1 => p.panel = v,
        2 => p.raised = v,
        3 => p.line = v,
        4 => p.text = v,
        5 => p.dim = Some(v),
        6 => p.accent = v,
        7 => p.blue = v,
        8 => p.green = v,
        9 => p.red = v,
        _ => p.yellow = v,
    }
}

#[derive(Clone, PartialEq, Debug)]
pub struct Custom {
    /// Its folder's name (`file::valid_id`), never one of the catalog's ids.
    pub id: String,
    pub name: String,
    pub about: String,
    /// The catalog theme whose colors stand in for any its file leaves out.
    pub base: String,
    pub dark: Palette,
    pub light: Palette,
    /// Its moving background, when it is one of the fills Bento draws.
    pub scene: Option<super::scene::Look>,
    /// Its moving background, when its author wrote it. A theme has this or `scene`, never both.
    pub shader: Option<super::shader::Shader>,
    /// Why its file could not be used as written, for its card.
    pub problem: Option<String>,
    /// Its file could not be read at all, so these are not its colors and nothing may save over it.
    pub unread: bool,
}

/// The ids of themes made before each had a folder.
const PREFIX: &str = "custom-";

impl Custom {
    /// A theme named `name` with `from`'s colors, each written out so the editor shows them all.
    pub fn new(id: String, name: String, from: (Palette, Palette)) -> Custom {
        let full = |p: Palette| Palette { dim: Some(get(&p, 5)), ..p };
        Custom { id, name, about: String::new(), base: super::catalog::BENTO.to_owned(), dark: full(from.0), light: full(from.1), scene: None, shader: None, problem: None, unread: false }
    }

    /// A theme with catalog theme `base`'s colors. The base's scene is not part of it: a file
    /// says its own, so a still theme can build on an animated one.
    pub fn based_on(id: String, name: String, base: &str) -> Custom {
        let base = super::catalog::find(base).id;
        Custom { base: base.to_owned(), ..Custom::new(id, name, super::catalog::variants(base)) }
    }

    pub fn palette(&self, dark: bool) -> &Palette {
        if dark { &self.dark } else { &self.light }
    }

    pub fn motion(&self) -> Option<super::Motion<'_>> {
        match (&self.shader, self.scene) {
            (Some(shader), _) => Some(super::Motion::Shader(shader)),
            (None, look) => look.map(super::Motion::Style),
        }
    }

    pub fn palette_mut(&mut self, dark: bool) -> &mut Palette {
        if dark { &mut self.dark } else { &mut self.light }
    }
}

pub fn hex(v: u32) -> String {
    format!("#{v:06x}")
}

/// A color as a person might paste it: `#rgb`, `#rrggbb` (the `#` optional), `rgb(r, g, b)`,
/// or three numbers from 0 to 255 split by commas or spaces.
pub fn parse(code: &str) -> Option<u32> {
    let t = code.trim().to_ascii_lowercase();
    let body = t.strip_prefix("rgba").or_else(|| t.strip_prefix("rgb")).map(|r| r.trim().trim_start_matches('(').trim_end_matches(')'));
    let numbers: Vec<&str> = body.unwrap_or(&t).split(|c: char| c == ',' || c.is_whitespace()).filter(|p| !p.is_empty()).collect();
    if numbers.len() == 3 || (body.is_some() && numbers.len() == 4) {
        let mut v = 0u32;
        for n in &numbers[..3] {
            v = (v << 8) | n.parse::<u8>().ok()? as u32;
        }
        return Some(v);
    }
    if body.is_some() {
        return None;
    }
    let h = t.strip_prefix('#').unwrap_or(&t);
    if !h.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    match h.len() {
        6 => u32::from_str_radix(h, 16).ok(),
        3 => {
            let d: Vec<u32> = h.chars().filter_map(|c| c.to_digit(16)).collect();
            Some(d.iter().fold(0, |v, x| (v << 8) | (x * 17)))
        }
        _ => None,
    }
}

/// A palette from a file; a color it lacks or cannot read is `fallback`'s. `unread` is told
/// each key whose value is not a color, and each key that names no color.
pub fn palette_from(v: Option<&Value>, fallback: &Palette, mut unread: impl FnMut(&str)) -> Palette {
    let mut p = *fallback;
    for key in v.and_then(Value::as_object).into_iter().flat_map(|m| m.keys()) {
        if !STYLES.iter().any(|(k, ..)| k == key) {
            unread(key);
        }
    }
    for (i, (key, ..)) in STYLES.iter().enumerate() {
        match v.and_then(|v| v.get(*key)) {
            None => {}
            Some(c) => match c.as_str().and_then(parse) {
                Some(c) => set(&mut p, i, c),
                None => unread(key),
            },
        }
    }
    p
}

/// The themes in `custom-themes.json`, the one file every custom theme was kept in before
/// each had a folder.
pub fn from_legacy(text: &str) -> Vec<Custom> {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return Vec::new() };
    let (dark, light) = super::catalog::variants(super::catalog::BENTO);
    let mut out: Vec<Custom> = Vec::new();
    for t in v.get("themes").and_then(Value::as_array).into_iter().flatten() {
        let Some(id) = t.get("id").and_then(Value::as_str).filter(|id| id.starts_with(PREFIX)) else { continue };
        if out.iter().any(|c| c.id == id) {
            continue;
        }
        let name = t.get("name").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty()).unwrap_or("Custom");
        let base = Custom::new(id.to_owned(), name.to_owned(), (dark, light));
        out.push(Custom { dark: palette_from(t.get("dark"), &base.dark, |_| {}), light: palette_from(t.get("light"), &base.light, |_| {}), ..base });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_people_paste() {
        assert_eq!(parse("#FF8A3D"), Some(0xff8a3d));
        assert_eq!(parse("ff8a3d"), Some(0xff8a3d));
        assert_eq!(parse("#f80"), Some(0xff8800));
        assert_eq!(parse("rgb(255, 138, 61)"), Some(0xff8a3d));
        assert_eq!(parse("rgba(255,138,61,0.5)"), Some(0xff8a3d));
        assert_eq!(parse("255 138 61"), Some(0xff8a3d));
        assert_eq!(parse("255, 138, 61"), Some(0xff8a3d));
        assert_eq!(parse("256, 0, 0"), None);
        assert_eq!(parse("#ff8a3"), None);
        assert_eq!(parse("rgb(1, 2)"), None);
        assert_eq!(parse(""), None);
    }

    #[test]
    fn a_damaged_legacy_file_loses_only_what_it_damaged() {
        assert!(from_legacy("not json").is_empty());
        let t = from_legacy(r##"{"themes":[{"id":"custom-2","name":"","dark":{"bg":"#010203","text":"oops"}},{"id":"nord"}]}"##);
        assert_eq!(t.len(), 1);
        assert_eq!(t[0].name, "Custom");
        assert_eq!(t[0].dark.bg, 0x010203);
        assert_eq!(t[0].dark.text, 0xededed);
    }
}
