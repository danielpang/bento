//! One project's Linear settings, both directions: the Linear project its cards come from and
//! whether they start the pipeline, and where a card made here files its issue. The connection
//! and teams are loaded when the project opens, with a failed load kept distinct from "not
//! connected", because a failed fetch shown as disconnected invites reconnecting a workspace that
//! is already there.

mod scenes;
mod view;

use std::collections::HashMap;

use bento_client::{LinearProjectOption, LinearStatus, LinearTeam, Project, ProjectLinearPatch};

use super::super::Load;
use crate::data;
use crate::state::State;

pub use scenes::SCENES;
pub use view::view;

#[derive(Default)]
pub struct Page {
    pub status: Load<LinearStatus>,
    /// The workspace's teams. The console lists none when Linear does not answer.
    pub teams: Vec<LinearTeam>,
    /// Each team's Linear projects by team id, empty while they load or when Linear did not answer.
    pub options: HashMap<String, Vec<LinearProjectOption>>,
}

pub enum Msg {
    Loaded { status: Result<LinearStatus, String>, teams: Vec<LinearTeam> },
    Options { team: String, options: Vec<LinearProjectOption> },
    Saved(Result<(), String>),
}

impl From<Msg> for data::Msg {
    fn from(m: Msg) -> Self {
        super::super::Msg::ProjectLinear(m).into()
    }
}

fn page(s: &mut State) -> &mut Page {
    &mut s.settings.projects.linear
}

pub fn enter(s: &mut State) {
    *page(s) = Page::default();
    s.conn.spawn(|c| {
        let status = c.linear_status().map_err(data::err);
        let teams = if status.as_ref().is_ok_and(|st| st.connected) { c.linear_teams().unwrap_or_default() } else { Vec::new() };
        Msg::Loaded { status, teams }
    });
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Loaded { status, teams } => {
            let p = page(s);
            p.status = status.into();
            p.teams = teams;
            load_options(s);
        }
        Msg::Options { team, options } => {
            page(s).options.insert(team, options);
        }
        Msg::Saved(result) => {
            s.settings.busy = false;
            match result {
                Ok(()) => super::load(s),
                Err(e) => s.toast(e),
            }
        }
    }
}

fn open_project(s: &State) -> Option<&Project> {
    let id = s.settings.projects.open.as_ref()?;
    match &s.settings.projects.list {
        Load::Ready(list) => list.iter().find(|p| &p.id == id),
        _ => None,
    }
}

/// The Linear projects of the open project's chosen teams, each asked for once.
pub fn load_options(s: &mut State) {
    if !matches!(&s.settings.projects.linear.status, Load::Ready(st) if st.connected) {
        return;
    }
    let Some(project) = open_project(s) else { return };
    let teams: Vec<String> = [&project.linear.linear_import_team_id, &project.linear.linear_team_id]
        .into_iter()
        .flatten()
        .filter(|id| !s.settings.projects.linear.options.contains_key(*id))
        .cloned()
        .collect();
    for team in teams {
        page(s).options.insert(team.clone(), Vec::new());
        s.conn.spawn(move |c| {
            let options = c.linear_projects(&team).unwrap_or_default();
            Msg::Options { team, options }
        });
    }
}

fn save(s: &mut State, project: String, patch: ProjectLinearPatch) {
    if s.settings.busy {
        return;
    }
    s.settings.busy = true;
    if !s.conn.spawn(move |c| Msg::Saved(c.set_project_linear(&project, &patch).map_err(data::err))) {
        s.settings.busy = false;
    }
}

fn set_auto_start(s: &mut State, project: String, on: bool) {
    if s.settings.busy {
        return;
    }
    s.settings.busy = true;
    if !s.conn.spawn(move |c| Msg::Saved(c.set_auto_start_pipeline(&project, on).map_err(data::err))) {
        s.settings.busy = false;
    }
}
