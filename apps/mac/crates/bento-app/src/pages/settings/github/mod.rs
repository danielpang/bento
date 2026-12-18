//! The GitHub section of Settings: the push token, whether stage write-ups
//! ride into pull requests, the pull request description template, and
//! commit attribution. The token is one of the
//! saved secrets the Agents section loads, and shares its list, drafts and
//! save path.

mod fixtures;

use bento_client::{GITHUB_TOKEN, GithubCommitIdentity, GithubPrSettings};
use rune::{El, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Field, IconButton, IconButtonVariant, Kit, Switch, TextArea, TextInput};

use super::agents::{input, save, saved_secret};
use super::{Confirm, Load, Pending, heading, line, note, panel, state_line, title_row};
use crate::icons;
use crate::data;
use crate::metal;
use crate::pages::Scene;
use crate::screens::parts::key;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

#[derive(Default)]
pub struct Page {
    /// A failure hides the switch: an older server has no such route.
    pub notes: Load<GithubPrSettings>,
    pub notes_busy: bool,
    pub template: TextEdit,
    pub template_busy: bool,
    /// A failure, or a server that is not local, hides the card.
    pub identity: Load<GithubCommitIdentity>,
    pub name: TextEdit,
    pub email: TextEdit,
    pub identity_busy: bool,
}

pub enum Msg {
    Notes(Result<GithubPrSettings, String>),
    NotesSaved { previous: bool, result: Result<(), String> },
    /// `reset` when the default was put back.
    TemplateSaved { reset: bool, result: Result<String, String> },
    Identity(Result<GithubCommitIdentity, String>),
    IdentitySaved(Result<(), String>),
}

fn page(s: &mut State) -> &mut Page {
    &mut s.settings.github
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Notes(r) => {
            let p = page(s);
            if let Ok(n) = &r {
                p.template = TextEdit::new(n.pull_request_template.clone().unwrap_or_default());
            }
            p.notes = r.into();
        }
        Msg::TemplateSaved { reset, result } => {
            let p = page(s);
            p.template_busy = false;
            match result {
                Ok(saved) => {
                    p.template = TextEdit::new(saved.clone());
                    if let Load::Ready(n) = &mut p.notes {
                        n.pull_request_template = Some(saved);
                    }
                    s.toast(if reset { "Pull requests use Bento's template again." } else { "Pull requests use this template from the next run." });
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::NotesSaved { previous, result } => {
            page(s).notes_busy = false;
            if let Err(e) = result {
                if let Load::Ready(n) = &mut page(s).notes {
                    n.include_stage_notes_in_pr = previous;
                }
                s.toast(e);
            }
        }
        Msg::Identity(r) => {
            let p = page(s);
            if let Ok(i) = &r {
                p.name = TextEdit::new(i.git_author_name.clone().unwrap_or_default());
                p.email = TextEdit::new(i.git_author_email.clone().unwrap_or_default());
            }
            p.identity = r.into();
        }
        Msg::IdentitySaved(result) => {
            page(s).identity_busy = false;
            match result {
                Ok(()) => {
                    s.toast("Agent commits will use this identity from the next run.");
                    load_identity(s);
                }
                Err(e) => s.toast(e),
            }
        }
    }
}

pub fn enter(s: &mut State) {
    let p = page(s);
    *p = Page::default();
    s.conn.spawn(|c| super::Msg::Github(Msg::Notes(c.github_settings().map_err(data::err))));
    load_identity(s);
}

fn load_identity(s: &mut State) {
    s.conn.spawn(|c| super::Msg::Github(Msg::Identity(c.git_identity().map_err(data::err))));
}

fn set_notes(s: &mut State, include: bool) {
    let p = page(s);
    let Load::Ready(n) = &mut p.notes else { return };
    if p.notes_busy {
        return;
    }
    let previous = n.include_stage_notes_in_pr;
    n.include_stage_notes_in_pr = include;
    p.notes_busy = true;
    if !s.conn.spawn(move |c| super::Msg::Github(Msg::NotesSaved { previous, result: c.set_github_stage_notes(include).map_err(data::err) })) {
        let p = page(s);
        p.notes_busy = false;
        if let Load::Ready(n) = &mut p.notes {
            n.include_stage_notes_in_pr = previous;
        }
    }
}

fn saved_template(p: &Page) -> Option<&str> {
    match &p.notes {
        Load::Ready(n) => n.pull_request_template.as_deref(),
        _ => None,
    }
}

fn template_dirty(p: &Page) -> bool {
    saved_template(p).is_some_and(|saved| saved.trim() != p.template.text.trim())
}

fn save_template(s: &mut State, reset: bool) {
    let p = page(s);
    if p.template_busy || (!reset && (!template_dirty(p) || p.template.text.trim().is_empty())) {
        return;
    }
    let text = (!reset).then(|| p.template.text.clone());
    p.template_busy = true;
    if !s.conn.spawn(move |c| {
        super::Msg::Github(Msg::TemplateSaved { reset, result: c.set_github_pull_request_template(text.as_deref()).map_err(data::err) })
    }) {
        page(s).template_busy = false;
    }
}

fn discard_template(s: &mut State) {
    let p = page(s);
    if let Some(saved) = saved_template(p) {
        p.template = TextEdit::new(saved);
    }
}

fn stored(i: &GithubCommitIdentity) -> (&str, &str) {
    (i.git_author_name.as_deref().unwrap_or(""), i.git_author_email.as_deref().unwrap_or(""))
}

fn dirty(p: &Page) -> bool {
    match &p.identity {
        Load::Ready(i) => stored(i) != (p.name.text.as_str(), p.email.text.as_str()),
        _ => false,
    }
}

fn save_identity(s: &mut State) {
    let p = page(s);
    if p.identity_busy || !dirty(p) {
        return;
    }
    let (name, email) = (p.name.text.clone(), p.email.text.clone());
    p.identity_busy = true;
    if !s.conn.spawn(move |c| super::Msg::Github(Msg::IdentitySaved(c.set_git_identity(&name, &email).map_err(data::err)))) {
        page(s).identity_busy = false;
    }
}

fn discard_identity(s: &mut State) {
    let p = page(s);
    if let Load::Ready(i) = &p.identity {
        let (name, email) = stored(i);
        (p.name, p.email) = (TextEdit::new(name), TextEdit::new(email));
    }
}

pub fn view(s: &State, t: &Tokens, k: &Kit, _layer: &mut Vec<El>) -> El {
    let mut c = col()
        .w_full()
        .gap(14.0)
        .child(heading("GitHub", "Needs a fine grained token with Contents and Pull requests write access.", t))
        .child(token(s, t, k));
    if let Some(p) = template(s, t, k) {
        c = c.child(p);
    }
    if let Some(i) = identity(s, t, k) {
        c = c.child(i);
    }
    c
}

fn token(s: &State, t: &Tokens, k: &Kit) -> El {
    let busy = s.settings.busy;
    let mut p = panel("github-token", t).child(title_row("Token", None, t));
    let secrets = match &s.settings.agents.secrets {
        Load::Ready(list) => list.as_slice(),
        Load::Loading => return p.child(state_line("Loading the saved token.", t)),
        Load::Failed(e) => {
            return p
                .child(label("Could not load saved credentials, so this cannot say whether a token is set.", 12.5, 450.0, t.failed).wrap().key("github-token-failed"))
                .child(note(e.clone(), t).selectable(true));
        }
    };
    let saved = saved_secret(secrets, GITHUB_TOKEN);
    p = match saved {
        Some(x) => {
            let id = x.id.clone();
            let remove = move |s: &mut State, _: &mut Tx| s.settings.confirm = Some(confirm_remove(id.clone()));
            p.child(
                row()
                    .key("github-token-saved")
                    .w_full()
                    .px(10.0)
                    .py(4.0)
                    .gap(8.0)
                    .radius(7.0)
                    .center_y()
                    .fill(t.raised)
                    .child(label("Saved", 12.0, 450.0, t.dim))
                    .child(mono(x.hint.clone().unwrap_or_default(), 12.0, t.dim).shrink())
                    .child(spacer())
                    .child(icons::button(&icons::REMOVE, "Remove").disabled(busy).on_press_tx(remove).build(k).key("github-token-remove")),
            )
        }
        None => p.child(note("No token saved. Pull requests cannot be opened.", t).key("github-token-none")),
    };

    let empty = TextEdit::new("");
    let edit = s.settings.agents.inputs.get(GITHUB_TOKEN).unwrap_or(&empty);
    let revealed = s.settings.agents.revealed.contains(GITHUB_TOKEN);
    let eye = IconButton::new(if revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if revealed { "Hide the token" } else { "Show the token" })
        .on_press(|s: &mut State| {
            let r = &mut s.settings.agents.revealed;
            if !r.remove(GITHUB_TOKEN) {
                r.insert(GITHUB_TOKEN);
            }
        })
        .build(k)
        .key("github-token-reveal");
    let field = TextInput::new(edit)
        .label("GitHub token")
        .placeholder("github_pat_…")
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(revealed)
        .trailing(eye)
        .disabled(busy)
        .on_edit(|s: &mut State| input(s, GITHUB_TOKEN))
        .on_submit(|s: &mut State, _: &mut Tx| save(s, GITHUB_TOKEN))
        .build(k)
        .key("github-token-input");
    let ready = !busy && !edit.text.trim().is_empty();
    let submit = |s: &mut State, _: &mut Tx| save(s, GITHUB_TOKEN);
    p = p.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(col().grow(1.0).shrink().child(field))
            .child(key(if saved.is_some() { "Replace token" } else { "Save token" }, metal::KEY, t, ready.then_some(submit)).key("github-token-save")),
    );
    if let Some(n) = stage_notes(s, t, k) {
        p = p.child(line(t)).child(n);
    }
    p
}

fn confirm_remove(id: String) -> Confirm {
    Confirm {
        title: "Remove the GitHub token?".into(),
        description: "Pull requests can no longer be opened or updated until a new one is saved. Stages set to create a pull request will say so when they run.".into(),
        label: "Remove token",
        danger: true,
        action: Pending::RemoveSecret(id),
    }
}

fn stage_notes(s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    let g = &s.settings.github;
    let Load::Ready(n) = &g.notes else { return None };
    let name = "Include Bento's stage write-ups in pull requests";
    let include = n.include_stage_notes_in_pr;
    let mut text = col()
        .grow(1.0)
        .shrink()
        .gap(3.0)
        .child(label(name, 13.0, 500.0, t.text))
        .child(note("Stage write-ups are committed under docs/bento/ but kept out of pull requests unless this is on.", t));
    if !n.can_manage {
        text = text.child(note("Only an owner or admin can change this.", t));
    }
    Some(
        row()
            .key("github-stage-notes")
            .w_full()
            .gap(16.0)
            .items_start()
            .child(text)
            .child(
                Switch::new(include)
                    .label(name)
                    .hide_label()
                    .disabled(g.notes_busy || !n.can_manage)
                    .on_toggle(move |s: &mut State| set_notes(s, !include))
                    .build(k)
                    .key("github-stage-notes-switch"),
            ),
    )
}

/// Hidden while loading and on a server older than the template, like the switch.
fn template(s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    let g = &s.settings.github;
    let Load::Ready(n) = &g.notes else { return None };
    let saved = n.pull_request_template.as_deref()?;
    let busy = g.template_busy;
    let manage = n.can_manage;
    let is_default = n.default_pull_request_template.as_deref().is_some_and(|d| d.trim() == saved.trim());
    let changed = template_dirty(g);
    let reset = (manage && !is_default && !changed).then(|| {
        icons::button(&icons::RETRY, "Use Bento's template")
            .disabled(busy)
            .on_press(|s: &mut State| save_template(s, true))
            .build(k)
            .key("github-template-reset")
    });
    let title = title_row("Pull request description", reset, t);
    let field = TextArea::new(&g.template)
        .label("Template")
        .width(None)
        .auto_grow(7, 18)
        .spellcheck(false)
        .disabled(busy || !manage)
        .on_edit(|s: &mut State| &mut page(s).template)
        .build(k)
        .key("github-template-input");
    let mut p = panel("github-template", t)
        .child(title)
        .child(note("Agents fill in this template when they describe the pull requests Bento opens. Markdown.", t))
        .child(field);
    if !manage {
        return Some(p.child(note("Only an owner or admin can change this.", t)));
    }
    let go = |s: &mut State, _: &mut Tx| save_template(s, false);
    let ready = !busy && changed && !g.template.text.trim().is_empty();
    let mut actions = row().w_full().gap(8.0).center_y().child(spacer());
    if changed {
        actions = actions.child(Button::new("Discard").variant(ButtonVariant::Ghost).disabled(busy).on_press(discard_template).build(k).key("github-template-discard"));
    }
    p = p.child(actions.child(key("Save template", metal::KEY, t, ready.then_some(go)).key("github-template-save")));
    Some(p)
}

fn identity(s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    let g = &s.settings.github;
    let mut p = panel("github-identity", t).child(title_row("Commit identity", None, t));
    let i = match &g.identity {
        Load::Ready(i) if i.mode == "local" => i,
        Load::Loading => return Some(p.child(state_line("Loading the commit identity.", t))),
        _ => return None,
    };
    let busy = g.identity_busy;
    // Only worth saying while the fields are blank: otherwise they already show it.
    let current = (stored(i) == ("", "")).then(|| match &i.git_identity {
        Some(a) => format!("Commits are attributed to {} <{}>.", a.name, a.email),
        None => "Commits are attributed to Bento Agent <no-reply@usebento.ai>.".into(),
    });
    let go = |s: &mut State, _: &mut Tx| save_identity(s);
    let name = TextInput::new(&g.name)
        .label("Name")
        .placeholder("Ada Lovelace")
        .width(None)
        .disabled(busy)
        .on_edit(|s: &mut State| &mut page(s).name)
        .on_submit(go)
        .build(k)
        .key("github-identity-name");
    let email = TextInput::new(&g.email)
        .label("Email")
        .placeholder("ada@example.com")
        .width(None)
        .spellcheck(false)
        .disabled(busy)
        .on_edit(|s: &mut State| &mut page(s).email)
        .on_submit(go)
        .build(k)
        .key("github-identity-email");
    let changed = dirty(g);
    let mut actions = row().w_full().gap(8.0).center_y().child(spacer());
    if changed {
        actions = actions.child(Button::new("Discard").variant(ButtonVariant::Ghost).disabled(busy).on_press(discard_identity).build(k).key("github-identity-discard"));
    }
    actions = actions.child(key("Save identity", metal::KEY, t, (!busy && changed).then_some(go)).key("github-identity-save"));
    p = p.child(note("Leave both blank to use this machine's git config.", t));
    if let Some(current) = current {
        p = p.child(label(current, 12.5, 450.0, t.dim).wrap().selectable(true).key("github-identity-current"));
    }
    p = p.child(Field::new().label("Name").control(name).build(k)).child(Field::new().label("Email").control(email).build(k)).child(actions);
    Some(p)
}

pub const SCENES: &[Scene] = &[
    ("settings/github", fixtures::empty),
    ("settings/github-saved", fixtures::saved),
    ("settings/github-typed", fixtures::typed),
    ("settings/github-loading", fixtures::loading),
    ("settings/github-failed", fixtures::failed),
    ("settings/github-edited", fixtures::edited),
    ("settings/github-remove", fixtures::remove),
    ("settings/github-attributed", fixtures::attributed),
    ("settings/github-template-edited", fixtures::template_edited),
    ("settings/github-template-custom", fixtures::template_custom),
];
