//! A scene a person wrote as a shader: one WGSL function, `scene(uv, t)`, that gives the color
//! of each point of the window. Bento wraps it with the helpers in `shaders/prelude.wgsl`,
//! checks that it compiles before anything draws it, and hands it the theme's colors.

use std::sync::{Arc, Mutex};

use rune::color::Color;
use rune::{El, ElementShader, ShaderSpec, ShaderUniforms, el};
use serde_json::{Map, Value as Json};

use super::catalog::Palette;
use super::custom;

const PRELUDE: &str = include_str!("shaders/prelude.wgsl");
const ENTRY: &str = include_str!("shaders/entry.wgsl");

/// What a scene can call, as the guide lists it: the call, and what it gives.
pub const HELPERS: [(&str, &str); 9] = [
    ("bento_color(i)", "color `i` of the scene's `colors` in the variant shown, counting from 0 and wrapping around. With no colors given: the theme's background, then its accent."),
    ("bento_param(i)", "number `i` of `params`, counting from 0."),
    ("bento_bg()", "the theme's background color."),
    ("bento_accent()", "the theme's accent color."),
    ("bento_size()", "the window's size in points, for keeping shapes round."),
    ("bento_dark()", "true in the dark variant."),
    ("bento_hash(p)", "a steady random number from 0 to 1 for the point `p`."),
    ("bento_noise(p)", "smooth noise from 0 to 1."),
    ("bento_fbm(p)", "five layers of that noise, for clouds and haze."),
];

pub const MAX_COLORS: usize = 6;
pub const MAX_PARAMS: usize = 16;
/// The file a shader the editor starts is kept in.
pub const FILE: &str = "scene.wgsl";

/// Shaders to start from: a name, what it draws, and its source.
pub const STARTERS: [(&str, &str, &str); 3] = [
    ("Aurora", "Curtains of light that drift across the window", include_str!("shaders/aurora.wgsl")),
    ("Plasma", "Slow waves folding through your colors", include_str!("shaders/plasma.wgsl")),
    ("Stars", "A field of stars that twinkle and drift", include_str!("shaders/stars.wgsl")),
];

#[derive(Clone, Debug)]
pub struct Shader {
    /// What the author wrote.
    pub source: Arc<str>,
    /// The file in the theme's folder that holds it; none when the theme file itself does.
    pub file: Option<String>,
    /// The colors `bento_color` gives, as sRGB hex, in the dark and the light variant.
    pub dark: Vec<u32>,
    pub light: Vec<u32>,
    /// The numbers `bento_param` gives.
    pub params: Vec<f32>,
    /// Why it cannot be drawn. Such a shader never reaches the GPU.
    pub error: Option<String>,
    /// The editor made or changed the source, so a save writes its file. Otherwise the file is
    /// its author's, and is only ever read.
    pub unsaved: bool,
    spec: ShaderSpec,
}

impl PartialEq for Shader {
    fn eq(&self, o: &Shader) -> bool {
        (&self.source, &self.file, &self.dark, &self.light, &self.params, &self.error, self.unsaved) == (&o.source, &o.file, &o.dark, &o.light, &o.params, &o.error, o.unsaved)
    }
}

/// Whether `name` can be a shader's file: a plain name in the theme's own folder.
pub fn valid_file(name: &str) -> bool {
    let plain = name.len() <= 64 && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'));
    plain && !name.starts_with('.') && name.ends_with(".wgsl")
}

/// What a scene may not declare: the pipeline it is drawn with has no place for them, and the
/// checker passes them all the same.
const NOT_A_SCENES: [(&str, &str); 6] = [("@group", "resources"), ("@binding", "resources"), ("@fragment", "entry points"), ("@vertex", "entry points"), ("@compute", "entry points"), ("override", "overrides")];

/// The answers `check` gave last, since a folder change reads every theme again.
static CHECKED: Mutex<Vec<(Arc<str>, Result<(), String>)>> = Mutex::new(Vec::new());
const REMEMBERED: usize = 16;

/// Why `source` does not compile, with the line counted in the author's own text.
pub fn check(source: &str) -> Result<(), String> {
    let mut checked = CHECKED.lock().unwrap_or_else(|e| e.into_inner());
    if let Some((_, answer)) = checked.iter().find(|(text, _)| &**text == source) {
        return answer.clone();
    }
    let answer = compile(source);
    if checked.len() == REMEMBERED {
        drop(checked.remove(0));
    }
    checked.push((source.into(), answer.clone()));
    answer
}

fn compile(source: &str) -> Result<(), String> {
    let words = || source.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '@'));
    if let Some((word, what)) = NOT_A_SCENES.iter().find(|(word, _)| words().any(|w| w == *word)) {
        return Err(format!("A scene cannot declare {what} ({word}). It is one function, scene(uv, t), and what it calls."));
    }
    let before = [rune::ELEMENT_SHADER_PRELUDE_WGSL, PRELUDE].concat();
    let whole = [before.as_str(), source, "\n", ENTRY].concat();
    let Err(e) = rune_wgsl::parse_and_validate(&whole) else { return Ok(()) };
    let first = before.lines().count() as u32;
    let line = e.span.map(|s| s.line).filter(|l| *l > first && *l <= first + source.lines().count().max(1) as u32).map(|l| l - first);
    Err(match line {
        Some(line) => format!("Line {line}: {}", e.message),
        // An error outside the author's lines is most often a `scene` that is missing or has another shape.
        None => format!("{}. A shader needs fn scene(uv: vec2<f32>, t: f32) -> vec3<f32>.", e.message.trim_end_matches('.')),
    })
}

impl Shader {
    pub fn new(source: &str, file: Option<String>, dark: Vec<u32>, light: Vec<u32>, params: Vec<f32>) -> Shader {
        let error = check(source).err();
        let spec = ShaderSpec::new([PRELUDE, source, "\n", ENTRY].concat());
        Shader { source: source.into(), file, dark, light, params, error, unsaved: false, spec }
    }

    /// A starter in a theme's colors, kept in the theme's folder so a person can open and
    /// change it.
    pub fn starter(i: usize, dark: &Palette, light: &Palette) -> Shader {
        let (.., source) = STARTERS[i.min(STARTERS.len() - 1)];
        let colors = |p: &Palette| vec![p.accent, p.blue, p.green, p.yellow];
        // Bento's own, which a test holds to the compile check, so a tile need not run it each frame.
        Shader { source: source.into(), file: Some(FILE.to_owned()), dark: colors(dark), light: colors(light), params: vec![0.5, 0.5], error: None, unsaved: true, spec: ShaderSpec::new([PRELUDE, source, "\n", ENTRY].concat()) }
    }

    /// Which starter this is, while nobody has changed it.
    pub fn starter_index(&self) -> Option<usize> {
        STARTERS.iter().position(|(.., source)| *source == &*self.source)
    }

    /// A number for this shader as it is drawn (its source, colors and numbers), the same on
    /// every launch.
    pub fn mark(&self) -> u64 {
        let colors = self.dark.iter().chain([&u32::MAX]).chain(&self.light).flat_map(|c| c.to_le_bytes());
        let numbers = self.params.iter().flat_map(|n| n.to_bits().to_le_bytes());
        self.source.bytes().chain(colors).chain(numbers).fold(0xcbf2_9ce4_8422_2325, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0000_0100_0000_01b3))
    }

    /// The same shader with what could not be read from its folder as the reason it is not drawn.
    fn unread(why: String, file: Option<String>) -> Shader {
        Shader { error: Some(why), ..Shader::new("", file, Vec::new(), Vec::new(), Vec::new()) }
    }

    pub fn colors(&self, dark: bool) -> &[u32] {
        if dark { &self.dark } else { &self.light }
    }

    /// The shader filling its parent. `bg` and `accent` are the theme's own, which stand in for
    /// colors the scene does not name. Drawn only when it compiled: otherwise the parent shows.
    pub fn el(&self, bg: Color, accent: Color, dark: bool, moving: bool) -> Option<El> {
        if self.error.is_some() {
            return None;
        }
        let srgb = |hex: u32| [(hex >> 16 & 0xff) as f32 / 255.0, (hex >> 8 & 0xff) as f32 / 255.0, (hex & 0xff) as f32 / 255.0, 1.0];
        let (bg, accent) = (super::to_hex(bg), super::to_hex(accent));
        let own = self.colors(dark);
        let colors: Vec<u32> = if own.is_empty() { vec![bg, accent] } else { own.to_vec() };
        // The order `shaders/prelude.wgsl` reads: flags and counts, the two theme colors, six
        // colors, sixteen numbers.
        let mut u = ShaderUniforms::new().vec4([f32::from(u8::from(moving)), f32::from(u8::from(dark)), colors.len() as f32, self.params.len() as f32]).vec4(srgb(bg)).vec4(srgb(accent));
        for i in 0..MAX_COLORS {
            u = u.vec4(colors.get(i).copied().map_or([0.0; 4], srgb));
        }
        for i in 0..MAX_PARAMS {
            u = u.f32(self.params.get(i).copied().unwrap_or(0.0));
        }
        Some(el().absolute(0.0, 0.0).w_full().h_full().fill(super::c(bg)).shader(ElementShader::new(&self.spec).uniforms(u).clock(moving)))
    }
}

/// Whether a theme file's `scene` is a shader.
pub fn is_shader(v: &Json) -> bool {
    v.get("kind").is_some_and(|kind| kind == "shader")
}

const KEYS: [&str; 6] = ["kind", "file", "source", "dark", "light", "params"];

fn colors_of(v: Option<&Json>, mode: &str, from: &[u32], problems: &mut Vec<String>) -> Vec<u32> {
    let Some(v) = v else { return from.to_vec() };
    let Some(o) = v.as_object() else {
        problems.push(format!("scene.{mode} must be an object holding colors."));
        return from.to_vec();
    };
    for key in o.keys().filter(|k| *k != "colors") {
        problems.push(format!("scene.{mode}.{key} is not part of a shader scene."));
    }
    let Some(list) = o.get("colors") else { return from.to_vec() };
    let read = list.as_array().filter(|l| l.len() <= MAX_COLORS).and_then(|l| l.iter().map(|c| c.as_str().and_then(custom::parse)).collect::<Option<Vec<u32>>>());
    read.unwrap_or_else(|| {
        problems.push(format!("scene.{mode}.colors must be a list of at most {MAX_COLORS} colors."));
        from.to_vec()
    })
}

/// A shader scene's colors, dark then light, and its numbers. A list with a mistake in it reads
/// as none.
fn lists(scene: &Map<String, Json>, problems: &mut Vec<String>) -> (Vec<u32>, Vec<u32>, Vec<f32>) {
    let dark = colors_of(scene.get("dark"), "dark", &[], problems);
    let light = colors_of(scene.get("light"), "light", &dark, problems);
    let params = match scene.get("params") {
        None => Vec::new(),
        Some(list) => {
            let read = list.as_array().filter(|l| l.len() <= MAX_PARAMS).and_then(|l| l.iter().map(|n| n.as_f64().map(|n| n as f32).filter(|n| n.is_finite())).collect::<Option<Vec<f32>>>());
            read.unwrap_or_else(|| {
                problems.push(format!("scene.params must be a list of at most {MAX_PARAMS} numbers."));
                Vec::new()
            })
        }
    };
    (dark, light, params)
}

/// The shader a theme file's `scene` of kind "shader" says. `files` reads a file of the theme's
/// folder. One that cannot be drawn is still the theme's scene, with the reason in `problems`.
pub fn read(v: &Json, files: &dyn Fn(&str) -> Result<String, String>, problems: &mut Vec<String>) -> Shader {
    let scene = v.as_object().cloned().unwrap_or_default();
    for key in scene.keys().filter(|k| !KEYS.contains(&k.as_str())) {
        problems.push(format!("scene.{key} is not part of a shader scene."));
    }
    let (dark, light, params) = lists(&scene, problems);
    let file = scene.get("file").and_then(Json::as_str).map(str::to_owned);
    let source = match (scene.get("source"), &file) {
        (Some(Json::String(source)), None) => Ok(source.clone()),
        (Some(_), Some(_)) => Err("scene says both source and file. Keep one.".to_owned()),
        (Some(_), None) => Err("scene.source must be the shader's text.".to_owned()),
        (None, Some(name)) if !valid_file(name) => Err(format!("scene.file must be a .wgsl file in the theme's folder, not \"{name}\".")),
        (None, Some(name)) => files(name).map_err(|e| format!("{name} could not be read: {e}")),
        (None, None) => Err("A shader scene needs a file or a source.".to_owned()),
    };
    let shader = match source {
        Ok(source) => Shader::new(&source, file.clone(), dark.clone(), light.clone(), params.clone()),
        Err(why) => Shader { dark, light, params, ..Shader::unread(why, file.clone()) },
    };
    if let Some(why) = &shader.error {
        let name = file.as_deref().filter(|_| !shader.source.is_empty()).unwrap_or("The shader");
        problems.push(if shader.source.is_empty() { why.clone() } else { format!("{name} does not compile. {why}") });
    }
    shader
}

/// `shader` as the `scene` of a file that held `existing`, which keeps what this version does
/// not read. The source goes in the theme file only when it has no file of its own.
pub fn written(shader: &Shader, existing: Option<&Json>) -> Json {
    let hexes = |list: &[u32]| Json::Array(list.iter().map(|c| custom::hex(*c).into()).collect());
    let old = existing.filter(|v| is_shader(v)).and_then(Json::as_object);
    // Nothing was read, so there is nothing to write over what its author meant.
    if let (true, Some(old)) = (shader.source.is_empty(), old) {
        return Json::Object(old.clone());
    }
    let mut out: Map<String, Json> = old.cloned().unwrap_or_default();
    out.insert("kind".to_owned(), "shader".into());
    match &shader.file {
        Some(name) => {
            out.insert("file".to_owned(), name.clone().into());
            out.remove("source");
        }
        None => {
            out.insert("source".to_owned(), shader.source.to_string().into());
            out.remove("file");
        }
    }
    // A list that reads as it did is left as its author wrote it, mistakes included.
    let was = old.map(|old| lists(old, &mut Vec::new()));
    let colors_stay = was.as_ref().is_some_and(|(dark, light, _)| (dark, light) == (&shader.dark, &shader.light));
    let params_stay = was.as_ref().is_some_and(|(.., params)| *params == shader.params);
    for (mode, list, same) in [("dark", &shader.dark, shader.dark.is_empty()), ("light", &shader.light, shader.light == shader.dark)] {
        if colors_stay {
            break;
        }
        let mut kept = out.get(mode).and_then(Json::as_object).cloned().unwrap_or_default();
        if same {
            kept.remove("colors");
        } else {
            kept.insert("colors".to_owned(), hexes(list));
        }
        if kept.is_empty() {
            out.remove(mode);
        } else {
            out.insert(mode.to_owned(), Json::Object(kept));
        }
    }
    if params_stay {
    } else if shader.params.is_empty() {
        out.remove("params");
    } else {
        let number = |x: &f32| x.to_string().parse::<f64>().ok().and_then(serde_json::Number::from_f64).map_or(Json::Null, Json::Number);
        out.insert("params".to_owned(), shader.params.iter().map(number).collect());
    }
    Json::Object(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn none(_: &str) -> Result<String, String> {
        Err("there is no folder".to_owned())
    }

    fn heard(text: &str, files: &dyn Fn(&str) -> Result<String, String>) -> (Shader, String) {
        let mut problems = Vec::new();
        let shader = read(&serde_json::from_str(text).unwrap(), files, &mut problems);
        (shader, problems.join(" "))
    }

    const FLAT: &str = "fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> { return bento_color(0u) * uv.x + bento_param(0u) * sin(t); }";

    #[test]
    fn every_starter_compiles() {
        for (name, _, source) in STARTERS {
            assert_eq!(check(source), Ok(()), "{name}");
        }
    }

    #[test]
    fn a_mistake_is_named_on_the_authors_own_line() {
        let why = check("// a comment\nfn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {\n    return nothing;\n}").unwrap_err();
        assert!(why.starts_with("Line 3:"), "{why}");
        let why = check("fn other() -> f32 { return 1.0; }").unwrap_err();
        assert!(why.contains("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32>"), "{why}");
        assert!(check("fn scene(uv: vec2<f32>) -> vec3<f32> { return vec3<f32>(uv, 0.0); }").is_err());
        assert!(check("").is_err() && check("}{").is_err());
    }

    #[test]
    fn a_shader_cannot_take_over_the_entry_point_or_a_helper() {
        assert!(check(&format!("{FLAT}\nfn fs_main() {{}}")).is_err());
        assert!(check(&format!("{FLAT}\nfn bento_bg() -> vec3<f32> {{ return vec3<f32>(0.0); }}")).is_err());
    }

    #[test]
    fn a_shader_is_read_from_its_file_or_the_theme_file() {
        let files = |name: &str| if name == "scene.wgsl" { Ok(FLAT.to_owned()) } else { Err("No such file".to_owned()) };
        let (s, why) = heard(r##"{"kind":"shader","file":"scene.wgsl","dark":{"colors":["#000000","#ff0000"]},"params":[0.25,2]}"##, &files);
        assert_eq!((why.as_str(), &*s.source, s.error.clone()), ("", FLAT, None));
        assert_eq!((s.dark.clone(), s.light.clone(), s.params.clone()), (vec![0, 0xff0000], vec![0, 0xff0000], vec![0.25, 2.0]));
        let inline = serde_json::json!({ "kind": "shader", "source": FLAT, "light": { "colors": ["#ffffff"] } }).to_string();
        let (s, why) = heard(&inline, &none);
        assert_eq!((why.as_str(), s.file.clone(), s.dark.clone(), s.light.clone()), ("", None, vec![], vec![0xffffff]));
    }

    #[test]
    fn a_shader_that_cannot_be_drawn_stays_the_themes_and_says_why() {
        let (s, why) = heard(r#"{"kind":"shader","file":"gone.wgsl"}"#, &none);
        assert!(s.error.is_some() && why.contains("gone.wgsl could not be read"), "{why}");
        let (s, why) = heard(r#"{"kind":"shader","source":"fn scene() {}"}"#, &none);
        assert!(s.error.is_some() && why.contains("does not compile"), "{why}");
        assert!(s.el(Color::BLACK, Color::WHITE, true, true).is_none());
        for (text, part) in [
            (r#"{"kind":"shader"}"#, "needs a file or a source"),
            (r#"{"kind":"shader","file":"a.wgsl","source":"x"}"#, "both source and file"),
            (r#"{"kind":"shader","source":7}"#, "must be the shader's text"),
            (r#"{"kind":"shader","file":"../secrets.wgsl"}"#, "must be a .wgsl file in the theme's folder"),
            (r#"{"kind":"shader","file":"/etc/passwd"}"#, "must be a .wgsl file"),
        ] {
            let (s, why) = heard(text, &|_| Ok(FLAT.to_owned()));
            assert!(s.error.is_some() && why.contains(part), "{text}: {why}");
        }
    }

    #[test]
    fn mistakes_beside_the_shader_cost_only_themselves() {
        let text = serde_json::json!({ "kind": "shader", "source": FLAT, "glow": 1, "dark": { "colors": ["nope"], "speed": 1 }, "light": [], "params": ["fast"] }).to_string();
        let (s, why) = heard(&text, &none);
        assert_eq!((s.error.clone(), s.dark.len(), s.params.len()), (None, 0, 0));
        for part in ["scene.glow is not part", "scene.dark.speed is not part", "scene.dark.colors must be a list", "scene.light must be an object", "scene.params must be a list"] {
            assert!(why.contains(part), "{part}: {why}");
        }
        let many = serde_json::json!({ "kind": "shader", "source": FLAT, "params": vec![1; 17], "dark": { "colors": vec!["#000000"; 7] } }).to_string();
        let (s, why) = heard(&many, &none);
        assert!(s.params.is_empty() && s.dark.is_empty() && why.contains("at most 16 numbers") && why.contains("at most 6 colors"), "{why}");
    }

    #[test]
    fn a_written_shader_reads_back_and_keeps_what_is_not_read() {
        let files = |_: &str| Ok(FLAT.to_owned());
        let old: Json = serde_json::from_str(r##"{"kind":"shader","file":"scene.wgsl","glow":3,"dark":{"colors":["#000000"],"haze":1},"params":[0.5]}"##).unwrap();
        let mut s = read(&old, &files, &mut Vec::new());
        assert_eq!(written(&s, Some(&old)), old);
        s.light = vec![0xffffff];
        s.params = vec![0.1, 0.2];
        let new = written(&s, Some(&old));
        assert_eq!((&new["glow"], &new["dark"]["haze"], &new["light"]["colors"][0]), (&Json::from(3), &Json::from(1), &Json::from("#ffffff")));
        assert_eq!(read(&new, &files, &mut Vec::new()), s);
        let inline = Shader::new(FLAT, None, vec![], vec![], vec![]);
        let v = written(&inline, Some(&old));
        assert!(v.get("file").is_none() && v["source"] == FLAT && v.get("dark").is_some_and(|d| d.get("colors").is_none()));
    }

    #[test]
    fn a_save_keeps_lists_it_could_not_read() {
        let old = serde_json::json!({ "kind": "shader", "source": FLAT, "params": vec![1; 17], "dark": { "colors": ["#000000", "#ff00"] }, "light": [] });
        let s = read(&old, &none, &mut Vec::new());
        assert_eq!(written(&s, Some(&old)), old);
        let mut changed = s.clone();
        changed.params = vec![0.5];
        let new = written(&changed, Some(&old));
        assert_eq!((&new["dark"], &new["light"], &new["params"]), (&old["dark"], &old["light"], &serde_json::json!([0.5])));
    }

    #[test]
    fn a_scene_cannot_declare_what_the_pipeline_has_no_place_for() {
        for extra in ["@group(1) @binding(0) var<uniform> mine: vec4<f32>;", "@fragment fn other() -> @location(0) vec4<f32> { return vec4<f32>(0.0); }", "override strength: f32 = 1.0;"] {
            let why = check(&format!("{extra}\n{FLAT}")).unwrap_err();
            assert!(why.starts_with("A scene cannot declare"), "{extra}: {why}");
        }
        assert_eq!(check(&format!("const K: f32 = 2.0;\nfn twice(x: f32) -> f32 {{ return x * K; }}\n{FLAT}")), Ok(()), "its own constants and functions are fine");
    }

    #[test]
    fn a_shaders_mark_follows_everything_it_draws_with() {
        let a = Shader::new(FLAT, None, vec![1], vec![2], vec![0.5]);
        let mut b = a.clone();
        assert_eq!(a.mark(), b.mark());
        b.params = vec![0.6];
        assert_ne!(a.mark(), b.mark());
        assert_ne!(a.mark(), Shader::new(FLAT, None, vec![], vec![1, 2], vec![0.5]).mark());
    }

    #[test]
    fn a_shader_file_is_a_plain_name() {
        for ok in ["scene.wgsl", "my-scene_2.wgsl"] {
            assert!(valid_file(ok), "{ok}");
        }
        for bad in ["", "scene.txt", ".wgsl", "../a.wgsl", "a/b.wgsl", "a\\b.wgsl", "C:a.wgsl"] {
            assert!(!valid_file(bad), "{bad}");
        }
    }
}
