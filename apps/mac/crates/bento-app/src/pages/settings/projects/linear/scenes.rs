//! Fixture scenes for a project's Linear settings. Nothing here reaches a server.

use serde_json::{Value, json};

use super::super::super::fixtures::base;
use super::super::super::{Load, Section};
use crate::pages::Scene;
use crate::state::State;

macro_rules! from {
    ($v:expr) => {
        serde_json::from_value($v).expect("fixture shape")
    };
}

pub const SCENES: &[Scene] = &[
    ("settings/project-linear", disconnected),
    ("settings/project-linear-loading", loading),
    ("settings/project-linear-failed", failed),
    ("settings/project-linear-connected", connected),
    ("settings/project-linear-no-team", no_team),
    ("settings/project-linear-mapped", mapped),
    ("settings/project-linear-set", set),
    ("settings/project-linear-unanswered", unanswered),
    ("settings/project-linear-team-open", team_open),
];

/// The project open with an empty pipeline, so both Linear panels fit the window.
fn open(s: &mut State, project: Value) {
    base(s, Section::Projects);
    let p = &mut s.settings.projects;
    p.list = Load::Ready(from!(json!([project, {"id": "site", "name": "usebento.ai", "localPath": "/Users/me/projects/site"}])));
    p.open = Some("bento".into());
    p.pipeline = Load::Ready((from!(json!({"id": "pl", "name": "Default", "stages": []})), Vec::new()));
}

fn bento(fields: Value) -> Value {
    let mut p = json!({"id": "bento", "name": "bento", "localPath": "/Users/me/projects/bento", "autoStartPipeline": false, "linearCreateIssues": true});
    p.as_object_mut().expect("object").extend(fields.as_object().expect("object").clone());
    p
}

fn status(s: &mut State, connected: bool, mappings: Value) {
    let l = &mut s.settings.projects.linear;
    l.status = Load::Ready(from!(json!({"connected": connected, "hint": connected.then_some("••••••••t000"), "webhook": false, "defaultProjectId": null, "canManage": true, "mappings": mappings})));
    if connected {
        l.teams = from!(json!([
            {"id": "t1", "key": "ENG", "name": "Engineering"},
            {"id": "t2", "key": "DES", "name": "Design"},
        ]));
        l.options.insert("t1".into(), from!(json!([{"id": "lp1", "name": "Native app"}, {"id": "lp2", "name": "Billing"}])));
    }
}

fn disconnected(s: &mut State) {
    open(s, bento(json!({})));
    status(s, false, json!([]));
}

fn loading(s: &mut State) {
    open(s, bento(json!({})));
}

fn failed(s: &mut State) {
    open(s, bento(json!({})));
    s.settings.projects.linear.status = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
}

fn connected(s: &mut State) {
    open(s, bento(json!({"linearCreateIssues": false})));
    status(s, true, json!([]));
}

/// Filing is on with no team and no mapping, so it says nothing is filed yet.
fn no_team(s: &mut State) {
    open(s, bento(json!({})));
    status(s, true, json!([]));
}

/// A team is mapped to the project, which wins, so there is no warning without a team.
fn mapped(s: &mut State) {
    open(s, bento(json!({})));
    status(s, true, json!([{"id": "m1", "linearTeamId": "t2", "linearTeamKey": "DES", "linearTeamName": "Design", "projectId": "bento"}]));
}

fn set(s: &mut State) {
    open(
        s,
        bento(json!({
            "autoStartPipeline": true,
            "linearTeamId": "t1", "linearTeamKey": "ENG", "linearTeamName": "Engineering",
            "linearProjectId": "lp2", "linearProjectName": "Billing",
            "linearImportTeamId": "t1", "linearImportTeamKey": "ENG", "linearImportTeamName": "Engineering",
            "linearImportProjectId": "lp1", "linearImportProjectName": "Native app",
        })),
    );
    status(s, true, json!([]));
}

/// Linear did not answer, so the stored names stand in for the saved choices.
fn unanswered(s: &mut State) {
    set(s);
    let l = &mut s.settings.projects.linear;
    l.teams.clear();
    l.options.clear();
}

fn team_open(s: &mut State) {
    no_team(s);
    s.settings.open_select = Some("project-linear-import-team");
}
