//! Fixture state for the Browser scenes.

use serde_json::json;

use super::super::{Load, Section};
use super::Watch;
use crate::state::State;

fn with(s: &mut State, setup: serde_json::Value) {
    super::super::fixtures::base(s, Section::Browser);
    s.browsing.supported = true;
    s.settings.browser.sources = crate::browser::import::pretend(&["Chrome", "Firefox"]);
    s.settings.browser.setup = Load::Ready(serde_json::from_value(setup).expect("fixture shape"));
}

pub fn fresh(s: &mut State) {
    with(s, json!({"onThisComputer": true, "claude": {"browsers": []}, "browse": {"installed": false, "browsers": [], "connected": false}}));
}

pub fn adding(s: &mut State) {
    with(s, json!({"onThisComputer": true, "claude": {"browsers": ["Chrome"]}, "browse": {"installed": true, "browsers": [], "connected": false}}));
    s.settings.browser.watch = Some(Watch { next: None, until: None });
}

pub fn connected(s: &mut State) {
    with(s, json!({"onThisComputer": true, "claude": {"browsers": ["Chrome", "Arc"]}, "browse": {"installed": true, "browsers": ["Chrome"], "connected": true}}));
}

pub fn sandbox(s: &mut State) {
    with(s, json!({"onThisComputer": false, "claude": {"browsers": ["Chrome"]}, "browse": {"installed": true, "browsers": [], "connected": false}}));
}

pub fn failed(s: &mut State) {
    super::super::fixtures::base(s, Section::Browser);
    s.settings.browser.setup = Load::Failed("Could not reach Bento.".into());
}
