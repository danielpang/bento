//! The ⋯ menu a drawer keeps its secondary actions in: the kit's menu, opened from an icon
//! button and laid on the window's overlay layer. Escape, a press outside, and picking an
//! item close it; keyboard focus and VoiceOver roles are the kit's (`menu`, `menuitem`).

use std::rc::Rc;

use rune::{El, Tx};
use rune_kit::{IconButtonVariant, Kit, Menu, MenuItem, Placement};

use crate::icons;
use crate::state::State;

type Run = Rc<dyn Fn(&mut State, &mut Tx)>;
type SetOpen = Rc<dyn Fn(&mut State, bool)>;

/// One row of the menu.
pub struct Action {
    pub key: String,
    pub name: String,
    pub disabled: bool,
    /// A destructive choice: drawn last, after a divider, in the failed colour.
    pub danger: bool,
    /// A faint line under the name, such as why the choice is unavailable.
    pub note: Option<String>,
    run: Run,
}

impl Action {
    pub fn new(key: impl Into<String>, name: impl Into<String>, run: impl Fn(&mut State, &mut Tx) + 'static) -> Action {
        Action { key: key.into(), name: name.into(), disabled: false, danger: false, note: None, run: Rc::new(run) }
    }
    pub fn disabled(mut self, d: bool) -> Self {
        self.disabled = d;
        self
    }
    pub fn danger(mut self) -> Self {
        self.danger = true;
        self
    }
    pub fn note(mut self, n: Option<impl Into<String>>) -> Self {
        self.note = n.map(Into::into);
        self
    }
}

/// The order the menu draws: every ordinary action as given, then the destructive ones.
/// The divider goes between the two only when both are there.
pub fn arrange(actions: Vec<Action>) -> (Vec<Action>, Vec<Action>) {
    actions.into_iter().partition(|a| !a.danger)
}

/// The ⋯ button and, while `open`, its menu. `set_open` stores whether it is open; the menu
/// closes before any item runs.
pub fn more(key: &str, open: bool, set_open: impl Fn(&mut State, bool) + 'static, actions: Vec<Action>, k: &Kit, layer: &mut Vec<El>) -> El {
    let set_open: SetOpen = Rc::new(set_open);
    let toggle = set_open.clone();
    let close = set_open.clone();
    let trigger = icons::button(&icons::MORE, "More actions")
        .variant(IconButtonVariant::Ghost)
        .disabled(actions.is_empty())
        .on_press(move |s: &mut State| toggle(s, !open))
        .build(k)
        .key(format!("{key}-button"));
    let mut menu = Menu::new(key.to_owned())
        .label("More actions")
        .trigger(trigger)
        .placement(Placement::BottomEnd)
        .gutter(6.0)
        .min_width(220.0)
        .padding(5.0)
        .inner_border(1.0)
        .open(open && !actions.is_empty())
        .on_close(move |s: &mut State| close(s, false));
    let (plain, danger) = arrange(actions);
    let divide = !plain.is_empty() && !danger.is_empty();
    for a in plain {
        menu = menu.item(item(a, set_open.clone()));
    }
    if divide {
        menu = menu.separator_keyed(format!("{key}-divider"));
    }
    for a in danger {
        menu = menu.item(item(a, set_open.clone()));
    }
    menu.build(k, layer)
}

fn item(a: Action, set_open: SetOpen) -> MenuItem {
    let run = a.run.clone();
    let mut i = MenuItem::new(a.name).key(a.key).danger(a.danger).disabled(a.disabled).on_select_tx(move |s: &mut State, tx: &mut Tx| {
        set_open(s, false);
        run(s, tx);
    });
    if let Some(n) = a.note {
        i = i.description(n);
    }
    i
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(v: &[Action]) -> Vec<&str> {
        v.iter().map(|a| a.name.as_str()).collect()
    }

    #[test]
    fn destructive_actions_go_last_in_their_own_group() {
        let none = |_: &mut State, _: &mut Tx| {};
        let actions = vec![
            Action::new("a", "Retry", none),
            Action::new("b", "Cancel task", none).danger(),
            Action::new("c", "Mark done", none),
        ];
        let (plain, danger) = arrange(actions);
        assert_eq!(names(&plain), ["Retry", "Mark done"]);
        assert_eq!(names(&danger), ["Cancel task"]);
    }
}
