//! New project: a name, and either a repository on this machine or a new,
//! empty one the server makes, for work that starts from nothing.

use std::path::{Path, PathBuf};

use bento_client::NewProject;
use rune::{El, FileDialogOptions, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Dialog, Field, IconButtonVariant, Kit, TextInput};

use crate::data;
use crate::icons;
use crate::screens::parts::primary;
use crate::state::State;
use crate::theme::{Tokens, label};

pub struct Form {
    pub name: TextEdit,
    /// None starts the project with a new, empty repository.
    pub folder: Option<PathBuf>,
    /// The name this form filled in from a folder, replaced when another
    /// folder is chosen unless the person typed over it.
    filled: Option<String>,
    pub busy: bool,
    pub error: Option<String>,
}

impl Form {
    fn new() -> Form {
        let mut name = TextEdit::new("");
        name.focused = true;
        Form { name, folder: None, filled: None, busy: false, error: None }
    }

    fn ready(&self) -> bool {
        !self.busy && !self.name.text.trim().is_empty()
    }

    fn choose(&mut self, folder: PathBuf, taken: Vec<String>) {
        let current = self.name.text.trim();
        if current.is_empty() || self.filled.as_deref() == Some(current) {
            let base = folder.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| folder.display().to_string());
            let name = data::unique_project_name(&base, taken.iter().map(String::as_str));
            self.name = TextEdit::new(name.clone());
            self.filled = Some(name);
        }
        self.folder = Some(folder);
        self.error = None;
    }
}

pub fn open(s: &mut State) {
    if s.new_project.is_none() && !s.creating_project {
        s.picking_project = false;
        s.new_project = Some(Form::new());
    }
}

fn close(s: &mut State) {
    if !s.new_project.as_ref().is_some_and(|f| f.busy) {
        s.new_project = None;
    }
}

fn form(s: &mut State) -> &mut Form {
    s.new_project.as_mut().expect("the new project dialog is open")
}

fn choose_folder(_: &mut State, tx: &mut Tx) {
    let options = FileDialogOptions { title: "Choose a git repository".into(), ..Default::default() };
    tx.open_folder(options, |s: &mut State, result, _| match result {
        Ok(Some(path)) => {
            let taken = s.projects.iter().map(|p| p.name.clone()).collect();
            if let Some(f) = s.new_project.as_mut() {
                f.choose(path, taken);
            }
        }
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

fn submit(s: &mut State) {
    let Some(f) = s.new_project.as_mut().filter(|f| f.ready()) else { return };
    let name = f.name.text.trim().to_owned();
    let input = match &f.folder {
        Some(path) => NewProject::local(name, path.display().to_string()),
        None => NewProject::empty(name),
    };
    f.busy = true;
    f.error = None;
    if s.conn.spawn(move |c| data::Msg::ProjectCreated(c.create_project(&input).map_err(data::err))) {
        s.creating_project = true;
    } else {
        let f = form(s);
        f.busy = false;
        f.error = Some("Bento's server is not running.".into());
    }
}

/// The server's answer, while the dialog waits for it. False when no dialog
/// asked, so the caller reports the answer itself.
pub fn created(s: &mut State, result: &Result<bento_client::Project, String>) -> bool {
    let Some(f) = s.new_project.as_mut().filter(|f| f.busy) else { return false };
    match result {
        Ok(_) => s.new_project = None,
        Err(e) => {
            f.busy = false;
            f.error = Some(e.clone());
        }
    }
    true
}

pub fn dialog(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let Some(f) = &s.new_project else { return };
    let go = |s: &mut State, _: &mut Tx| submit(s);
    let name = Field::new()
        .label("Name")
        .control(
            TextInput::new(&f.name)
                .label("Name")
                .placeholder("My app")
                .width(None)
                .disabled(f.busy)
                .on_edit(|s: &mut State| &mut form(s).name)
                .on_submit(go)
                .build(k)
                .key("new-project-name"),
        )
        .build(k);
    let source = Field::new().label("Repository").control(source(f, t, k)).build(k);
    let mut body = col().w_full().px(16.0).gap(14.0).child(name).child(source);
    if let Some(e) = &f.error {
        body = body.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("new-project-error"));
    }
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .center_y()
        .child(spacer())
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(f.busy).on_press(close).build(k).key("new-project-cancel"))
        .child(primary(if f.busy { "Creating…" } else { "Create" }, t, f.ready(), go).key("new-project-create"));
    Dialog::new("new-project", "New project")
        .description("Agents work on branches of the project's repository.")
        .width(crate::theme::dialog::FORM)
        .fit()
        .open(true)
        .close_disabled(f.busy)
        .on_close(close)
        .child(body)
        .child(buttons)
        .build(k, layer);
}

/// Where the project's code comes from: a new repository unless a folder was
/// chosen, with one icon button to switch.
fn source(f: &Form, t: &Tokens, k: &Kit) -> El {
    let (glyph, title, detail, action) = match &f.folder {
        None => (
            &icons::PLUS,
            "New empty repository".to_owned(),
            "Bento makes the folder. Ask an agent to start the code.".to_owned(),
            icons::button(&icons::FOLDER, "Use a repository on this computer")
                .variant(IconButtonVariant::Neutral)
                .disabled(f.busy)
                .on_press(choose_folder)
                .build(k)
                .key("new-project-choose"),
        ),
        Some(path) => (
            &icons::FOLDER,
            folder_name(path),
            shown_path(path),
            icons::button(&icons::CLOSE, "Start with a new repository instead")
                .variant(IconButtonVariant::Neutral)
                .disabled(f.busy)
                .on_press(|s: &mut State, _: &mut Tx| {
                    let f = form(s);
                    f.folder = None;
                    if f.filled.as_deref() == Some(f.name.text.trim()) {
                        f.name = TextEdit::new("");
                        f.filled = None;
                    }
                })
                .build(k)
                .key("new-project-clear"),
        ),
    };
    let badge = row().size(32.0, 32.0).radius(8.0).center().fill(t.raised).child(rune::icon(glyph, 15.0).color(t.dim));
    let text = col()
        .gap(2.0)
        .grow(1.0)
        .shrink()
        .child(label(title, 13.0, 550.0, t.text).truncate())
        .child(label(detail, 12.0, 400.0, t.faint).truncate().selectable(true));
    row()
        .key("new-project-source")
        .w_full()
        .padding(10.0)
        .gap(10.0)
        .center_y()
        .radius(10.0)
        .border(1.0, t.line)
        .child(badge)
        .child(text)
        .child(action)
}

fn folder_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.display().to_string())
}

fn shown_path(path: &Path) -> String {
    match crate::shell_env::home().and_then(|home| path.strip_prefix(home).ok().map(Path::to_path_buf)) {
        Some(rest) => format!("~/{}", rest.display()),
        None => path.display().to_string(),
    }
}

pub const SCENES: &[crate::pages::Scene] = &[("new-project", scene_empty), ("new-project-typed", scene_typed), ("new-project-folder", scene_folder), ("new-project-error", scene_error)];

fn scene_form(s: &mut State) -> &mut Form {
    crate::fixtures::board(s);
    open(s);
    form(s)
}

fn scene_empty(s: &mut State) {
    scene_form(s);
}

fn scene_typed(s: &mut State) {
    scene_form(s).name = TextEdit::new("Weather app");
}

fn scene_folder(s: &mut State) {
    scene_form(s).choose(PathBuf::from("/Users/me/projects/site"), vec!["bento".into()]);
}

fn scene_error(s: &mut State) {
    let f = scene_form(s);
    f.name = TextEdit::new("Weather app");
    f.error = Some("Bento could not create a folder for this project. Check that git is installed.".into());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_names_the_project_until_the_person_types() {
        let mut f = Form::new();
        assert!(!f.ready());
        f.choose(PathBuf::from("/tmp/site"), vec!["site".into()]);
        assert_eq!(f.name.text, "site 2");
        assert!(f.ready());
        f.choose(PathBuf::from("/tmp/shop"), vec![]);
        assert_eq!(f.name.text, "shop", "a filled in name follows the folder");
        f.name = TextEdit::new("Storefront");
        f.choose(PathBuf::from("/tmp/web"), vec![]);
        assert_eq!(f.name.text, "Storefront", "a typed name stays");
    }
}
