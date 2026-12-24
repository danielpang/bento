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
    let (edited, removed) = (skill.at(), skill.at());
    // Two skills can share a name, one in each folder.
    let id = format!("{}-{}", if skill.shared { "agents" } else { "claude" }, skill.name);
    let only = match (skill.shared, skill.claude) {
        (true, true) => None,
        (true, false) => Some(("~/.agents", "Kept in ~/.agents/skills, where Claude Code does not look")),
        (false, _) => Some(("~/.claude", "Kept in ~/.claude/skills, where Codex and pi do not look")),
    };
    let who = only.map_or("Your agents".to_owned(), |(home, _)| format!("Agents that read {home}/skills"));
    let question = only.map_or_else(|| format!("Remove {}?", skill.name), |(home, _)| format!("Remove {} from {home}?", skill.name));
    let remove = move |s: &mut State, _: &mut Tx| {
        s.settings.confirm = Some(Confirm {
            title: question.clone(),
            description: format!("{who} stop finding it, in Bento and in the terminal. Bento keeps a copy in the removed-skills folder of its data."),
            label: "Remove skill",
            danger: true,
            action: Pending::RemoveSkill(removed.clone()),
        })
    };
    let mut title = row().w_full().gap(8.0).center_y().child(label(skill.name.clone(), 13.0, 500.0, t.text).truncate().shrink());
    if let Some((home, help)) = only {
        title = title.child(mono(format!("{home} only"), 11.0, t.faint).help(help));
    }
    row()
        .key(format!("skill-{id}"))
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
                .key(format!("skill-edit-{id}"))
                .group_opacity(0.45, 1.0),
        )
        .child(
            icons::button(&icons::REMOVE, "Remove")
                .disabled(busy)
                .on_press(remove)
                .build(k)
                .key(format!("skill-remove-{id}"))
                .group_opacity(0.45, 1.0),
        )
}
