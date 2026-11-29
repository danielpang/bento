//! The Linear section of Settings: connect a workspace with an API key, decide which teams
//! feed which projects, and pull issues in by hand. A failed status load stays distinct from
//! "not connected", because a failed fetch shown as disconnected invites pasting a key that is
//! already saved. Which projects sync, and in which direction, is set per project.

mod scenes;
mod view;

use std::collections::HashSet;

use bento_client::{LinearIssue, LinearIssuePage, LinearStatus, LinearTeam};
use rune::TextEdit;

use super::{Load, projects};
use crate::data;
use crate::state::State;

pub use scenes::SCENES;
pub use view::view;
pub(super) use view::{Pick, select};

#[derive(Default)]
pub struct Page {
    pub status: Load<LinearStatus>,
    /// The connected workspace's teams. The console lists none when Linear does not answer.
    pub teams: Vec<LinearTeam>,
    pub key: TextEdit,
    pub revealed: bool,
    pub busy: bool,
    pub map_team: Option<String>,
    pub map_project: Option<String>,
    pub import: Import,
    pub disconnecting: bool,
}

#[derive(Default)]
pub struct Import {
    pub team: Option<String>,
    pub project: Option<String>,
    pub issues: Vec<LinearIssue>,
    pub cursor: Option<String>,
    pub selected: HashSet<String>,
    pub busy: bool,
}

pub enum Msg {
    Status(Result<LinearStatus, String>),
    Teams(Vec<LinearTeam>),
    Connected(Result<bool, String>),
    /// A change that reloads the status after; `Ok` carries a note to show.
    Acted(Result<Option<&'static str>, String>),
    Issues { team: String, more: bool, result: Result<LinearIssuePage, String> },
    Imported(Result<u64, String>),
}

impl From<Msg> for data::Msg {
    fn from(m: Msg) -> Self {
        super::Msg::Linear(m).into()
    }
}

fn page(s: &mut State) -> &mut Page {
    &mut s.settings.linear
}

pub fn enter(s: &mut State) {
    *page(s) = Page::default();
    load(s);
}

fn load(s: &mut State) {
    s.conn.spawn(|c| Msg::Status(c.linear_status().map_err(data::err)));
}

/// What the console's `reload` does after every action: the status, then the projects.
fn reload(s: &mut State) {
    load(s);
    projects::load(s);
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Status(r) => {
            let connected = r.as_ref().is_ok_and(|st| st.connected);
            let was = matches!(&page(s).status, Load::Ready(st) if st.connected);
            page(s).status = r.into();
            if connected && !was {
                s.conn.spawn(|c| Msg::Teams(c.linear_teams().unwrap_or_default()));
            }
            if !connected {
                let p = page(s);
                p.teams.clear();
                p.import = Import::default();
                p.map_team = None;
                p.map_project = None;
            }
        }
        Msg::Teams(teams) => page(s).teams = teams,
        Msg::Connected(result) => {
            page(s).busy = false;
            match result {
                Ok(webhook) => {
                    let p = page(s);
                    p.key.clear();
                    p.revealed = false;
                    s.toast(if webhook { "Connected. Linear will notify this server as issues change." } else { "Connected. Changes sync on a schedule, or with Sync now." });
                }
                Err(e) => s.toast(e),
            }
            reload(s);
        }
        Msg::Acted(result) => {
            page(s).busy = false;
            match result {
                Ok(Some(note)) => s.toast(note),
                Ok(None) => {}
                Err(e) => s.toast(e),
            }
            reload(s);
        }
        Msg::Issues { team, more, result } => {
            let i = &mut page(s).import;
            if i.team.as_deref() != Some(team.as_str()) {
                return;
            }
            i.busy = false;
            match result {
                Ok(p) => {
                    if more {
                        i.issues.extend(p.issues);
                    } else {
                        i.issues = p.issues;
                    }
                    i.cursor = p.end_cursor.filter(|_| p.has_next_page);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Imported(result) => {
            page(s).import.busy = false;
            match result {
                Ok(n) => {
                    s.toast(if n == 1 { "Imported 1 issue to the backlog.".to_owned() } else { format!("Imported {n} issues to the backlog.") });
                    page(s).import.selected.clear();
                    data::refetch_board(s);
                    if let Some(team) = page(s).import.team.clone() {
                        load_issues(s, team, None);
                    }
                }
                Err(e) => s.toast(e),
            }
        }
    }
}

fn act(s: &mut State, work: impl FnOnce(&bento_client::Client) -> Result<Option<&'static str>, String> + Send + 'static) {
    if page(s).busy {
        return;
    }
    page(s).busy = true;
    if !s.conn.spawn(move |c| Msg::Acted(work(&c))) {
        page(s).busy = false;
    }
}

fn connect(s: &mut State) {
    let key = page(s).key.text.trim().to_owned();
    if key.is_empty() || page(s).busy {
        return;
    }
    page(s).busy = true;
    if !s.conn.spawn(move |c| Msg::Connected(c.connect_linear(&key).map(|r| r.webhook).map_err(data::err))) {
        page(s).busy = false;
    }
}

fn retry(s: &mut State) {
    act(s, |_| Ok(None));
}

fn sync(s: &mut State) {
    act(s, |c| c.sync_linear().map(|()| Some("Sync queued. New cards land on the board shortly.")).map_err(data::err));
}

fn disconnect(s: &mut State) {
    page(s).disconnecting = false;
    act(s, |c| c.disconnect_linear().map(|()| None).map_err(data::err));
}

fn map_team(s: &mut State) {
    let p = page(s);
    let (Some(team), Some(project)) = (p.map_team.clone(), p.map_project.clone()) else { return };
    if p.busy {
        return;
    }
    p.map_team = None;
    p.map_project = None;
    act(s, move |c| c.create_linear_mapping(&team, &project).map(|_| None).map_err(data::err));
}

fn remove_mapping(s: &mut State, id: String) {
    act(s, move |c| c.delete_linear_mapping(&id).map(|()| None).map_err(data::err));
}

fn set_default(s: &mut State, project: Option<String>) {
    act(s, move |c| c.set_linear_default_project(project.as_deref()).map(|()| None).map_err(data::err));
}

fn browse(s: &mut State, team: String) {
    let i = &mut page(s).import;
    if i.team.as_deref() == Some(team.as_str()) {
        return;
    }
    i.team = Some(team.clone());
    i.issues.clear();
    i.selected.clear();
    i.cursor = None;
    load_issues(s, team, None);
}

fn load_issues(s: &mut State, team: String, after: Option<String>) {
    page(s).import.busy = true;
    let more = after.is_some();
    if !s.conn.spawn(move |c| {
        let result = c.linear_issues(&team, after.as_deref()).map_err(data::err);
        Msg::Issues { team, more, result }
    }) {
        page(s).import.busy = false;
    }
}

fn load_more(s: &mut State) {
    let i = &page(s).import;
    let (Some(team), Some(cursor)) = (i.team.clone(), i.cursor.clone()) else { return };
    if i.busy {
        return;
    }
    load_issues(s, team, Some(cursor));
}

fn toggle(s: &mut State, id: &str) {
    let selected = &mut page(s).import.selected;
    if !selected.remove(id) {
        selected.insert(id.to_owned());
    }
}

fn import(s: &mut State) {
    let i = &page(s).import;
    let Some(project) = i.project.clone() else { return };
    if i.busy || i.selected.is_empty() {
        return;
    }
    let ids: Vec<String> = i.issues.iter().filter(|x| i.selected.contains(&x.id)).map(|x| x.id.clone()).collect();
    page(s).import.busy = true;
    if !s.conn.spawn(move |c| Msg::Imported(c.import_linear_issues(&ids, &project).map_err(data::err))) {
        page(s).import.busy = false;
    }
}
