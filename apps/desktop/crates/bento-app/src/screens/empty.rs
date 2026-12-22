//! No projects yet: make one.

use rune::{Align, El, Tx, col};

use crate::metal;
use crate::screens::parts::key;
use crate::state::State;
use crate::theme::{Tokens, label};

pub fn no_projects(s: &State, t: &Tokens) -> El {
    let press: Option<fn(&mut State, &mut Tx)> = if s.creating_project { None } else { Some(|s, _| crate::screens::new_project::open(s)) };
    col()
        .key("empty")
        .w_full()
        .h_full()
        .center()
        .gap(12.0)
        .child(label("Start a project", 18.0, 600.0, t.text))
        .child(
            label("Start from a git repository on this machine, or from an empty one.", 13.0, 400.0, t.dim)
                .wrap()
                .align(Align::Center)
                .max_w(380.0),
        )
        .child(key("New project", metal::KEY, t, press).key("new-project"))
}
