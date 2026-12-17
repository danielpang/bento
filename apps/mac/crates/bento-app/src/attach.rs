//! Files attached to a message before it is sent.

use rune::Tx;

use crate::state::State;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Target {
    Session,
    Card,
    SwarmTask,
    Planner,
    Compose,
}

pub fn open_menu(_s: &mut State, _tx: &mut Tx, _target: Target) {}
