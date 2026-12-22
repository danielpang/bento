//! New project: a name, and where its code lives. That is one or more git
//! repositories on this machine, or a new, empty one the server makes.

use std::path::{Path, PathBuf};

use bento_client::NewProject;
use rune::{El, FileDialogOptions, ScrollSpec, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Dialog, Field, IconButtonVariant, Kit, SegmentedControl, TextInput};

use crate::data;
use crate::icons;
use crate::screens::parts::primary;
use crate::state::State;
use crate::theme::{Tokens, label};

/// The server refuses a project with more.
const MAX_REPOSITORIES: usize = 20;

/// Four rows and a half, so a longer list shows there is more to scroll to.
const LIST_HEIGHT: f32 = 225.0;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Source {
    Existing,
    Empty,
}

pub struct Form {
    pub name: TextEdit,
    source: Source,
    folders: Vec<PathBuf>,
    /// The name this form filled in from a folder, replaced when the first
    /// folder changes unless the person typed over it.
    filled: Option<String>,
    drop_over: bool,
    pub busy: bool,
    pub error: Option<String>,
}

impl Form {
    fn new() -> Form {
        let mut name = TextEdit::new("");
        name.focused = true;
        Form { name, source: Source::Existing, folders: Vec::new(), filled: None, drop_over: false, busy: false, error: None }
    }

    fn ready(&self) -> bool {
        !self.busy && !self.name.text.trim().is_empty() && (self.source == Source::Empty || !self.folders.is_empty())
    }

    fn add(&mut self, folders: Vec<PathBuf>, taken: &[String]) {
        self.source = Source::Existing;
        self.error = None;
        for folder in folders {
            if self.folders.contains(&folder) {
                continue;
            }
            if !in_repository(&folder) {
                self.error = Some(format!("{} is not a git repository.", folder_name(&folder)));
            } else if self.folders.len() == MAX_REPOSITORIES {
                self.error = Some(format!("A project can have up to {MAX_REPOSITORIES} repositories."));
                break;
            } else {
                self.folders.push(folder);
            }
        }
        self.fill_name(taken);
    }

    fn remove(&mut self, folder: &Path, taken: &[String]) {
        self.folders.retain(|f| f != folder);
        self.error = None;
        self.fill_name(taken);
    }

    fn pick(&mut self, source: Source, taken: &[String]) {
        self.source = source;
        self.error = None;
        self.fill_name(taken);
    }

    /// Names the project after its first folder until the person types a name.
    fn fill_name(&mut self, taken: &[String]) {
        let current = self.name.text.trim();
        if !current.is_empty() && self.filled.as_deref() != Some(current) {
            return;
        }
        let first = self.folders.first().filter(|_| self.source == Source::Existing);
        self.filled = first.map(|f| data::unique_project_name(&folder_name(f), taken.iter().map(String::as_str)));
        let name = self.filled.clone().unwrap_or_default();
        if self.name.text != name {
            self.name = TextEdit::new(name);
        }
    }

    fn input(&self) -> NewProject {
        let name = self.name.text.trim();
        match self.source {
            Source::Existing => NewProject::with_repositories(name, self.folders.iter().map(|f| f.display().to_string())),
            Source::Empty => NewProject::empty(name),
        }
    }
}

/// A checkout, a worktree (whose `.git` is a file), a bare repository, or a folder inside one.
fn in_repository(folder: &Path) -> bool {
    let bare = folder.join("HEAD").is_file() && folder.join("objects").is_dir();
    folder.is_dir() && (bare || folder.ancestors().any(|f| f.join(".git").exists()))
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

fn taken(s: &State) -> Vec<String> {
    s.projects.iter().map(|p| p.name.clone()).collect()
}

fn add_folders(s: &mut State, folders: Vec<PathBuf>) {
    let taken = taken(s);
    if let Some(f) = s.new_project.as_mut().filter(|f| !f.busy) {
        f.add(folders, &taken);
    }
}

fn choose_folders(_: &mut State, tx: &mut Tx) {
    let options = FileDialogOptions {
        title: "Choose git repositories".into(),
        message: Some("Choose one or more git repositories for this project.".into()),
        confirm_label: Some("Add".into()),
        ..Default::default()
    };
    tx.open_folders(options, |s: &mut State, result, tx| {
        // The answer comes on a later frame, when another window may have drawn last.
        s.enter_window(tx);
        match result {
            Ok(Some(paths)) => add_folders(s, paths),
            Ok(None) => {}
            Err(e) => s.toast(e.to_string()),
        }
    });
}

fn submit(s: &mut State) {
    let Some(f) = s.new_project.as_mut().filter(|f| f.ready()) else { return };
    let input = f.input();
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
    let mut body = col().w_full().px(16.0).gap(14.0).child(name).child(code(f, t, k));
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
        .description("Agents work on branches of the project's repositories.")
        .width(crate::theme::dialog::FORM)
        .fit()
        .open(true)
        .close_disabled(f.busy)
        .on_close(close)
        .child(body)
        .child(buttons)
        .build(k, layer);
}

/// Where the project's code comes from, and what was chosen.
fn code(f: &Form, t: &Tokens, k: &Kit) -> El {
    let pick = SegmentedControl::new(&["Existing repositories", "New repository"], Some(usize::from(f.source == Source::Empty)))
        .label("Code")
        .aria_disabled(f.busy)
        .on_pick(|s: &mut State, i: usize, _: &mut Tx| {
            let taken = taken(s);
            form(s).pick(if i == 0 { Source::Existing } else { Source::Empty }, &taken);
        })
        .width(None)
        .build(k)
        .key("new-project-source");
    let body = match f.source {
        Source::Empty => empty(t),
        Source::Existing if f.folders.is_empty() => well(f, t),
        Source::Existing => chosen(f, t, k),
    };
    col().w_full().gap(8.0).child(label("Code", 13.0, 550.0, t.text)).child(pick).child(body)
}

/// Takes repositories dragged in from another app while the dialog is idle.
fn drop_target(el: El, f: &Form) -> El {
    if f.busy {
        return el;
    }
    el.on_drop_files(|s: &mut State, paths: &[PathBuf], tx: &mut Tx| {
        s.enter_window(tx);
        if let Some(f) = s.new_project.as_mut() {
            f.drop_over = false;
        }
        add_folders(s, paths.to_vec());
    })
    .on_drop_hover(|s: &mut State, over, tx: &mut Tx| {
        s.enter_window(tx);
        if let Some(f) = s.new_project.as_mut() {
            f.drop_over = over;
        }
    })
}

/// The whole box opens the picker.
fn well(f: &Form, t: &Tokens) -> El {
    let el = col()
        .key("new-project-choose")
        .w_full()
        .py(22.0)
        .px(16.0)
        .gap(4.0)
        .center()
        .radius(10.0)
        .border(1.0, if f.drop_over { t.focus } else { t.line })
        .fill(t.raised.alpha(if f.drop_over { 0.9 } else { 0.45 }))
        .hover_fill(t.raised)
        .role("button")
        .label("Choose folders")
        .focusable(true)
        .disabled(f.busy)
        .on_press(choose_folders)
        .child(rune::icon(&icons::FOLDER, 20.0).color(t.dim))
        .child(label("Choose folders…", 13.0, 550.0, t.text).mt(4.0))
        .child(label("Or drop them here. Pick several if the project spans repositories.", 12.0, 400.0, t.faint).wrap());
    drop_target(el, f)
}

/// The chosen repositories, with a last row that adds more.
fn chosen(f: &Form, t: &Tokens, k: &Kit) -> El {
    let mut list = col().key("new-project-list").w_full().max_h(LIST_HEIGHT).scroll(ScrollSpec::default());
    let line = || row().w_full().h(1.0).fill(t.line);
    for (i, folder) in f.folders.iter().enumerate() {
        if i > 0 {
            list = list.child(line());
        }
        list = list.child(repository_row(folder, f.busy, t, k));
    }
    let add = row()
        .key("new-project-add")
        .w_full()
        .px(10.0)
        .py(9.0)
        .gap(10.0)
        .center_y()
        .hover_fill(t.raised)
        .role("button")
        .label("Add another repository")
        .focusable(true)
        .disabled(f.busy)
        .on_press(choose_folders)
        .child(row().size(28.0, 20.0).center().child(rune::icon(&icons::PLUS, 14.0).color(t.dim)))
        .child(label("Add another repository", 13.0, 500.0, t.dim));
    let el = col()
        .key("new-project-folders")
        .w_full()
        .radius(10.0)
        .clip_rounded(10.0)
        .border(1.0, if f.drop_over { t.focus } else { t.line })
        .child(list)
        .child(line())
        .child(add);
    drop_target(el, f)
}

fn repository_row(folder: &Path, busy: bool, t: &Tokens, k: &Kit) -> El {
    let name = folder_name(folder);
    let gone = folder.to_path_buf();
    let remove = icons::button(&icons::CLOSE, &format!("Remove {name}"))
        .variant(IconButtonVariant::GhostMuted)
        .disabled(busy)
        .on_press(move |s: &mut State, _: &mut Tx| {
            let taken = taken(s);
            form(s).remove(&gone, &taken);
        })
        .build(k)
        .key("remove");
    row()
        .key(format!("new-project-folder-{}", folder.display()))
        .w_full()
        .px(10.0)
        .py(8.0)
        .gap(10.0)
        .center_y()
        .child(badge(&icons::GIT, t))
        .child(two_lines(name, shown_path(folder), t))
        .child(remove)
}

fn empty(t: &Tokens) -> El {
    row()
        .key("new-project-empty")
        .w_full()
        .padding(10.0)
        .gap(10.0)
        .center_y()
        .radius(10.0)
        .border(1.0, t.line)
        .child(badge(&icons::PLUS, t))
        .child(two_lines("Start from nothing".into(), "Bento makes an empty repository. Ask an agent to write the first code.".into(), t))
}

fn badge(glyph: &'static rune::Icon, t: &Tokens) -> El {
    row().size(28.0, 28.0).radius(7.0).center().fill(t.raised).child(rune::icon(glyph, 14.0).color(t.dim))
}

fn two_lines(title: String, detail: String, t: &Tokens) -> El {
    col()
        .gap(2.0)
        .grow(1.0)
        .shrink()
        .child(label(title, 13.0, 550.0, t.text).truncate())
        .child(label(detail, 12.0, 400.0, t.faint).truncate())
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

pub const SCENES: &[crate::pages::Scene] = &[
    ("new-project", scene_choose),
    ("new-project-folder", scene_folder),
    ("new-project-folders", scene_folders),
    ("new-project-many", scene_many),
    ("new-project-empty", scene_empty),
    ("new-project-error", scene_error),
];

fn scene_form(s: &mut State) -> &mut Form {
    crate::fixtures::board(s);
    open(s);
    form(s)
}

fn scene_choose(s: &mut State) {
    scene_form(s);
}

/// Fixture folders are not on disk, so they skip the repository check.
fn scene_chosen(s: &mut State, folders: &[&str]) {
    let f = scene_form(s);
    f.folders = folders.iter().map(PathBuf::from).collect();
    f.fill_name(&[]);
}

fn scene_folder(s: &mut State) {
    scene_chosen(s, &["/Users/me/projects/storefront"]);
}

fn scene_folders(s: &mut State) {
    scene_chosen(s, &["/Users/me/projects/storefront", "/Users/me/projects/storefront-api", "/Users/me/projects/design-system"]);
}

fn scene_many(s: &mut State) {
    let folders: Vec<String> = (1..=9).map(|n| format!("/Users/me/projects/service-{n}")).collect();
    scene_chosen(s, &folders.iter().map(String::as_str).collect::<Vec<_>>());
}

fn scene_empty(s: &mut State) {
    let f = scene_form(s);
    f.source = Source::Empty;
    f.name = TextEdit::new("Weather app");
}

fn scene_error(s: &mut State) {
    scene_chosen(s, &["/Users/me/projects/storefront"]);
    form(s).error = Some("Downloads is not a git repository.".into());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn checkout(root: &Path, name: &str) -> PathBuf {
        let dir = root.join(name);
        std::fs::create_dir_all(dir.join(".git")).unwrap();
        dir
    }

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("bento-new-project-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn the_first_folder_names_the_project_until_the_person_types() {
        let root = temp("names");
        let (site, shop) = (checkout(&root, "site"), checkout(&root, "shop"));
        let mut f = Form::new();
        assert!(!f.ready());
        f.add(vec![site.clone(), shop.clone()], &["site".into()]);
        assert_eq!(f.name.text, "site 2");
        assert!(f.ready());
        f.remove(&site, &[]);
        assert_eq!(f.name.text, "shop", "a filled in name follows the first folder");
        f.name = TextEdit::new("Storefront");
        f.add(vec![site], &[]);
        f.remove(&shop, &[]);
        assert_eq!(f.name.text, "Storefront", "a typed name stays");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn only_repositories_are_added_and_each_once() {
        let root = temp("checks");
        let site = checkout(&root, "site");
        let plain = root.join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        let file = site.join("README.md");
        std::fs::write(&file, "").unwrap();
        let mut f = Form::new();
        f.add(vec![site.clone(), plain, site.clone()], &[]);
        assert_eq!(f.folders, [site.clone()], "the good folder stays when another is refused");
        assert_eq!(f.error.as_deref(), Some("plain is not a git repository."));
        f.add(vec![file], &[]);
        assert_eq!(f.folders, [site], "a file inside a repository is not one");
        assert_eq!(f.error.as_deref(), Some("README.md is not a git repository."));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn a_folders_name_does_not_follow_to_a_new_repository() {
        let root = temp("switch");
        let mut f = Form::new();
        f.add(vec![checkout(&root, "site")], &[]);
        f.pick(Source::Empty, &[]);
        assert_eq!(f.name.text, "");
        f.pick(Source::Existing, &[]);
        assert_eq!(f.name.text, "site");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn an_existing_project_needs_a_folder_and_a_new_one_does_not() {
        let mut f = Form::new();
        f.name = TextEdit::new("Weather app");
        assert!(!f.ready());
        f.source = Source::Empty;
        assert!(f.ready());
        assert!(f.input().new_repository && f.input().repositories.is_empty());
    }
}
