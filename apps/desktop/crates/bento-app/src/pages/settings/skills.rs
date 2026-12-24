//! Settings, Skills: the SKILL.md files in the person's home directory.

use bento_client::SkillSummary;
use rune::{El, Tx, col, row};
use rune_kit::{Button, ButtonVariant, IconButtonVariant, Kit};

use super::{Confirm, Load, Pending, heading, note, panel, state_line, title_row};
use crate::icons;
use crate::skills;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let busy = s.settings.busy;
    let new = icons::button(&icons::PLUS, "New skill").variant(IconButtonVariant::Neutral).disabled(busy).on_press(skills::open_new).build(k).key("skill-new");
    let mut p = panel("skills-list", t)
        .child(title_row("Your skills", Some(new), t))
        .child(note("Steps your agents follow when a task calls for them. Type / in a session or a workstream to use one, or to write a new one.", t))
        .child(skills::reach(s, t));
    match &s.settings.skills {
        Load::Loading => p = p.child(state_line("Loading your skills.", t)),
        Load::Failed(e) => {
            let retry = |s: &mut State| {
                s.settings.skills = Load::Loading;
                skills::load(s);
            };
            p = p.child(
                row()
                    .w_full()
                    .gap(10.0)
                    .center_y()
                    .child(col().grow(1.0).shrink().gap(2.0).child(label("Could not load your skills.", 12.5, 450.0, t.failed)).child(note(e.clone(), t).selectable(true)))
                    .child(Button::new("Try again").variant(ButtonVariant::Neutral).on_press(retry).build(k).key("skills-retry")),
            );
        }
        Load::Ready(l) if l.skills.is_empty() => p = p.child(note("No skills yet.", t)),
        Load::Ready(l) => {
            for skill in &l.skills {
                p = p.child(line(skill, busy, t, k));
            }
        }
    }
    col().w_full().gap(14.0).child(heading("Skills", "", t)).child(p)
}

fn line(skill: &SkillSummary, busy: bool, t: &Tokens, k: &Kit) -> El {
    let (edited, removed) = (skill.name.clone(), skill.name.clone());
    let remove = move |s: &mut State, _: &mut Tx| {
        s.settings.confirm = Some(Confirm {
            title: format!("Remove {removed}?"),
            description: "Your agents stop finding it, in Bento and in the terminal. Bento keeps a copy in the removed-skills folder of its data.".into(),
            label: "Remove skill",
            danger: true,
            action: Pending::RemoveSkill(removed.clone()),
        })
    };
    let mut title = row().w_full().gap(8.0).center_y().child(label(skill.name.clone(), 13.0, 500.0, t.text).truncate().shrink());
    if !skill.shared {
        title = title.child(mono("~/.claude only", 11.0, t.faint).help("Kept in ~/.claude/skills, where Codex and pi do not look"));
    }
    row()
        .key(format!("skill-{}", skill.name))
        .w_full()
        .py(4.0)
        .hover_group()
        .gap(10.0)
        .center_y()
        .child(col().grow(1.0).shrink().min_w(0.0).gap(2.0).child(title).child(label(skill.description.clone(), 12.0, 400.0, t.faint).truncate()))
        .child(
            icons::button(&icons::EDIT, "Edit")
                .disabled(busy)
                .on_press(move |s: &mut State| skills::open_edit(s, &edited))
                .build(k)
                .key(format!("skill-edit-{}", skill.name))
                .group_opacity(0.45, 1.0),
        )
        .child(
            icons::button(&icons::REMOVE, "Remove")
                .disabled(busy)
                .on_press(remove)
                .build(k)
                .key(format!("skill-remove-{}", skill.name))
                .group_opacity(0.45, 1.0),
        )
}
