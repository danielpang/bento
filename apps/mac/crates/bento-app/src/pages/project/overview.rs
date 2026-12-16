//! Every project, as the Project page opens from the sidebar: what each one
//! is for and what its chats and threads are doing, a click from its chat.

use bento_client::ProjectSummary;
use rune::{El, ScrollSpec, Tx, col, row, spacer};
use rune_kit::Kit;

use crate::data::{self, err};
use crate::icons;
use crate::metal::{self, orb};
use crate::pages::sessions::{ago, now_unix};
use crate::state::{Screen, State};
use crate::theme::{Tokens, Touch, label};

#[derive(Default)]
pub struct Overview {
    /// The list shows in place of a project's chat.
    pub shown: bool,
    pub list: Option<Vec<ProjectSummary>>,
    pub error: Option<String>,
    loading: bool,
}

/// The sidebar's Project: the list first, from any page, and from a chat too.
pub fn open(s: &mut State) {
    s.chat.overview.shown = true;
    if s.screen == Screen::Project {
        super::leave(s);
        load(s);
    } else {
        crate::pages::show(s, Screen::Project);
    }
}

pub fn load(s: &mut State) {
    if s.chat.overview.loading {
        return;
    }
    s.chat.overview.loading = s.conn.spawn(|c| super::Msg::Overview { result: c.project_overview() });
}

pub fn loaded(s: &mut State, result: Result<Vec<ProjectSummary>, bento_client::Error>) {
    let o = &mut s.chat.overview;
    o.loading = false;
    match result {
        Ok(list) => {
            o.list = Some(list);
            o.error = None;
        }
        Err(e) if e.is_not_found() => s.chat.hidden = true,
        Err(e) if o.list.is_some() => s.toast(err(e)),
        Err(e) => o.error = Some(err(e)),
    }
}

/// Into a project's chat.
pub fn pick(s: &mut State, id: &str) {
    s.chat.overview.shown = false;
    if s.project.as_deref() == Some(id) {
        super::enter(s);
    } else {
        data::select_project(s, id);
    }
}

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let o = &s.chat.overview;
    let new = icons::button(&icons::PLUS, "New project")
        .disabled(s.creating_project)
        .on_press_tx(|s: &mut State, tx: &mut Tx| {
            s.picking_project = false;
            data::choose_folder(tx);
        })
        .build(k)
        .key("projects-new");
    let count = o.list.as_ref().map(|l| match l.len() {
        1 => "1 project".to_owned(),
        n => format!("{n} projects"),
    });
    let mut head = row()
        .key("projects-head")
        .w_full()
        .center_y()
        .gap(10.0)
        .child(label("Projects", 20.0, 650.0, t.text));
    if let Some(c) = count {
        head = head.child(label(c, 12.5, 450.0, t.faint).mt(4.0));
    }
    head = head.child(spacer()).child(new);
    let body = match (&o.list, &o.error) {
        (Some(list), _) if list.is_empty() => empty(t),
        (Some(list), _) => {
            let now = now_unix();
            list.iter().fold(col().key("projects-list").w_full().gap(10.0), |c, p| c.child(card(s, p, now, t)))
        }
        (None, Some(e)) => col()
            .key("projects-error")
            .w_full()
            .gap(6.0)
            .py(40.0)
            .items_center()
            .child(label("Could not load your projects.", 14.0, 600.0, t.text))
            .child(label(e.clone(), 12.5, 400.0, t.dim).wrap().selectable(true).max_w(480.0))
            .child(icons::button(&icons::RETRY, "Try again").on_press(load).build(k).key("projects-retry")),
        (None, None) => col().key("projects-loading").w_full().py(40.0).items_center().child(label("Loading your projects.", 13.0, 400.0, t.faint)),
    };
    let page = col().key("projects-page").w_full().max_w(860.0).gap(20.0).px(32.0).pt(28.0).pb(32.0).child(head).child(body);
    col().key("projects").w_full().h_full().items_center().scroll(ScrollSpec { stick_bottom: false }).child(page)
}

fn empty(t: &Tokens) -> El {
    col()
        .key("projects-empty")
        .w_full()
        .gap(6.0)
        .py(56.0)
        .items_center()
        .child(rune::icon(&icons::PROJECT, 28.0).color(t.faint).mb(6.0))
        .child(label("No projects yet", 14.0, 600.0, t.text))
        .child(label("Add a folder with a git repository to start one.", 12.5, 400.0, t.faint))
}

/// How busy a project is, as the orb and the line under its goal say it.
fn activity(p: &ProjectSummary) -> (u32, f32) {
    if p.threads.needs_you > 0 {
        (metal::GOLD, 0.0)
    } else if p.threads.working > 0 {
        (metal::CHROME, 1.0)
    } else {
        (metal::GUNMETAL, 0.0)
    }
}

fn chip(text: String, color: rune::color::Color, t: &Tokens) -> El {
    row().px(7.0).py(2.0).radius(5.0).fill(t.raised).child(label(text, 11.5, 500.0, color))
}

fn plural(n: u32, one: &str, many: &str) -> String {
    if n == 1 { format!("1 {one}") } else { format!("{n} {many}") }
}

fn card(s: &State, p: &ProjectSummary, now: i64, t: &Tokens) -> El {
    let id = p.id.clone();
    let current = s.project.as_deref() == Some(p.id.as_str());
    let (material, flow) = activity(p);
    let mut name = row().w_full().gap(8.0).center_y().child(label(p.name.clone(), 14.5, 600.0, t.text).truncate().shrink().min_w(40.0));
    if current {
        name = name.child(label("Open", 11.0, 500.0, t.faint));
    }
    name = name.child(spacer());
    if let Some(at) = p.last_activity_at.as_deref() {
        name = name.child(label(ago(at, now), 11.5, 400.0, t.faint));
    }
    let mut text = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(name);
    if let Some(loc) = p.location.as_deref() {
        text = text.child(label(short_path(loc), 11.5, 400.0, t.faint).truncate());
    }
    let goal = p.goal.as_deref().map(str::trim).filter(|g| !g.is_empty());
    text = text.child(match goal {
        Some(g) => label(g.to_owned(), 12.5, 400.0, t.dim).wrap().max_lines(2).mt(2.0),
        None => label("No goal yet. Set one in the project's settings.", 12.5, 400.0, t.faint).mt(2.0),
    });
    let mut chips = row().gap(6.0).center_y().flex_wrap().mt(6.0);
    chips = chips.child(chip(
        match p.chats {
            0 => "No chats yet".to_owned(),
            n => plural(n, "chat", "chats"),
        },
        t.dim,
        t,
    ));
    if p.threads.needs_you > 0 {
        chips = chips.child(chip(format!("{} needs you", p.threads.needs_you), t.gated, t));
    }
    if p.threads.working > 0 {
        chips = chips.child(chip(format!("{} working", p.threads.working), t.running, t));
    }
    if p.threads.review_ready > 0 {
        chips = chips.child(chip(format!("{} to review", p.threads.review_ready), t.succeeded, t));
    }
    let idle = p.threads.open.saturating_sub(p.threads.needs_you + p.threads.working + p.threads.review_ready);
    if idle > 0 {
        chips = chips.child(chip(plural(idle, "open thread", "open threads"), t.dim, t));
    }
    if let Some(latest) = p.latest_chat.as_deref() {
        chips = chips.child(label(format!("Latest: {latest}"), 11.5, 400.0, t.faint).truncate().shrink().min_w(0.0).ml(2.0));
    }
    text = text.child(chips);
    row()
        .key(format!("projects-{}", p.id))
        .w_full()
        .gap(14.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .fill(t.panel)
        .border(1.0, if current { t.idle } else { t.line })
        .role("button")
        .label(format!("Open {}", p.name))
        .focusable(true)
        .touch(t)
        .hover_fill(t.raised)
        .on_press(move |s: &mut State| pick(s, &id))
        .child(col().pt(2.0).child(orb(material, flow, 20.0)))
        .child(text)
        .child(col().h_full().center().child(icons::chevron(false, 11.0, t.faint)))
}

/// A home folder reads as `~`.
fn short_path(path: &str) -> String {
    match std::env::var("HOME") {
        Ok(home) if !home.is_empty() && path.starts_with(&home) => format!("~{}", &path[home.len()..]),
        _ => path.to_owned(),
    }
}
