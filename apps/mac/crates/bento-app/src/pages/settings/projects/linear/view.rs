use bento_client::{LinearStatus, Project, ProjectLinearPatch};
use rune::{El, col};
use rune_kit::{Checkbox, Kit};

use super::super::super::linear::{Pick, select};
use super::super::super::{Load, note, panel, state_line, title_row};
use super::{save, set_auto_start};
use crate::state::State;
use crate::theme::{Tokens, label};

const NO_TEAM: &str = "No team";
const NO_PROJECT: &str = "No project";

/// The Linear panels under a project's pipeline. Issues from Linear is hidden rather than
/// disabled when Linear is not connected: nothing arrives without a connection, so its toggle
/// would be a switch that does nothing.
pub fn view(s: &State, project: &Project, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> Vec<El> {
    let mut out = Vec::new();
    if let Load::Ready(st) = &s.settings.projects.linear.status
        && st.connected
    {
        out.push(inbound(s, project, st, t, k, layer));
    }
    out.push(outbound(s, project, t, k, layer));
    out
}

/// One labeled choice: the options as `(id, label)`, with a leading "none" entry.
struct Choice<'a> {
    id: &'static str,
    name: &'a str,
    none: &'static str,
    options: Vec<(String, String)>,
    current: Option<&'a str>,
    disabled: bool,
}

/// A field select that calls `on_choose` with the chosen id, None for the leading entry, and
/// only when it differs from the current one.
fn choice(s: &State, c: Choice, on_choose: impl Fn(&mut State, Option<String>) + Clone + 'static, k: &Kit, layer: &mut Vec<El>) -> El {
    let ids: Vec<Option<String>> = std::iter::once(None).chain(c.options.iter().map(|(id, _)| Some(id.clone()))).collect();
    let labels: Vec<String> = std::iter::once(c.none.to_owned()).chain(c.options.into_iter().map(|(_, l)| l)).collect();
    let at = ids.iter().position(|id| id.as_deref() == c.current).unwrap_or(0);
    let current = c.current.map(str::to_owned);
    select(
        s,
        Pick { id: c.id, name: c.name, placeholder: c.none, options: &labels, current: Some(at), disabled: c.disabled },
        move |s, i| {
            if ids[i] != current {
                on_choose(s, ids[i].clone());
            }
        },
        k,
        layer,
    )
}

fn field(key: &str, heading: &str, description: &str, control: El, t: &Tokens) -> El {
    col().key(key.to_owned()).w_full().gap(6.0).pt(4.0).child(label(heading.to_owned(), 12.5, 600.0, t.text)).child(note(description, t)).child(control)
}

fn team_label(name: &str, key: &str) -> String {
    if key.is_empty() { name.to_owned() } else { format!("{name} ({key})") }
}

/// The options with the stored choice first when Linear did not list it, because a select
/// whose value matches none of its options reads as "nothing is set" when something is.
fn with_saved(mut options: Vec<(String, String)>, saved: Option<&str>, saved_label: impl FnOnce() -> String) -> Vec<(String, String)> {
    if let Some(id) = saved
        && !options.iter().any(|(x, _)| x == id)
    {
        options.insert(0, (id.to_owned(), saved_label()));
    }
    options
}

fn teams(s: &State, saved: Option<&str>, key: &Option<String>, name: &Option<String>) -> Vec<(String, String)> {
    let listed = s.settings.projects.linear.teams.iter().map(|x| (x.id.clone(), team_label(&x.name, &x.key))).collect();
    with_saved(listed, saved, || team_label(name.as_deref().unwrap_or("the saved team"), key.as_deref().unwrap_or_default()))
}

fn linear_projects(s: &State, team: Option<&str>, saved: Option<&str>, name: &Option<String>) -> Vec<(String, String)> {
    let listed = team.and_then(|id| s.settings.projects.linear.options.get(id)).map(|o| o.iter().map(|x| (x.id.clone(), x.name.clone())).collect()).unwrap_or_default();
    with_saved(listed, saved, || name.clone().unwrap_or_else(|| "the saved project".into()))
}

fn inbound(s: &State, project: &Project, st: &LinearStatus, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let busy = s.settings.busy;
    let l = &project.linear;
    let disabled = busy || !st.can_manage;
    let team_id = l.linear_import_team_id.as_deref();
    let (pid, pid2, pid3) = (project.id.clone(), project.id.clone(), project.id.clone());
    let team = choice(
        s,
        Choice {
            id: "project-linear-import-team",
            name: "Linear team cards come from",
            none: NO_TEAM,
            options: teams(s, team_id, &l.linear_import_team_key, &l.linear_import_team_name),
            current: team_id,
            disabled,
        },
        move |s, id| save(s, pid.clone(), ProjectLinearPatch { import_team_id: Some(id), ..Default::default() }),
        k,
        layer,
    );
    let linear_project = choice(
        s,
        Choice {
            id: "project-linear-import-project",
            name: "Linear project cards come from",
            none: NO_PROJECT,
            options: linear_projects(s, team_id, l.linear_import_project_id.as_deref(), &l.linear_import_project_name),
            current: l.linear_import_project_id.as_deref(),
            disabled: disabled || team_id.is_none(),
        },
        move |s, id| save(s, pid2.clone(), ProjectLinearPatch { import_linear_project_id: Some(id), ..Default::default() }),
        k,
        layer,
    );
    let on = l.auto_start_pipeline;
    panel("project-linear-inbound", t)
        .child(title_row("Issues from Linear", None, t))
        .child(note("Open issues in the Linear project below become cards here. Start the pipeline and they go straight to the first stage; otherwise they wait in the backlog.", t))
        .child(field("project-linear-import-team-field", "Team", "The team the Linear project belongs to.", team, t))
        .child(field("project-linear-import-project-field", "Linear project", "Only issues in this Linear project become cards. Until one is picked, nothing arrives here.", linear_project, t))
        .child(
            Checkbox::new(on)
                .label("Start the pipeline when an issue arrives from Linear.")
                .disabled(busy)
                .on_toggle(move |s: &mut State| set_auto_start(s, pid3.clone(), !on))
                .build(k)
                .key("project-linear-auto-start"),
        )
}

fn outbound(s: &State, project: &Project, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let c = panel("project-linear-outbound", t)
        .child(title_row("Cards created in Bento", None, t))
        .child(note("A card created here files a Linear issue, which then follows the card: its state changes as the card moves.", t));
    let st = match &s.settings.projects.linear.status {
        Load::Failed(_) => {
            return c.child(label("Could not reach the server, so this cannot say whether Linear is connected.", 12.5, 450.0, t.failed).wrap().key("project-linear-failed"));
        }
        Load::Loading => return c.child(state_line("Loading the Linear connection.", t)),
        Load::Ready(st) if !st.connected => return c.child(note("Linear is not connected yet. Connect it under Settings, then Linear.", t).key("project-linear-not-connected")),
        Load::Ready(st) => st,
    };
    let busy = s.settings.busy;
    let l = &project.linear;
    let disabled = busy || !st.can_manage;
    // The mapped team wins over the one picked here; see the field copy.
    let mapped = st.mappings.iter().any(|m| m.project_id == project.id);
    let team_id = l.linear_team_id.as_deref();
    let (pid, pid2, pid3) = (project.id.clone(), project.id.clone(), project.id.clone());
    let on = l.linear_create_issues;
    let mut c = c.child(
        Checkbox::new(on)
            .label("File a Linear issue for every card created in this project.")
            .disabled(disabled)
            .on_toggle(move |s: &mut State| save(s, pid.clone(), ProjectLinearPatch { create_issues: Some(!on), ..Default::default() }))
            .build(k)
            .key("project-linear-create-issues"),
    );
    if on && !mapped && team_id.is_none() {
        c = c.child(note("No team yet, so cards here file nothing. Pick one below.", t).key("project-linear-no-team"));
    }
    let team = choice(
        s,
        Choice {
            id: "project-linear-team",
            name: "Linear team for new issues",
            none: NO_TEAM,
            options: teams(s, team_id, &l.linear_team_key, &l.linear_team_name),
            current: team_id,
            disabled,
        },
        move |s, id| save(s, pid2.clone(), ProjectLinearPatch { team_id: Some(id), ..Default::default() }),
        k,
        layer,
    );
    let linear_project = choice(
        s,
        Choice {
            id: "project-linear-project",
            name: "Linear project for new issues",
            none: NO_PROJECT,
            options: linear_projects(s, team_id, l.linear_project_id.as_deref(), &l.linear_project_name),
            current: l.linear_project_id.as_deref(),
            disabled: disabled || team_id.is_none(),
        },
        move |s, id| save(s, pid3.clone(), ProjectLinearPatch { linear_project_id: Some(id), ..Default::default() }),
        k,
        layer,
    );
    c.child(field("project-linear-team-field", "Team", "The team new issues are filed in. A team mapped to this project wins over this choice.", team, t))
        .child(field("project-linear-project-field", "Linear project", "The Linear project those issues join. Optional, and it applies to the team above only.", linear_project, t))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_saved_choice_linear_did_not_list_comes_first() {
        let listed = vec![("t1".to_owned(), "Engineering (ENG)".to_owned())];
        let out = with_saved(listed.clone(), Some("t9"), || "the saved team".into());
        assert_eq!(out[0], ("t9".to_owned(), "the saved team".to_owned()));
        assert_eq!(with_saved(listed.clone(), Some("t1"), || unreachable!()), listed);
        assert_eq!(with_saved(listed.clone(), None, || unreachable!()), listed);
    }

    #[test]
    fn a_team_without_a_key_reads_as_its_name() {
        assert_eq!(team_label("Engineering", "ENG"), "Engineering (ENG)");
        assert_eq!(team_label("the saved team", ""), "the saved team");
    }
}
