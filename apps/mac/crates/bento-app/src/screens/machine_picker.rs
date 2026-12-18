//! Where new work runs: This Mac or one of the machines added in Settings.
//! Shown only once a machine has been added. A machine that cannot take the
//! work stays in the list, disabled, with the reason under its name.

use rune::{El, row};
use rune_kit::{Kit, Menu, MenuItem, Placement};

use crate::icons;
use crate::placement;
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

/// The picker for the open project, for work on harness `cli` (None for a card with no agent yet).
pub fn picker(s: &State, key: &str, cli: Option<&str>, disabled: bool, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    if !placement::active(s) {
        return None;
    }
    let project = s.project.as_deref();
    let chosen = placement::chosen(s);
    let (glyph, name) = match chosen.as_deref() {
        Some(m) => (&icons::SERVER, s.machines.name(m).to_owned()),
        None => (&icons::LAPTOP, "This Mac".to_owned()),
    };
    let refused = chosen.as_deref().and_then(|m| placement::refusal(s, m, project, cli));
    let open = s.machines.picker_open && !disabled;
    let help = match &refused {
        Some(why) => format!("Runs on {name}. {why}"),
        None => format!("Runs on {name}"),
    };
    let mut trigger = row()
        .key(format!("{key}-trigger"))
        .h(28.0)
        .px(6.0)
        .gap(6.0)
        .radius(6.0)
        .center_y()
        .child(rune::icon(glyph, 13.0).color(if refused.is_some() { t.failed } else { t.dim }))
        .child(label(name.clone(), 13.5, 500.0, if refused.is_some() { t.failed } else { t.text }).truncate().shrink().max_w(140.0))
        .child(icons::chevron(true, 9.0, t.faint))
        .role("button")
        .label(format!("Machine: {name}"))
        .help(help);
    trigger = if disabled { trigger.opacity(0.5) } else { trigger.focusable(true).touch(t).hover_fill(t.raised).on_press(|s: &mut State| s.machines.picker_open ^= true) };
    let mut menu = Menu::new(key.to_owned())
        .label("Machine")
        .trigger(trigger)
        .placement(Placement::BottomStart)
        .gutter(6.0)
        .min_width(320.0)
        .padding(5.0)
        .inner_border(1.0)
        .open(open)
        .on_close(|s: &mut State| s.machines.picker_open = false)
        .item(
            MenuItem::new("This Mac")
                .key(format!("{key}-here"))
                .icon(&icons::LAPTOP)
                .checked(chosen.is_none())
                .on_select(|s: &mut State| placement::choose(s, None)),
        );
    for m in &s.machines.list {
        let why = placement::refusal(s, &m.id, project, cli);
        let note = match (&why, project.and_then(|p| placement::counterpart(s, &m.id, p))) {
            (Some(why), _) => short(s, &m.id, &m.name, why),
            (None, Some(_)) => "Has this project".to_owned(),
            (None, None) => "Clones the project there first".to_owned(),
        };
        let id = m.id.clone();
        menu = menu.item(
            MenuItem::new(m.name.clone())
                .key(format!("{key}-{}", m.id))
                .icon(&icons::SERVER)
                .checked(chosen.as_deref() == Some(m.id.as_str()))
                .disabled(why.is_some())
                .description(note)
                .on_select(move |s: &mut State| placement::choose(s, Some(&id))),
        );
    }
    Some(menu.build(k, layer))
}

/// Under a composer: the project being put on the chosen machine, why that
/// failed, or why the chosen machine cannot take this work.
pub fn progress(s: &State, key: &str, cli: Option<&str>, t: &Tokens, k: &Kit) -> Option<El> {
    let line = row().key(key.to_owned()).w_full().gap(8.0).center_y();
    let failed = |words: String| line.clone().child(rune::icon(&icons::SERVER, 13.0).color(t.failed)).child(label(words, 12.5, 450.0, t.failed).wrap().selectable(true).grow(1.0).shrink());
    let Some((machine, p)) = placement::provision_shown(s) else {
        let chosen = placement::chosen(s)?;
        return placement::refusal(s, &chosen, s.project.as_deref(), cli).map(failed);
    };
    let words = placement::step_words(&p.step, &machine);
    if matches!(p.step, placement::Step::Failed(_)) {
        return Some(failed(words));
    }
    Some(line.child(rune_kit::Spinner::new().size(12.0).color(t.dim).build(k).key(format!("{key}-spinner"))).child(label(words, 12.5, 450.0, t.dim).truncate().grow(1.0).shrink()))
}

/// A refusal short enough for a menu row; the trigger's tooltip has the whole sentence.
fn short(s: &State, id: &str, name: &str, why: &str) -> String {
    if *s.machines.status_of(id) != crate::machines::Status::Connected {
        return "Unreachable".into();
    }
    let first = why.split_once(". ").map_or(why, |(a, _)| a).trim_end_matches('.');
    first.replace(&format!(" on {name}"), "")
}
