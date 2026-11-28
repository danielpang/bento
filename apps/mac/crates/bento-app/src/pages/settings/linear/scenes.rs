//! Fixture scenes for the Linear section. Nothing here reaches a server; keys are fake.

use rune::TextEdit;
use serde_json::json;

use super::super::fixtures::base;
use super::super::{Load, Section};
use crate::pages::Scene;
use crate::state::State;

macro_rules! from {
    ($v:expr) => {
        serde_json::from_value($v).expect("fixture shape")
    };
}

pub const SCENES: &[Scene] = &[
    ("settings/linear", disconnected),
    ("settings/linear-loading", loading),
    ("settings/linear-failed", failed),
    ("settings/linear-typed", typed),
    ("settings/linear-connected", connected),
    ("settings/linear-unanswered", unanswered),
    ("settings/linear-map-team", map_team),
    ("settings/linear-issues", issues),
    ("settings/linear-no-issues", no_issues),
    ("settings/linear-disconnect", disconnect),
];

fn disconnected(s: &mut State) {
    base(s, Section::Linear);
    s.settings.linear.status = Load::Ready(from!(json!({"connected": false, "hint": null, "webhook": false, "defaultProjectId": null, "canManage": true, "mappings": []})));
}

fn loading(s: &mut State) {
    base(s, Section::Linear);
}

fn failed(s: &mut State) {
    base(s, Section::Linear);
    s.settings.linear.status = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
}

fn typed(s: &mut State) {
    disconnected(s);
    s.settings.linear.key = TextEdit::new("lin_api_test000");
}

/// Connected without a webhook, as a local server always is.
fn connected(s: &mut State) {
    base(s, Section::Linear);
    let p = &mut s.settings.linear;
    p.status = Load::Ready(from!(json!({"connected": true, "hint": "••••••••t000", "webhook": false, "defaultProjectId": "site", "canManage": true, "mappings": [
        {"id": "m1", "linearTeamId": "t1", "linearTeamKey": "ENG", "linearTeamName": "Engineering", "projectId": "bento"},
    ]})));
    p.teams = from!(json!([
        {"id": "t1", "key": "ENG", "name": "Engineering"},
        {"id": "t2", "key": "DES", "name": "Design"},
    ]));
}

/// Linear did not answer for the teams, so there is nothing to map or browse.
fn unanswered(s: &mut State) {
    connected(s);
    let p = &mut s.settings.linear;
    p.teams.clear();
    if let Load::Ready(st) = &mut p.status {
        st.mappings.clear();
        st.default_project_id = None;
    }
}

fn map_team(s: &mut State) {
    connected(s);
    s.settings.open_select = Some("linear-map-team");
}

fn issues(s: &mut State) {
    connected(s);
    let i = &mut s.settings.linear.import;
    i.team = Some("t1".into());
    i.project = Some("bento".into());
    i.issues = from!(json!([
        {"id": "i1", "identifier": "ENG-412", "title": "Retry the checkout when the remote is busy", "stateName": "Backlog", "imported": false},
        {"id": "i2", "identifier": "ENG-409", "title": "Show the run's provider to beta testers", "stateName": "Todo", "imported": true},
        {"id": "i3", "identifier": "ENG-401", "title": "Page the conversation route", "stateName": "Backlog", "imported": false},
    ]));
    i.selected.insert("i1".into());
    i.selected.insert("i3".into());
    i.cursor = Some("c1".into());
}

fn no_issues(s: &mut State) {
    connected(s);
    s.settings.linear.import.team = Some("t2".into());
}

fn disconnect(s: &mut State) {
    connected(s);
    s.settings.linear.disconnecting = true;
}
