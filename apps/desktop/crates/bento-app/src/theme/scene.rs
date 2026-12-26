//! The moving picture an animated theme draws behind the window: a rune-fx fill with a dark and
//! a light version. A theme file says one as `scene`, and Bento's own are written the same way.

use rune_fx::*;
use serde_json::{Map, Value as Json};

use super::catalog::Palette;
use super::custom;

/// A scene as drawn: one fill for each variant.
#[derive(Clone, Copy, PartialEq, Debug)]
pub struct Look {
    pub dark: FillParams,
    pub light: FillParams,
}

impl Look {
    pub fn fill(&self, dark: bool) -> FillParams {
        if dark { self.dark } else { self.light }
    }

    pub fn fill_mut(&mut self, dark: bool) -> &mut FillParams {
        if dark { &mut self.dark } else { &mut self.light }
    }
}

/// Whether a fill can be a background: nothing is drawn behind one, and it has no picture.
pub fn stands_alone(fill: &FillParams) -> bool {
    let cost = Fx::fill(*fill).cost();
    !cost.backdrop && !cost.source
}

/// The styles a scene can be, in the order a picker shows them: the fills made to cover a
/// surface. The rest are materials for a shape, or glass over what is behind it.
const STYLES: [&str; 8] = ["mesh_gradient", "waves", "swirl", "metaballs", "voronoi", "grain_gradient", "halftone", "dither"];

pub fn styles() -> impl Iterator<Item = &'static StyleInfo> {
    STYLES.iter().filter_map(|id| fill_style(id))
}

/// One color of a fill: a color param (`i` 0), or stop `i` of a list of them.
pub fn color(fill: &FillParams, id: &str, i: usize) -> Option<Rgb> {
    match fill.get(id)? {
        Value::Color(c) if i == 0 => Some(c),
        Value::Colors(stops) => stops.as_slice().get(i).copied(),
        _ => None,
    }
}

pub fn set_color(fill: &mut FillParams, id: &str, i: usize, c: Rgb) -> bool {
    let v = match fill.get(id) {
        Some(Value::Color(_)) if i == 0 => Value::Color(c),
        Some(Value::Colors(stops)) if i < stops.len() => {
            let mut all = stops.as_slice().to_vec();
            all[i] = c;
            Value::Colors(Stops::new(&all))
        }
        _ => return false,
    };
    fill.set(id, v)
}

/// A background's pace: rune-fx's own speeds suit a button, and pull the eye behind a window.
const CALM: f32 = 0.12;

/// `style` painted in a theme's own colors, as a scene to start from.
pub fn in_colors(style: &StyleInfo, dark: &Palette, light: &Palette) -> Look {
    let variant = |p: &Palette| {
        let (bg, toward) = (super::c(p.bg), |hex: u32, f: f32| rgb(super::to_hex(super::mix(super::c(p.bg), super::c(hex), f))));
        let ramp = [rgb(super::to_hex(bg)), toward(p.accent, 0.55), rgb(p.panel), toward(p.blue, 0.55), rgb(p.raised), toward(p.green, 0.45)];
        let mut fill = style.default_fill();
        for param in style.params {
            let v = match (param.kind, fill.get(param.id)) {
                (ParamKind::Colors { .. }, Some(Value::Colors(now))) => Value::Colors(Stops::new(&ramp[..now.len().min(ramp.len())])),
                (ParamKind::Color, _) if param.id == "base" => Value::Color(ramp[0]),
                (ParamKind::Color, _) => Value::Color(ramp[1]),
                (ParamKind::Number { unit: Unit::PerSecond, .. }, _) if param.id == "speed" => Value::Number(CALM),
                // A dither or a halftone moves only when it reads noise.
                (ParamKind::Choice(all), _) if param.id == "input" => match all.iter().position(|c| c.id == "noise") {
                    Some(noise) => Value::Choice(noise),
                    None => continue,
                },
                _ => continue,
            };
            fill.set(param.id, v);
        }
        fill
    };
    Look { dark: variant(dark), light: variant(light) }
}

fn number(x: f32) -> Json {
    // The shortest text that reads back as the same f32, so a file says 0.12 and not 0.11999999.
    x.to_string().parse::<f64>().ok().and_then(serde_json::Number::from_f64).map_or(Json::Null, Json::Number)
}

fn point(p: [f32; 2]) -> Json {
    Json::Array(vec![number(p[0]), number(p[1])])
}

fn hex(c: Rgb) -> Json {
    custom::hex(c.hex()).into()
}

fn said(kind: &ParamKind, v: Value) -> Json {
    match (v, kind) {
        (Value::Number(x), _) => number(x),
        (Value::Count(n), _) => n.into(),
        (Value::Toggle(b), _) => b.into(),
        (Value::Choice(i), ParamKind::Choice(all)) => all.get(i).map_or(Json::Null, |c| c.id.into()),
        (Value::Choice(_), _) => Json::Null,
        (Value::Color(c), _) => hex(c),
        (Value::Colors(s), _) => s.as_slice().iter().map(|c| hex(*c)).collect(),
        (Value::Point(p), _) => point(p),
        (Value::Points(all), _) => all.iter().map(|p| point(*p)).collect(),
    }
}

fn read_color(v: &Json) -> Option<Rgb> {
    v.as_str().and_then(custom::parse).map(rgb)
}

fn read_point(v: &Json) -> Option<[f32; 2]> {
    match v.as_array()?.as_slice() {
        [x, y] => Some([(x.as_f64()? as f32).clamp(0.0, 1.0), (y.as_f64()? as f32).clamp(0.0, 1.0)]),
        _ => None,
    }
}

/// What `v` sets a param of `kind` to, or what it should have been. A number's range in the
/// catalog is what a slider offers, not a limit, so a file may go past it; a count is a limit.
fn heard(kind: &ParamKind, v: &Json, now: Option<Value>) -> Result<Value, String> {
    match kind {
        ParamKind::Number { .. } => v.as_f64().map(|x| Value::Number(x as f32)).filter(|x| matches!(x, Value::Number(x) if x.is_finite())).ok_or_else(|| "must be a number".to_owned()),
        ParamKind::Count { min, max } => v.as_u64().map(|n| Value::Count((n.min(u64::from(*max)) as u32).max(*min))).ok_or_else(|| "must be a whole number".to_owned()),
        ParamKind::Toggle => v.as_bool().map(Value::Toggle).ok_or_else(|| "must be true or false".to_owned()),
        ParamKind::Choice(all) => {
            let one_of = || format!("must be one of {}", all.iter().map(|c| c.id).collect::<Vec<_>>().join(", "));
            v.as_str().and_then(|id| all.iter().position(|c| c.id == id)).map(Value::Choice).ok_or_else(one_of)
        }
        ParamKind::Color => read_color(v).map(Value::Color).ok_or_else(|| "must be a color".to_owned()),
        ParamKind::Colors { min, max } => {
            let wrong = || format!("must be a list of {min} to {max} colors");
            let list = v.as_array().filter(|l| (*min..=*max).contains(&l.len())).ok_or_else(wrong)?;
            list.iter().map(read_color).collect::<Option<Vec<Rgb>>>().map(|c| Value::Colors(Stops::new(&c))).ok_or_else(wrong)
        }
        ParamKind::Point => read_point(v).map(Value::Point).ok_or_else(|| "must be two numbers from 0 to 1".to_owned()),
        ParamKind::Points { max } => {
            let wrong = || format!("must be a list of at most {max} points, each two numbers from 0 to 1");
            let list = v.as_array().filter(|l| l.len() <= *max).ok_or_else(wrong)?;
            let mut all = match now {
                Some(Value::Points(p)) => p,
                _ => [[0.5; 2]; MAX_STOPS],
            };
            for (slot, p) in all.iter_mut().zip(list) {
                *slot = read_point(p).ok_or_else(wrong)?;
            }
            Ok(Value::Points(all))
        }
    }
}

const KEYS: [&str; 5] = ["kind", "style", "intensity", "dark", "light"];

/// Whether `v` is a scene this reader is the judge of, so one a newer Bento wrote is left alone.
pub fn is_style(v: &Json) -> bool {
    v.get("kind").is_none_or(|k| k == "style")
}

/// The scene a theme file's `scene` says. A setting it leaves out is the style's own, light
/// starts from dark, and each mistake is named in `problems` and costs only itself. None when
/// there is no style to draw.
pub fn read(v: &Json, problems: &mut Vec<String>) -> Option<Look> {
    let Some(scene) = v.as_object() else {
        problems.push("scene must be an object.".to_owned());
        return None;
    };
    if !is_style(v) {
        problems.push(format!("This version of Bento does not draw a scene of kind {}.", scene["kind"]));
        return None;
    }
    let Some(style) = scene.get("style").and_then(Json::as_str).and_then(|id| styles().find(|s| s.id == id)) else {
        problems.push(format!("scene.style must be one of {}.", styles().map(|s| s.id).collect::<Vec<_>>().join(", ")));
        return None;
    };
    for key in scene.keys().filter(|k| !KEYS.contains(&k.as_str())) {
        problems.push(format!("scene.{key} is not part of a scene."));
    }
    let mut fill = style.default_fill();
    match scene.get("intensity") {
        None => {}
        Some(Json::Number(n)) => fill.intensity = (n.as_f64().unwrap_or(1.0) as f32).clamp(0.0, 1.0),
        Some(_) => problems.push("scene.intensity must be a number.".to_owned()),
    }
    let mut variant = |mode: &str, from: FillParams| {
        let mut fill = from;
        let settings = match scene.get(mode) {
            None => return fill,
            Some(Json::Object(o)) => o,
            Some(_) => {
                problems.push(format!("scene.{mode} must be an object of settings."));
                return fill;
            }
        };
        for (key, v) in settings {
            let Some(param) = style.params.iter().find(|p| p.id == key) else {
                problems.push(format!("scene.{mode}.{key} is not a setting of {}.", style.name));
                continue;
            };
            match heard(&param.kind, v, fill.get(key)) {
                Ok(value) => {
                    let mut next = fill;
                    if next.set(key, value) && stands_alone(&next) {
                        fill = next;
                    } else {
                        problems.push(format!("scene.{mode}.{key} cannot be {v}: a background has nothing behind it to read."));
                    }
                }
                Err(why) => problems.push(format!("scene.{mode}.{key} {why}.")),
            }
        }
        fill
    };
    let dark = variant("dark", fill);
    let light = variant("light", dark);
    Some(Look { dark, light })
}

/// `look` as the `scene` of a file that held `existing`. A scene that already says `look` is
/// left as written, and one of the same style keeps what this version does not read in it.
pub fn written(look: &Look, existing: Option<&Json>) -> Json {
    let Some(old) = existing.filter(|v| is_style(v)) else { return write(look) };
    if read(old, &mut Vec::new()) == Some(*look) {
        return old.clone();
    }
    let mut new = write(look);
    let style = look.dark.info();
    if old.get("style").and_then(Json::as_str) != Some(style.id) {
        return new;
    }
    let unread = |from: Option<&Json>, known: &dyn Fn(&str) -> bool| from.and_then(Json::as_object).into_iter().flatten().filter(|(k, _)| !known(k)).map(|(k, v)| (k.clone(), v.clone())).collect::<Vec<_>>();
    let setting = |key: &str| style.params.iter().any(|p| p.id == key);
    for mode in ["dark", "light"] {
        let kept = unread(old.get(mode), &setting);
        new[mode].as_object_mut().into_iter().for_each(|o| o.extend(kept.clone()));
    }
    let kept = unread(Some(old), &|key| KEYS.contains(&key));
    new.as_object_mut().into_iter().for_each(|o| o.extend(kept.clone()));
    new
}

/// `look` as a theme file says it: every setting of the dark fill, and of the light one only
/// what differs.
pub fn write(look: &Look) -> Json {
    let style = look.dark.info();
    let settings = |fill: &FillParams, from: Option<&FillParams>| {
        let mut out = Map::new();
        for p in style.params {
            let v = fill.get(p.id);
            if from.is_none_or(|f| f.get(p.id) != v) {
                out.extend(v.map(|v| (p.id.to_owned(), said(&p.kind, v))));
            }
        }
        Json::Object(out)
    };
    let mut out = Map::new();
    out.insert("style".to_owned(), style.id.into());
    if look.dark.intensity != 1.0 {
        out.insert("intensity".to_owned(), number(look.dark.intensity));
    }
    out.insert("dark".to_owned(), settings(&look.dark, None));
    out.insert("light".to_owned(), settings(&look.light, Some(&look.dark)));
    Json::Object(out)
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scene {
    Daybreak,
    Tide,
    Ink,
    Riso,
    Lava,
    Arcade,
    Acrylic,
    Marble,
    Oil,
}

impl Scene {
    pub const ALL: [Scene; 9] =
        [Scene::Daybreak, Scene::Tide, Scene::Ink, Scene::Riso, Scene::Lava, Scene::Arcade, Scene::Acrylic, Scene::Marble, Scene::Oil];

    /// The scene as a theme file would say it.
    fn text(self) -> &'static str {
        match self {
            Scene::Daybreak => include_str!("scenes/daybreak.json"),
            Scene::Tide => include_str!("scenes/tide.json"),
            Scene::Ink => include_str!("scenes/ink.json"),
            Scene::Riso => include_str!("scenes/riso.json"),
            Scene::Lava => include_str!("scenes/lava.json"),
            Scene::Arcade => include_str!("scenes/arcade.json"),
            Scene::Acrylic => include_str!("scenes/acrylic.json"),
            Scene::Marble => include_str!("scenes/marble.json"),
            Scene::Oil => include_str!("scenes/oil.json"),
        }
    }

    pub fn look(self) -> Look {
        static LOOKS: std::sync::OnceLock<[Look; 9]> = std::sync::OnceLock::new();
        let read = |s: Scene| serde_json::from_str(s.text()).ok().and_then(|v| read(&v, &mut Vec::new())).expect("a built-in scene reads");
        LOOKS.get_or_init(|| Scene::ALL.map(read))[Scene::ALL.iter().position(|s| *s == self).unwrap_or(0)]
    }

    /// What a card says the theme's background is.
    pub fn about(self) -> &'static str {
        match self {
            Scene::Daybreak => "A slow gradient of cobalt and orange",
            Scene::Tide => "Bands of water that roll and sway",
            Scene::Ink => "Ink stirred slowly through water",
            Scene::Riso => "Print dots that breathe, in two inks",
            Scene::Lava => "Glossy blobs that drift and merge",
            Scene::Arcade => "Drifting pixels in four shades",
            Scene::Acrylic => "Poured paint in teal, magenta and gold",
            Scene::Marble => "Veins of pigment folding through stone",
            Scene::Oil => "Oil on dark water, slowly turning",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn heard(text: &str) -> (Option<Look>, String) {
        let mut problems = Vec::new();
        let look = read(&serde_json::from_str(text).unwrap(), &mut problems);
        (look, problems.join(" "))
    }

    #[test]
    fn every_built_in_scene_reads_clean_and_writes_itself() {
        for s in Scene::ALL {
            let (look, problems) = heard(s.text());
            assert_eq!((look, problems.as_str()), (Some(s.look()), ""), "{s:?}");
            assert_eq!(write(&s.look()), serde_json::from_str::<Json>(s.text()).unwrap(), "{s:?}");
        }
    }

    #[test]
    fn every_style_reads_back_what_it_wrote() {
        for style in styles() {
            for preset in style.presets.iter().filter(|p| stands_alone(&p.fill())) {
                let mut look = Look { dark: preset.fill(), light: style.default_fill() };
                look.dark.intensity = 0.37;
                look.light.intensity = 0.37;
                assert_eq!(heard(&write(&look).to_string()), (Some(look), String::new()), "{} {}", style.id, preset.id);
            }
        }
    }

    #[test]
    fn light_starts_from_dark_and_a_left_out_setting_is_the_styles_own() {
        let (look, problems) = heard(r##"{"style":"swirl","intensity":0.5,"dark":{"speed":0.2,"colors":["#000000","#ff0000"]},"light":{"colors":["#ffffff","rgb(255, 0, 0)"]}}"##);
        let look = look.unwrap();
        assert_eq!(problems, "");
        let own = fill_style("swirl").unwrap().default_fill();
        assert_eq!((look.dark.get("speed"), look.light.get("speed"), look.dark.get("warp")), (Some(Value::Number(0.2)), Some(Value::Number(0.2)), own.get("warp")));
        assert_eq!(look.light.get("colors"), Some(Value::Colors(Stops::hex(&[0xffffff, 0xff0000]))));
        assert_eq!((look.dark.intensity, look.light.intensity), (0.5, 0.5));
    }

    #[test]
    fn a_mistake_costs_only_itself_and_is_named() {
        let (look, why) = heard(r##"{"style":"waves","glow":1,"intensity":"high","dark":{"speed":"fast","frequency":2,"wobble":1,"colors":["#000000"]},"light":[]}"##);
        let look = look.unwrap();
        assert_eq!(look.dark.get("frequency"), Some(Value::Number(2.0)));
        assert_eq!(look.dark.get("speed"), fill_style("waves").unwrap().default_fill().get("speed"));
        for part in ["scene.glow is not part", "scene.intensity must be a number", "scene.dark.speed must be a number", "scene.dark.wobble is not a setting of Waves", "scene.dark.colors must be a list of 2 to 6 colors", "scene.light must be an object"] {
            assert!(why.contains(part), "{part}: {why}");
        }
    }

    #[test]
    fn a_scene_with_nothing_to_draw_is_none_and_says_why() {
        assert!(heard("[]").1.contains("must be an object"));
        assert!(heard(r#"{"style":"fluted_glass"}"#).1.contains("scene.style must be one of mesh_gradient, waves"));
        assert!(heard(r#"{"dark":{}}"#).1.contains("scene.style must be one of"));
        let (look, why) = heard(r#"{"kind":"shader","source":"fn scene() {}"}"#);
        assert!(look.is_none() && why.contains("kind \"shader\""), "{why}");
    }

    #[test]
    fn a_background_never_reads_what_is_behind_it() {
        for input in ["backdrop", "image"] {
            let (look, why) = heard(&format!(r#"{{"style":"dither","dark":{{"input":"{input}"}}}}"#));
            assert!(stands_alone(&look.unwrap().dark));
            assert!(why.contains("scene.dark.input cannot be"), "{why}");
        }
    }

    #[test]
    fn a_style_starts_in_the_themes_colors_and_stands_alone() {
        let (dark, light) = crate::theme::catalog::variants("nord");
        for style in styles() {
            let look = in_colors(style, &dark, &light);
            assert!(stands_alone(&look.dark) && stands_alone(&look.light), "{}", style.id);
            assert_eq!(heard(&write(&look).to_string()), (Some(look), String::new()), "{}", style.id);
            let first = style.params.iter().find(|p| matches!(p.kind, ParamKind::Colors { .. } | ParamKind::Color)).expect("every style has a color");
            assert_ne!(color(&look.dark, first.id, 0), color(&look.light, first.id, 0), "{}", style.id);
        }
    }

    #[test]
    fn saving_a_scene_keeps_what_this_version_does_not_read() {
        let old: Json = serde_json::from_str(r##"{"style":"waves","glow":2,"dark":{"speed":0.3,"shimmer":1},"light":{"shimmer":2}}"##).unwrap();
        let mut look = read(&old, &mut Vec::new()).unwrap();
        assert_eq!(written(&look, Some(&old)), old, "a scene nobody changed is left as written");
        look.dark.set("speed", Value::Number(0.5));
        look.light.set("speed", Value::Number(0.5));
        let new = written(&look, Some(&old));
        assert_eq!((&new["glow"], &new["dark"]["shimmer"], &new["light"]["shimmer"], &new["dark"]["speed"]), (&Json::from(2), &Json::from(1), &Json::from(2), &Json::from(0.5)));
        assert_eq!(read(&new, &mut Vec::new()), Some(look));
        let swirl = in_colors(fill_style("swirl").unwrap(), &crate::theme::catalog::variants("nord").0, &crate::theme::catalog::variants("nord").1);
        assert_eq!(written(&swirl, Some(&old)), write(&swirl), "another style's leftovers mean nothing");
    }

    #[test]
    fn dots_and_pixels_start_moving() {
        let (dark, light) = crate::theme::catalog::variants("nord");
        for id in ["dither", "halftone"] {
            let look = in_colors(fill_style(id).unwrap(), &dark, &light);
            assert_eq!(said(&look.dark.info().params.iter().find(|p| p.id == "input").unwrap().kind, look.dark.get("input").unwrap()), Json::from("noise"), "{id}");
        }
    }

    #[test]
    fn a_color_is_set_in_its_place() {
        let mut fill = fill_style("swirl").unwrap().default_fill();
        assert!(set_color(&mut fill, "colors", 1, rgb(0x123456)));
        assert_eq!(color(&fill, "colors", 1).map(Rgb::hex), Some(0x123456));
        assert!(!set_color(&mut fill, "colors", 6, rgb(0)) && !set_color(&mut fill, "speed", 0, rgb(0)));
    }

    #[test]
    fn numbers_may_pass_a_sliders_range_but_counts_may_not() {
        let (look, why) = heard(r#"{"style":"metaballs","intensity":7,"dark":{"count":900,"speed":9.5}}"#);
        let look = look.unwrap();
        assert_eq!((look.dark.get("count"), look.dark.get("speed"), look.dark.intensity, why.as_str()), (Some(Value::Count(8)), Some(Value::Number(9.5)), 1.0, ""));
    }
}
