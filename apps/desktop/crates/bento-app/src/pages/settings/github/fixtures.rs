//! Fixture state for the GitHub scenes. Token hints are the server's mask of a fake value.

use rune::TextEdit;
use serde_json::json;

use super::super::{Load, Section};
use crate::state::State;

macro_rules! from {
    ($v:expr) => {
        serde_json::from_value($v).expect("fixture shape")
    };
}

const DEFAULT_TEMPLATE: &str =
    "## What changes does this PR add?\n\n## How did we implement the changes?\n\n## How can we test the changes?\n";

fn notes(include: bool, template: &str) -> serde_json::Value {
    json!({"includeStageNotesInPr": include, "canManage": true, "pullRequestTemplate": template, "defaultPullRequestTemplate": DEFAULT_TEMPLATE})
}

pub fn empty(s: &mut State) {
    super::super::fixtures::base(s, Section::Github);
    let g = &mut s.settings.github;
    g.notes = Load::Ready(from!(notes(false, DEFAULT_TEMPLATE)));
    g.template = TextEdit::new(DEFAULT_TEMPLATE);
    g.identity = Load::Ready(from!(json!({"mode": "local", "gitAuthorName": "", "gitAuthorEmail": "", "gitIdentity": null})));
}

fn with_token(s: &mut State) {
    if let Load::Ready(list) = &mut s.settings.agents.secrets {
        list.push(from!(json!({"id": "gh", "name": "GITHUB_TOKEN", "hint": "••••••••t000", "scope": "org"})));
    }
}

pub fn saved(s: &mut State) {
    empty(s);
    with_token(s);
    let g = &mut s.settings.github;
    g.notes = Load::Ready(from!(notes(true, DEFAULT_TEMPLATE)));
    g.identity = Load::Ready(from!(json!({"mode": "local", "gitAuthorName": "Ada Lovelace", "gitAuthorEmail": "ada@example.com",
        "gitIdentity": {"name": "Ada Lovelace", "email": "ada@example.com"}})));
    g.name = TextEdit::new("Ada Lovelace");
    g.email = TextEdit::new("ada@example.com");
}

pub fn typed(s: &mut State) {
    empty(s);
    s.settings.agents.inputs.insert("GITHUB_TOKEN", TextEdit::new("ghp_test000"));
}

pub fn loading(s: &mut State) {
    empty(s);
    s.settings.agents.secrets = Load::Loading;
    s.settings.github.notes = Load::Loading;
    s.settings.github.identity = Load::Loading;
}

/// The switch and the identity card say nothing when their routes fail, as in the console.
pub fn failed(s: &mut State) {
    empty(s);
    s.settings.agents.secrets = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
    s.settings.github.notes = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
    s.settings.github.identity = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
}

pub fn edited(s: &mut State) {
    saved(s);
    s.settings.github.name = TextEdit::new("Ada King");
}

pub fn remove(s: &mut State) {
    saved(s);
    s.settings.confirm = Some(super::confirm_remove("gh".into()));
}

/// Blank fields, so the machine's own git config decides.
pub fn attributed(s: &mut State) {
    empty(s);
    with_token(s);
    s.settings.github.identity =
        Load::Ready(from!(json!({"mode": "local", "gitAuthorName": "", "gitAuthorEmail": "", "gitIdentity": {"name": "Ada Lovelace", "email": "ada@example.com"}})));
}

/// Typed into, not saved yet: Discard and Save show.
pub fn template_edited(s: &mut State) {
    saved(s);
    s.settings.github.template = TextEdit::new(format!("{DEFAULT_TEMPLATE}\n## Screenshots\n"));
}

/// A team's own template: the reset button shows.
pub fn template_custom(s: &mut State) {
    saved(s);
    let custom = "## Summary\n\n## Risk\n\n## Rollout\n";
    s.settings.github.notes = Load::Ready(from!(notes(true, custom)));
    s.settings.github.template = TextEdit::new(custom);
}
