//! Fixture state for the Config scenes.

use super::super::Section;
use super::super::fixtures::base;
use crate::state::State;

pub fn filled(s: &mut State) {
    base(s, Section::Config);
}

pub fn imported(s: &mut State) {
    filled(s);
    s.settings.config.agents_imported = "Imported 3 agents.".into();
}

pub fn busy(s: &mut State) {
    filled(s);
    s.settings.config.busy = true;
}
