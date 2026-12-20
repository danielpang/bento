//! Fixture state for the Config scenes.

use super::super::fixtures::base;
use super::super::{Load, Section};
use crate::state::State;

pub fn filled(s: &mut State) {
    base(s, Section::Config);
}

pub fn imported(s: &mut State) {
    filled(s);
    let p = &mut s.settings.config;
    p.project = Some("site".into());
    p.agents_imported = "Imported 3 agents.".into();
    p.pipeline_imported = "Imported 4 stages and 2 agents. Removed: QA. No repository here is called api, so those commands were skipped.".into();
}

pub fn busy(s: &mut State) {
    filled(s);
    s.settings.config.busy = true;
}

pub fn loading(s: &mut State) {
    filled(s);
    s.settings.projects.list = Load::Loading;
}

pub fn failed(s: &mut State) {
    filled(s);
    s.settings.projects.list = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
}

pub fn no_projects(s: &mut State) {
    filled(s);
    s.settings.projects.list = Load::Ready(Vec::new());
}
