//! The theme format in words, for a person or an agent writing a theme by hand. It is made
//! from what the reader itself accepts, so it cannot name a setting the reader refuses.

use rune_fx::{ParamKind, StyleInfo};
use serde_json::Value as Json;

use super::custom::{Custom, STYLES};
use super::{catalog, file, scene, shader};

/// Where an agent leaves a theme for the app to offer: a file with this ending in the
/// workspace's `artifacts` folder.
pub const ARTIFACT_SUFFIX: &str = ".bentotheme.json";

/// The choices of `id` that leave `style` a fill with nothing behind it, as the reader asks.
fn choices(style: &StyleInfo, id: &str, all: &[rune_fx::Choice]) -> Vec<&'static str> {
    let base = Custom::based_on(String::new(), String::new(), catalog::BENTO);
    let fill = scene::in_colors(style, &base.dark, &base.light).dark;
    let taken = |i: &usize| {
        let mut with = fill;
        with.set(id, rune_fx::Value::Choice(*i)) && scene::stands_alone(&with)
    };
    (0..all.len()).filter(taken).map(|i| all[i].id).collect()
}

fn kind(style: &StyleInfo, id: &str, kind: &ParamKind) -> String {
    match kind {
        ParamKind::Number { min, max, .. } => format!("a number, usually {min} to {max}"),
        ParamKind::Count { min, max } => format!("a whole number, {min} to {max}"),
        ParamKind::Toggle => "true or false".to_owned(),
        ParamKind::Choice(all) => format!("one of {}", choices(style, id, all).iter().map(|c| format!("\"{c}\"")).collect::<Vec<_>>().join(", ")),
        ParamKind::Color => "a color".to_owned(),
        ParamKind::Colors { min, max } => format!("a list of {min} to {max} colors"),
        ParamKind::Point => "[x, y], each 0 to 1".to_owned(),
        ParamKind::Points { max } => format!("a list of up to {max} points, each [x, y] from 0 to 1"),
    }
}

fn style(style: &StyleInfo) -> String {
    let settings = style.params.iter().map(|p| format!("  - `{}`: {}", p.id, kind(style, p.id, &p.kind))).collect::<Vec<_>>().join("\n");
    format!("- `{}`: {}\n{settings}", style.id, style.summary.trim_end_matches('.'))
}

fn pretty(theme: &Custom) -> String {
    let text = file::write(theme, None);
    let mut v: Json = serde_json::from_str(&text).unwrap_or_default();
    // An example shows a few colors; the rest come from the base.
    for mode in ["dark", "light"] {
        if let Some(colors) = v["colors"][mode].as_object_mut() {
            colors.retain(|key, _| matches!(key.as_str(), "bg" | "panel" | "text" | "accent"));
        }
    }
    serde_json::to_string_pretty(&v).unwrap_or(text)
}

/// A theme that moves with one of Bento's fills, as a file.
pub fn style_example() -> String {
    let mut theme = Custom::based_on("harbor".into(), "Harbor".into(), "nord");
    theme.about = "Slow water under a cold sky".into();
    (theme.dark.bg, theme.dark.accent, theme.light.accent) = (0x0b1620, 0x5fd0c5, 0x0f8f86);
    theme.scene = rune_fx::fill_style("waves").map(|style| scene::in_colors(style, &theme.dark, &theme.light));
    pretty(&theme)
}

/// A theme that moves with a shader, as a file.
pub fn shader_example() -> String {
    let mut theme = Custom::based_on("rings".into(), "Rings".into(), catalog::BENTO);
    theme.dark.accent = 0xff7a59;
    let source = "fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {\n    let p = (uv - 0.5) * vec2<f32>(bento_size().x / bento_size().y, 1.0);\n    let ring = 0.5 + 0.5 * sin(length(p) * 24.0 - t * (0.2 + bento_param(0u)));\n    return mix(bento_bg(), bento_color(0u), ring * 0.35);\n}\n";
    theme.shader = Some(shader::Shader::new(source, None, vec![0xff7a59, 0x5b8cff], vec![0xd9480f, 0x2f5fd0], vec![0.5]));
    pretty(&theme)
}

/// How the guide opens, which is how `library::keep_guide` knows a file as its own.
pub const HEADING: &str = "# Bento themes\n";

/// The whole guide, as Markdown.
pub fn text() -> String {
    let bases = catalog::THEMES.iter().map(|t| format!("`{}`", t.id)).collect::<Vec<_>>().join(", ");
    let colors = STYLES.iter().map(|(key, name, paints)| format!("- `{key}`: {name}. {paints}.")).collect::<Vec<_>>().join("\n");
    let styles = scene::styles().map(style).collect::<Vec<_>>().join("\n");
    let helpers = shader::HELPERS.iter().map(|(sign, does)| format!("- `{sign}`: {does}")).collect::<Vec<_>>().join("\n");
    format!(
        "# Bento themes\n\n\
A theme is one JSON file. Bento keeps yours in this folder, one folder each, as `<id>/theme.json` (the id is lowercase letters, digits and hyphens), and reads a change as soon as the file is saved. An agent leaves one as `artifacts/<name>{ARTIFACT_SUFFIX}` in its workspace, and Bento offers it on a card.\n\n\
Check a theme folder without opening Bento: `bento-desktop --check-theme <folder>`.\n\n\
## The file\n\n\
- `version`: {version}.\n\
- `name`: what the theme is called, up to 60 characters.\n\
- `about`: one line about it (optional).\n\
- `base`: the theme of Bento's whose colors stand in for any left out. One of {bases}.\n\
- `colors`: `dark` and `light`, each an object of colors written `\"#rrggbb\"`. Give both: a person may use either.\n\
- `scene`: a moving background (optional). A style or a shader, below.\n\n\
## Colors\n\n{colors}\n\n\
Text must be readable on the background, the sidebar and the cards in both variants.\n\n\
## A style scene\n\n\
`\"scene\": {{\"style\": \"<id>\", \"intensity\": 0 to 1, \"dark\": {{settings}}, \"light\": {{settings}}}}`. A setting left out keeps the style's own value, and `light` starts from `dark`. Keep `speed` low: the background sits behind text.\n\n{styles}\n\n\
```json\n{style_example}\n```\n\n\
## A shader scene\n\n\
For motion no style gives. `\"scene\": {{\"kind\": \"shader\", \"source\": \"<WGSL>\", \"dark\": {{\"colors\": [...]}}, \"light\": {{\"colors\": [...]}}, \"params\": [...]}}`, with up to {max_colors} colors per variant and up to {max_params} numbers. In a theme's own folder the code can live in a file beside `theme.json` instead: `\"file\": \"scene.wgsl\"` in place of `source`.\n\n\
The code is WGSL and defines `fn scene(uv: vec2<f32>, t: f32) -> vec3<f32>`: `uv` runs from 0 to 1 across the window with y down, `t` is seconds, and the result is a color with each part from 0 to 1. It may define its own functions and constants, and nothing else: no resources, entry points or overrides. Bento stops the clock when motion is reduced, so use `t` for all motion. It can call:\n\n{helpers}\n\n\
```json\n{shader_example}\n```\n",
        version = file::VERSION,
        max_colors = shader::MAX_COLORS,
        max_params = shader::MAX_PARAMS,
        style_example = style_example(),
        shader_example = shader_example(),
    )
}

/// How the message to a designing agent opens: the person's own words go right after it.
pub const PROMPT_LEAD: &str = "Design a Bento theme for me: ";

/// What a person sends an agent to have a theme designed, with room for their words after
/// `PROMPT_LEAD`.
pub fn prompt() -> String {
    format!(
        "{PROMPT_LEAD}\n\nWrite it as one file, `artifacts/<name>{ARTIFACT_SUFFIX}`, in your workspace (not inside a repository), with any shader inline as `scene.source`. Change no other file. Then tell me in a sentence or two what you made. The format:\n\n{}",
        text()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_guide_names_everything_the_reader_takes() {
        let guide = text();
        for (key, ..) in STYLES {
            assert!(guide.contains(&format!("- `{key}`:")), "{key}");
        }
        for style in scene::styles() {
            assert!(guide.contains(&format!("- `{}`:", style.id)), "{}", style.id);
            for p in style.params {
                assert!(guide.contains(&format!("  - `{}`:", p.id)), "{} {}", style.id, p.id);
            }
        }
        for t in catalog::THEMES {
            assert!(guide.contains(&format!("`{}`", t.id)), "{}", t.id);
        }
        assert!(!guide.contains('\u{2014}') && !guide.contains('\u{2013}'));
    }

    #[test]
    fn every_choice_the_guide_lists_reads_without_a_problem() {
        let mut listed = 0;
        for style in scene::styles() {
            for p in style.params {
                let ParamKind::Choice(all) = &p.kind else { continue };
                for choice in choices(style, p.id, all) {
                    let text = serde_json::json!({"name": "T", "scene": {"style": style.id, "dark": {p.id: choice}}}).to_string();
                    let theme = file::read("t", &text).unwrap();
                    assert_eq!(theme.problem, None, "{} {} {choice}", style.id, p.id);
                    listed += 1;
                }
                assert!(!choices(style, p.id, all).is_empty(), "{} {}", style.id, p.id);
            }
        }
        assert!(listed > 0);
        assert!(!text().contains("\"backdrop\""));
    }

    #[test]
    fn the_prompt_fits_in_one_message() {
        // The server refuses a message past 20,000 characters.
        assert!(prompt().chars().count() < 16_000, "{}", prompt().chars().count());
        assert!(prompt().starts_with("Design a Bento theme for me: \n\n"));
    }

    #[test]
    fn the_guides_examples_read_without_a_problem() {
        for example in [style_example(), shader_example()] {
            let theme = file::read("example", &example).unwrap();
            assert_eq!(theme.problem, None, "{example}");
            assert!(theme.motion().is_some());
        }
    }

    #[test]
    fn every_helper_the_guide_names_is_one_a_shader_can_call() {
        for (sign, _) in shader::HELPERS {
            let call = sign.replace("i)", "0u)").replace("(p)", "(vec2<f32>(0.5))");
            let uses = format!("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {{ let x = {call}; return bento_bg(); }}");
            assert_eq!(shader::check(&uses), Ok(()), "{sign}");
        }
    }
}
