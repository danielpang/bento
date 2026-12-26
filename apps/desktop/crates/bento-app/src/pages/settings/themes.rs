//! The themes a person keeps: reading them from their folders (`theme::library`), saving,
//! copying and removing them, and the rotation Next Theme goes through.

use rune::{El, el, row};
use rune_kit::{ControlSize, IconButtonVariant, Kit};

use super::{Confirm, Msg, Pending, theme_editor};
use crate::icons;
use crate::state::State;
use crate::theme::custom::Custom;
use crate::theme::{Tokens, catalog, file, library, trial};

/// Reads the themes at launch, moving ones kept the old way into folders, and follows the
/// folder from then on.
pub fn load(s: &mut State) {
    let dir = library::dir();
    let moved = library::migrate(&crate::data::data_dir().join("mac-app"), &dir);
    s.settings.custom = library::load(&dir, &[]);
    s.settings.rotation = library::rotation(&dir);
    if !moved.is_empty() {
        s.settings.rotation.extend(moved);
        keep_rotation(s);
    }
    if std::fs::create_dir_all(&dir).is_ok() {
        library::keep_guide(&dir);
        let bus = s.conn.bus.clone();
        library::watch(dir, move || bus.send(Msg::ThemesChanged));
        let bus = s.conn.bus.clone();
        trial::settle_through(move |trial| bus.send(Msg::ShaderSettled(trial)));
    }
}

/// The folder changed, by this app or anything else. While the app runs, a chosen theme whose
/// folder is gone stays chosen and draws as Bento's, so one being rewritten comes back as itself.
pub fn reload(s: &mut State) {
    let dir = library::dir();
    let loaded = library::load(&dir, &s.settings.custom);
    // Only then: a background the person picked over a scene stays picked.
    if adopt(s, loaded) {
        crate::backdrop::follow_theme(s);
    }
    follow_shader(s);
    s.settings.rotation = library::rotation(&dir);
}

/// A shader's file changed while its theme is being edited: the draft shows the file, unless
/// the editor itself changed the shader.
fn follow_shader(s: &mut State) {
    let Some(e) = s.settings.editor.as_mut() else { return };
    let Some(on_disk) = s.settings.custom.iter().find(|c| c.id == e.draft.id) else { return };
    // A background the person has not picked in this edit is the file's: saving the draft
    // must not take away a scene written meanwhile.
    if !e.picked {
        (e.draft.scene, e.draft.shader, e.taken) = (on_disk.scene, on_disk.shader.clone(), on_disk.scene);
        e.own = on_disk.shader.clone().filter(|shader| shader.starter_index().is_none());
    } else if let (Some(shader), Some(false)) = (&on_disk.shader, e.draft.shader.as_ref().map(|shader| shader.unsaved)) {
        e.draft.shader = Some(shader.clone());
        e.own = Some(shader.clone());
    }
}

/// Takes `themes` as the person's own, and says whether the chosen theme gained or lost its
/// scene by it.
fn adopt(s: &mut State, themes: Vec<Custom>) -> bool {
    let animated = |s: &State| crate::theme::motion(&s.settings.theme, &s.settings.custom).is_some();
    let was = animated(s);
    s.settings.custom = themes;
    animated(s) != was
}

/// Why a theme's shader is left out of this run, when it is.
pub fn left_out(c: &Custom) -> Option<&'static str> {
    let shader = c.shader.as_ref().filter(|shader| shader.error.is_none())?;
    if trial::off() {
        Some("Shader backgrounds are off for this launch.")
    } else if !trial::allows(shader.mark()) {
        Some("Bento closed while this shader was drawing, so it is left out. Pick the theme to try it again.")
    } else {
        None
    }
}

/// Says at launch what the safe start left out.
pub fn say_left_out(s: &mut State) {
    let chosen = s.settings.custom.iter().find(|c| c.id == s.settings.theme);
    if let Some(why) = chosen.and_then(left_out) {
        s.toast(why);
    }
}

pub fn is_known(s: &State, id: &str) -> bool {
    s.settings.custom.iter().any(|c| c.id == id) || catalog::THEMES.iter().any(|t| t.id == id)
}

pub fn free_id(s: &State, name: &str) -> String {
    let dir = library::dir();
    file::free_id(name, |id| s.settings.custom.iter().any(|c| c.id == id) || library::folder(&dir, id).exists())
}

fn keep_rotation(s: &mut State) {
    if let Err(e) = library::save_rotation(&library::dir(), &s.settings.rotation) {
        s.toast(format!("Could not save your theme rotation: {e}"));
    }
}

pub fn starred(s: &State, id: &str) -> bool {
    s.settings.rotation.iter().any(|r| r == id)
}

pub fn star(s: &mut State, id: &str, on: bool) {
    s.settings.rotation.retain(|r| r != id);
    if on {
        s.settings.rotation.push(id.to_owned());
    }
    keep_rotation(s);
}

/// Writes `theme` to its folder. A theme saved for the first time joins the rotation.
pub fn save(s: &mut State, theme: &Custom, new: bool) -> bool {
    if let Err(e) = library::save(&library::dir(), theme) {
        s.toast(format!("Could not save the theme: {e}"));
        return false;
    }
    reload(s);
    if new {
        star(s, &theme.id, true);
    }
    true
}

pub fn remove(s: &mut State, id: &str) {
    if let Err(e) = library::remove(&library::dir(), id) {
        s.toast(format!("Could not delete the theme: {e}"));
        return;
    }
    if s.settings.editor.as_ref().is_some_and(|e| e.draft.id == id) {
        s.settings.editor = None;
    }
    reload(s);
    if starred(s, id) {
        star(s, id, false);
    }
    if s.settings.theme == id {
        super::choose_theme(s, catalog::BENTO.to_owned());
    }
}

/// Makes a theme of the person's own from theme `id`, and opens it in the editor.
pub fn duplicate(s: &mut State, id: &str, dark: bool) {
    let dir = library::dir();
    let made = match s.settings.custom.iter().find(|c| c.id == id).cloned() {
        Some(from) => {
            let name = format!("{} copy", from.name);
            let to = free_id(s, &name);
            library::copy(&dir, &from, &to, &name).map(|()| to)
        }
        None => {
            let name = format!("{} copy", catalog::find(id).name);
            let to = free_id(s, &name);
            library::save(&dir, &Custom { scene: crate::theme::look(id, &[]), ..Custom::based_on(to.clone(), name, id) }).map(|()| to)
        }
    };
    match made {
        Err(e) => s.toast(format!("Could not copy the theme: {e}")),
        Ok(to) => {
            reload(s);
            star(s, &to, true);
            theme_editor::edit(s, &to, dark);
        }
    }
}

fn ask_to_remove(s: &mut State, id: String, name: &str) {
    s.settings.confirm = Some(Confirm {
        title: format!("Delete {name}?"),
        description: "The theme and its folder go for good. Bento switches back to its own colors if this one is in use.".to_owned(),
        label: "Delete",
        danger: true,
        action: Pending::RemoveTheme(id),
    });
}

/// Opens a new session whose message holds the theme format, with the caret where the person's
/// own words go.
pub fn design_with_agent(s: &mut State) {
    crate::pages::show(s, crate::state::Screen::Sessions);
    s.sessions.archive = None;
    let drafted = crate::pages::sessions::compose_of(s).is_some_and(|c| !c.prompt.text.trim().is_empty() && c.prompt.text != crate::theme::guide::prompt()) || crate::attach::has_files(s, crate::attach::Target::Compose);
    if drafted {
        s.toast("Send or clear the session you are writing, then ask again.");
        return;
    }
    crate::pages::sessions::compose(s);
    if let Some(compose) = crate::pages::sessions::compose_of(s) {
        compose.prompt = rune::TextEdit::new(crate::theme::guide::prompt());
        (compose.prompt.anchor, compose.prompt.focus) = (crate::theme::guide::PROMPT_LEAD.len(), crate::theme::guide::PROMPT_LEAD.len());
        compose.prompt.focused = true;
    }
}

pub(super) fn show_folder(s: &mut State, id: &str) {
    let folder = library::folder(&library::dir(), id);
    let mut shows = std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" });
    if let Err(e) = shows.arg(folder).spawn() {
        s.toast(format!("Could not show the folder: {e}"));
    }
}

/// Every theme in the order Appearance lists them: animated, colors, then the person's own.
fn order(s: &State) -> Vec<&str> {
    let built_in = |animated: bool| catalog::THEMES.iter().filter(move |t| t.scene.is_some() == animated).map(|t| t.id);
    built_in(true).chain(built_in(false)).chain(s.settings.custom.iter().map(|c| c.id.as_str())).collect()
}

pub fn name_of<'a>(s: &'a State, id: &str) -> &'a str {
    s.settings.custom.iter().find(|c| c.id == id).map_or_else(|| catalog::find(id).name, |c| c.name.as_str())
}

/// Next Theme and Previous Theme: the starred themes in turn, or every theme when fewer than two are.
pub fn cycle(s: &mut State, forward: bool) {
    let Some(next) = library::step(&order(s), &s.settings.rotation, &s.settings.theme, forward).map(str::to_owned) else { return };
    let name = name_of(s, &next).to_owned();
    super::choose_theme(s, next);
    if let Some(last) = s.theme_notice.take() {
        s.dismiss(last);
    }
    s.toast(name);
    s.theme_notice = s.toasts.last().map(|t| t.id);
}

/// What a pointer over a theme's card offers, on the corner of its preview. `card` is the
/// card's key, so the keyboard reaching a button shows them too.
#[allow(clippy::too_many_arguments)]
pub fn actions(s: &State, id: &str, name: &str, own: Option<&Custom>, card: &str, window_dark: bool, t: &Tokens, k: &Kit) -> El {
    // A theme whose file could not be read shows stand-in colors, which are not its to edit or copy.
    let (own, readable) = (own.is_some(), own.is_none_or(|c| !c.unread));
    let small = |glyph: &'static rune::Icon, name: String| icons::button(glyph, &name).variant(IconButtonVariant::GhostMuted).control_size(ControlSize::Mini);
    let mut bar = row().gap(1.0).padding(2.0).radius(7.0).fill(t.raised).border(1.0, t.line);
    if own && readable {
        let at = id.to_owned();
        bar = bar.child(small(&icons::EDIT, format!("Edit {name}")).on_press(move |s: &mut State| theme_editor::edit(s, &at, window_dark)).build(k).key(format!("edit-theme-{id}")));
    }
    if readable {
        let at = id.to_owned();
        bar = bar.child(small(&icons::COPY, format!("Duplicate {name}")).on_press(move |s: &mut State| duplicate(s, &at, window_dark)).build(k).key(format!("copy-theme-{id}")));
    }
    let (at, on) = (id.to_owned(), starred(s, id));
    let says = if on { format!("Take {name} out of the rotation") } else { format!("Add {name} to the rotation") };
    bar = bar.child(
        small(if on { &icons::STAR_ON } else { &icons::STAR }, says)
            .pressed(on)
            .on_press(move |s: &mut State| star(s, &at, !on))
            .build(k)
            .key(format!("star-theme-{id}")),
    );
    if own {
        let (at, shows) = (id.to_owned(), if cfg!(target_os = "macos") { "Show in Finder" } else { "Show in its folder" });
        bar = bar.child(small(&icons::FOLDER, format!("{shows}: {name}")).on_press(move |s: &mut State| show_folder(s, &at)).build(k).key(format!("show-theme-{id}")));
        let (at, named) = (id.to_owned(), name.to_owned());
        bar = bar.child(small(&icons::REMOVE, format!("Delete {name}")).on_press(move |s: &mut State| ask_to_remove(s, at.clone(), &named)).build(k).key(format!("remove-theme-{id}")));
    }
    el().pin(None, Some(9.0), Some(9.0), None).group_opacity(0.0, 1.0).group_focus_within(card.to_owned()).child(bar)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_draft_follows_its_shaders_file_unless_the_editor_changed_it() {
        use crate::theme::shader::Shader;
        let mut s = State::new();
        let mut sea = Custom::based_on("sea".into(), "Sea".into(), "nord");
        sea.shader = Some(Shader::new("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> { return bento_bg(); }", Some("scene.wgsl".into()), vec![], vec![], vec![]));
        s.settings.custom = vec![sea.clone()];
        theme_editor::edit(&mut s, "sea", true);
        let mut changed = sea.clone();
        changed.shader = Some(Shader::new("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> { return bento_accent(); }", Some("scene.wgsl".into()), vec![], vec![], vec![]));
        s.settings.custom = vec![changed.clone()];
        follow_shader(&mut s);
        assert_eq!(s.settings.editor.as_ref().unwrap().draft.shader, changed.shader);
        let starter = Shader::starter(2, &sea.dark, &sea.light);
        let e = s.settings.editor.as_mut().unwrap();
        (e.draft.shader, e.picked) = (Some(starter.clone()), true);
        s.settings.custom = vec![sea.clone()];
        follow_shader(&mut s);
        assert_eq!(s.settings.editor.as_ref().unwrap().draft.shader, Some(starter));
        // A still theme open in the editor gains a scene on disk: the untouched draft takes it.
        let still = Custom { shader: None, ..sea.clone() };
        s.settings.custom = vec![still];
        theme_editor::edit(&mut s, "sea", true);
        s.settings.custom = vec![sea.clone()];
        follow_shader(&mut s);
        let e = s.settings.editor.as_ref().unwrap();
        assert_eq!((&e.draft.shader, &e.own), (&sea.shader, &sea.shader));
    }

    #[test]
    fn the_background_follows_only_a_scene_gained_or_lost() {
        let mut s = State::new();
        let still = Custom::based_on("mine".into(), "Mine".into(), "nord");
        let moving = Custom { scene: crate::theme::look("tide", &[]), ..still.clone() };
        s.settings.theme = "mine".into();
        assert!(!adopt(&mut s, vec![still.clone()]));
        assert!(adopt(&mut s, vec![moving.clone()]), "its file gained a scene");
        assert!(!adopt(&mut s, vec![Custom { name: "Renamed".into(), ..moving.clone() }]), "any other change leaves a picked background alone");
        assert!(adopt(&mut s, vec![still]), "its file lost the scene");
        s.settings.theme = "tide".into();
        assert!(!adopt(&mut s, vec![moving]), "another theme's scene is not the chosen one's");
    }
}
