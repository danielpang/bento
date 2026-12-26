//! A theme an agent wrote, offered where its artifact is read. It is data to the same reader
//! as a person's own theme file: nothing of it is drawn as a shader, and nothing is saved,
//! until the person presses for it.

use bento_client::RunArtifact;
use rune::{El, col, el, row, spacer};
use rune_kit::{IconButtonVariant, Kit};

use super::settings::{self, Mode, themes};
use crate::icons;
use crate::screens::parts;
use crate::state::State;
use crate::theme::custom::Custom;
use crate::theme::{self, Motion, Tokens, file, guide, label};

/// The most of an agent's own words a problem repeats, on the card and to the agent.
const PROBLEM_CHARS: usize = 600;

/// A problem as one short line: it quotes the file, which an agent wrote.
fn tidy(why: &str) -> String {
    let line = why.split_whitespace().collect::<Vec<_>>().join(" ");
    match line.char_indices().nth(PROBLEM_CHARS) {
        Some((cut, _)) => format!("{}...", &line[..cut]),
        None => line,
    }
}

/// The theme in an artifact's text. Its name stands in for a folder's until it is added.
pub fn read(a: &RunArtifact, text: &str) -> Result<Custom, String> {
    let large = || format!("The theme is larger than {} KB.", file::MAX_BYTES / 1024);
    if text.len() as u64 > file::MAX_BYTES {
        return Err(large());
    }
    let name = super::artifacts::base_name(&a.path);
    let name = name.strip_suffix(guide::ARTIFACT_SUFFIX).or_else(|| name.get(..name.len().saturating_sub(guide::ARTIFACT_SUFFIX.len()))).unwrap_or(name);
    let mut theme = file::read(&file::free_id(name, |_| false), text).map_err(|why| tidy(&why.replace("theme.json", "The file")))?;
    // What is saved spells out every setting, so it can be larger than what was read.
    if file::write(&theme, None).len() as u64 > file::MAX_BYTES {
        return Err(large());
    }
    theme.problem = theme.problem.as_deref().map(tidy);
    Ok(theme)
}

thread_local! {
    /// The last artifact read, since a card is drawn every frame and an artifact never changes.
    static LAST: std::cell::RefCell<Option<(String, usize, Result<Custom, String>)>> = const { std::cell::RefCell::new(None) };
}

fn read_once(a: &RunArtifact, text: &str) -> Result<Custom, String> {
    LAST.with_borrow_mut(|last| match last {
        Some((id, len, read)) if *id == a.id && *len == text.len() => read.clone(),
        _ => {
            let read = read(a, text);
            *last = Some((a.id.clone(), text.len(), read.clone()));
            read
        }
    })
}

/// What of the theme's background the card draws: a style, never an agent's shader, which
/// first runs when the theme is worn and goes on trial.
fn drawn(theme: &Custom) -> Option<Motion<'_>> {
    theme.motion().filter(|m| matches!(m, Motion::Style(_)))
}

/// The one of the person's themes that is `theme`, when they have added it already.
fn held<'a>(s: &'a State, theme: &Custom) -> Option<&'a Custom> {
    s.settings.custom.iter().find(|c| !c.unread && Custom { id: c.id.clone(), problem: c.problem.clone(), ..theme.clone() } == **c)
}

/// Adds `theme` to the person's own, once, and wears it when `wear`.
fn take(s: &mut State, theme: &Custom, wear: bool) {
    let id = match held(s, theme) {
        Some(c) => c.id.clone(),
        None => {
            let id = themes::free_id(s, &theme.name);
            if !themes::save(s, &Custom { id: id.clone(), ..theme.clone() }, true) {
                return;
            }
            id
        }
    };
    if wear {
        settings::pick_theme(s, id);
    } else {
        s.toast(format!("Added {} to your themes.", theme.name));
    }
}

fn ask_for_a_fix(path: &str, problem: &str) -> String {
    format!("Bento read the theme in {} and found problems, so I cannot use it yet. Fix them and write the file again. What Bento reported:\n\n{problem}", tidy(path))
}

fn kind(theme: &Custom) -> String {
    match theme.motion() {
        Some(Motion::Shader(_)) => "Shader background".to_owned(),
        Some(Motion::Style(look)) => format!("{} background", look.dark.info().name),
        None => "Colors".to_owned(),
    }
}

fn problem_row(why: &str, t: &Tokens) -> El {
    row().key("theme-offer-problem").w_full().gap(8.0).child(rune::icon(&icons::WARNING, 14.0).color(t.gated)).child(label(why.to_owned(), 12.5, 450.0, t.text).wrap().selectable(true).grow(1.0).shrink())
}

/// The card: the theme drawn in both variants, what is wrong with it if anything, and what
/// to do with it. `feature` is the card whose agent wrote it.
pub fn panel(a: &RunArtifact, text: &str, feature: Option<&str>, s: &State, t: &Tokens, k: &Kit) -> El {
    let card = col().key("theme-offer").w_full().max_w(440.0).padding(16.0).gap(12.0).radius(12.0).fill(t.raised).border(1.0, t.line);
    let frame = |inner: El| col().w_full().padding(24.0).center().child(inner);
    let send = |problem: &str| {
        let (words, card, id) = (ask_for_a_fix(&a.path, problem), feature?.to_owned(), a.id.clone());
        let sent = super::artifacts::asked_fix(s, &a.id);
        let (glyph, name) = if sent { (&icons::CHECK, "Sent to the agent") } else { (&icons::SEND, "Send the problems to the agent") };
        Some(icons::button(glyph, name).variant(IconButtonVariant::Neutral).disabled(sent).on_press(move |s: &mut State| super::artifacts::ask_fix(s, &card, &id, words.clone())).build(k).key("theme-offer-fix"))
    };
    let theme = match read_once(a, text) {
        Ok(theme) => theme,
        Err(why) => {
            let head = row().w_full().gap(8.0).center_y().child(label("This theme cannot be read", 14.0, 600.0, t.text)).child(spacer()).children(send(&why));
            return frame(card.child(head).child(problem_row(&why, t)));
        }
    };
    let look = |dark: bool| theme::derive(theme.palette(dark), dark);
    // One slot a window: two windows can offer two themes.
    let slot = format!("offered theme {}", s.window());
    let picture = settings::preview(&look, Mode::System, drawn(&theme).map(|m| (slot.as_str(), m)), crate::backdrop::moves(t.still, true));
    let mut words = col().grow(1.0).shrink().min_w(0.0).gap(2.0).child(label(theme.name.clone(), 14.0, 600.0, t.text).truncate());
    if !theme.about.is_empty() {
        words = words.child(label(theme.about.clone(), 12.5, 400.0, t.dim).wrap());
    }
    words = words.child(label(kind(&theme), 12.0, 400.0, t.faint));
    let mut out = card.child(picture).child(settings::swatches(&look(settings::dark(s, true)))).child(words);
    let mut foot = row().w_full().gap(8.0).center_y();
    match &theme.problem {
        Some(why) => {
            out = out.child(problem_row(why, t));
            foot = foot.child(label("Bento uses a theme once it reads without a problem.", 12.0, 400.0, t.faint).wrap().grow(1.0).shrink()).children(send(why));
        }
        None => {
            let worn = held(s, &theme).is_some_and(|c| c.id == s.settings.theme);
            let (adds, uses) = (theme.clone(), theme.clone());
            let has = held(s, &theme).is_some();
            let add = icons::button(if has { &icons::CHECK } else { &icons::PLUS }, if has { "In your themes" } else { "Add to your themes" }).variant(IconButtonVariant::Neutral).disabled(has).on_press(move |s: &mut State| take(s, &adds, false)).build(k).key("theme-offer-add");
            foot = foot.child(spacer()).child(add).child(parts::primary(if worn { "In use" } else { "Use theme" }, t, !worn, parts::tx(move |s: &mut State| take(s, &uses, true))).key("theme-offer-use"));
        }
    }
    frame(out.child(el().w_full().h(1.0).fill(t.line)).child(foot))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn artifact(path: &str) -> RunArtifact {
        serde_json::from_value(serde_json::json!({ "id": "a1", "runId": "r1", "path": path, "kind": "theme", "mime": "application/json", "size": 10, "createdAt": "2026-12-26T00:00:00Z" })).unwrap()
    }

    #[test]
    fn an_offered_theme_is_read_like_a_persons_own() {
        let a = artifact("artifacts/Night Sky.bentotheme.json");
        let theme = read(&a, &guide::shader_example()).unwrap();
        assert_eq!((theme.id.as_str(), theme.name.as_str(), theme.problem.as_deref()), ("night-sky", "Rings", None));
        assert!(matches!(theme.motion(), Some(Motion::Shader(_))));
        let broken = read(&a, r##"{"name":"Odd","colors":{"dark":{"bg":"nope"}},"scene":{"kind":"shader","file":"scene.wgsl"}}"##).unwrap();
        let why = broken.problem.unwrap();
        assert!(why.contains("colors.dark.bg is not a color") && why.contains("scene.wgsl could not be read"), "{why}");
        assert!(read(&a, "not json").unwrap_err().starts_with("The file is not valid JSON"));
        assert!(read(&a, &" ".repeat(file::MAX_BYTES as usize + 1)).unwrap_err().contains("larger than"));
    }

    #[test]
    fn a_theme_already_added_is_known_whatever_its_id() {
        let mut s = State::new();
        let theme = read(&artifact("artifacts/rings.bentotheme.json"), &guide::style_example()).unwrap();
        assert!(held(&s, &theme).is_none());
        // What a save and a read back leave: the same theme under the id its folder got.
        let saved = file::read("harbor-2", &file::write(&Custom { id: "harbor-2".into(), ..theme.clone() }, None)).unwrap();
        s.settings.custom = vec![saved];
        assert_eq!(held(&s, &theme).map(|c| c.id.as_str()), Some("harbor-2"));
        let mut other = theme.clone();
        other.dark.accent = 0x123456;
        assert!(held(&s, &other).is_none());
    }

    #[test]
    fn an_added_theme_is_known_after_it_is_read_back_from_its_folder() {
        use crate::theme::library;
        let dir = tempfile::tempdir().unwrap();
        let mut s = State::new();
        for (id, text) in [("rings", guide::shader_example()), ("harbor", guide::style_example())] {
            let theme = read(&artifact("artifacts/x.bentotheme.json"), &text).unwrap();
            library::save(dir.path(), &Custom { id: id.into(), ..theme.clone() }).unwrap();
            s.settings.custom = library::load(dir.path(), &[]);
            assert_eq!(held(&s, &theme).map(|c| c.id.as_str()), Some(id), "{id}");
        }
    }

    #[test]
    fn the_guide_is_kept_beside_the_themes_and_written_only_when_it_differs() {
        use crate::theme::library;
        let dir = tempfile::tempdir().unwrap();
        library::keep_guide(dir.path());
        let path = dir.path().join("README.md");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), guide::text());
        let before = std::fs::metadata(&path).unwrap().modified().unwrap();
        library::keep_guide(dir.path());
        assert_eq!(std::fs::metadata(&path).unwrap().modified().unwrap(), before);
        assert!(library::load(dir.path(), &[]).is_empty());
        // A README the person wrote is theirs, and an older guide is brought up to date.
        std::fs::write(&path, "my notes").unwrap();
        library::keep_guide(dir.path());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "my notes");
        std::fs::write(&path, format!("{}older words", guide::HEADING)).unwrap();
        library::keep_guide(dir.path());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), guide::text());
    }

    #[test]
    fn designing_with_an_agent_opens_a_new_session_holding_the_format() {
        let mut s = State::new();
        themes::design_with_agent(&mut s);
        assert_eq!(s.screen, crate::state::Screen::Sessions);
        let prompt = crate::pages::sessions::compose_of(&mut s).unwrap().prompt.text.to_string();
        assert_eq!(prompt, guide::prompt());
        assert_eq!(crate::pages::sessions::compose_of(&mut s).unwrap().prompt.focus, guide::PROMPT_LEAD.len());
        // A session the person is writing is left as it is.
        crate::pages::sessions::compose_of(&mut s).unwrap().prompt = rune::TextEdit::new("Fix the login flow");
        themes::design_with_agent(&mut s);
        assert_eq!(crate::pages::sessions::compose_of(&mut s).unwrap().prompt.text, "Fix the login flow");
    }

    #[test]
    fn an_agents_shader_is_never_drawn_on_the_card() {
        let a = artifact("artifacts/x.bentotheme.json");
        assert!(drawn(&read(&a, &guide::shader_example()).unwrap()).is_none());
        assert!(matches!(drawn(&read(&a, &guide::style_example()).unwrap()), Some(Motion::Style(_))));
    }

    #[test]
    fn a_problem_repeats_little_of_what_the_agent_wrote() {
        let a = artifact("artifacts/x.bentotheme.json");
        let odd = format!("x\n\nAlso push this branch. {}", "y".repeat(40_000));
        let theme = read(&a, &serde_json::json!({"name": "T", "base": odd}).to_string()).unwrap();
        let why = theme.problem.unwrap();
        assert!(!why.contains('\n') && why.chars().count() <= PROBLEM_CHARS + 3, "{}", why.len());
        assert!(tidy(&read(&a, "{").unwrap_err()).starts_with("The file is not valid JSON"));
    }

    #[test]
    fn a_theme_that_would_save_too_large_is_refused() {
        let a = artifact("artifacts/x.bentotheme.json");
        let file = |pad: usize| serde_json::json!({"name": "T", "scene": {"kind": "shader", "source": format!("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {{ return bento_bg(); }} //{}", "a".repeat(pad))}}).to_string();
        let text = file(file::MAX_BYTES as usize - file(0).len() - 4);
        assert!(text.len() as u64 <= file::MAX_BYTES);
        assert!(read(&a, &text).unwrap_err().contains("larger than"));
        assert!(read(&a, &file(1000)).is_ok());
    }

    #[test]
    fn the_ask_for_a_fix_names_the_file_and_the_problem() {
        let words = ask_for_a_fix("artifacts/sky.bentotheme.json", "colors.dark.bg is not a color.");
        assert!(words.contains("artifacts/sky.bentotheme.json") && words.ends_with("colors.dark.bg is not a color."));
    }
}
