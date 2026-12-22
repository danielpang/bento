//! Projects: the list with rename and remove, and one project's pipeline stages and Linear settings.

pub(super) mod linear;

use bento_client::{AgentProfile, Feature, GateCriterion, GateType, Pipeline, Project, RequirementsPatch, Stage, StagePatch, requirements_payload};
use rune::{El, ScrollSpec, TextEdit, Tx, col, row};
use rune_kit::{IconButtonVariant, Button, ButtonVariant, Checkbox, Dialog, Field, Kit, RadioGroup, RadioItem, Select, TextInput};

use super::{Confirm, Load, Msg, Pending, heading, line, note, panel, requirements, state_line, title_row, toggle_select};
use crate::icons;
use crate::data;
use crate::state::{ProjectRow, State};
use crate::theme::{Tokens, label, mono};

type Press = Box<dyn Fn(&mut State, &mut Tx)>;

pub struct Rename {
    pub id: String,
    pub name: String,
    pub edit: TextEdit,
}

pub struct Remove {
    pub id: String,
    pub name: String,
    /// None while counting, or when the count failed.
    pub cards: Option<usize>,
    pub typed: TextEdit,
}

pub struct StageDraft {
    /// None for a new stage.
    pub id: Option<String>,
    pub title: String,
    pub name: TextEdit,
    pub agent: Option<String>,
    pub gate: GateType,
    pub create_pr: bool,
    pub criteria: Vec<GateCriterion>,
}

#[derive(Default)]
pub struct Projects {
    pub list: Load<Vec<Project>>,
    pub open: Option<String>,
    pub pipeline: Load<(Pipeline, Vec<Feature>)>,
    pub rename: Option<Rename>,
    pub remove: Option<Remove>,
    pub stage: Option<StageDraft>,
    archive_days: Option<TextEdit>,
    pub linear: linear::Page,
}

pub fn enter(s: &mut State) {
    s.settings.projects.list = Load::Loading;
    load(s);
    if s.settings.projects.open.is_some() {
        load_pipeline(s);
        linear::enter(s);
    }
}

pub fn load(s: &mut State) {
    s.conn.spawn(|c| Msg::Projects(c.list_projects().map_err(data::err)));
}

pub fn load_pipeline(s: &mut State) {
    let Some(project) = s.settings.projects.open.clone() else { return };
    s.conn.spawn(move |c| {
        let result = c.pipeline(&project).and_then(|p| Ok((p, c.list_features(&project)?))).map_err(data::err);
        Msg::Pipeline { project, result }
    });
}

fn open(s: &mut State, id: Option<String>) {
    s.settings.projects.open = id;
    s.settings.projects.archive_days = None;
    s.settings.projects.pipeline = Load::Loading;
    load_pipeline(s);
    if s.settings.projects.open.is_some() {
        linear::enter(s);
    }
}

/// The window's own project list follows a rename or a removal here.
pub fn listed(s: &mut State, result: Result<Vec<Project>, String>) {
    if let Ok(list) = &result {
        s.projects = list.iter().map(|p| ProjectRow { id: p.id.clone(), name: p.name.clone() }).collect();
        if s.project.as_ref().is_some_and(|id| !list.iter().any(|p| &p.id == id)) {
            s.project = None;
            s.lanes.clear();
            s.selected = None;
            if let Some(first) = list.first().map(|p| p.id.clone()) {
                data::select_project(s, &first);
            }
        }
        if s.settings.projects.open.as_ref().is_some_and(|id| !list.iter().any(|p| &p.id == id)) {
            s.settings.projects.open = None;
        }
    }
    s.settings.projects.list = result.into();
    linear::load_options(s);
}

fn rename(s: &mut State) {
    let Some(r) = &s.settings.projects.rename else { return };
    let name = r.edit.text.trim().to_owned();
    if name.is_empty() || s.settings.busy {
        return;
    }
    if name == r.name {
        s.settings.projects.rename = None;
        return;
    }
    let id = r.id.clone();
    s.settings.busy = true;
    s.conn.spawn(move |c| Msg::Renamed(c.rename_project(&id, &name).map(drop).map_err(data::err)));
}

fn remove(s: &mut State) {
    let Some(r) = &s.settings.projects.remove else { return };
    if r.typed.text.trim() != r.name || s.settings.busy {
        return;
    }
    let (id, name) = (r.id.clone(), r.name.clone());
    s.settings.busy = true;
    s.conn.spawn(move |c| {
        let result = c.delete_project(&id).map_err(data::err).map(|done| match done.deleted_cards.unwrap_or(0) {
            0 => format!("Removed {name}"),
            1 => format!("Removed {name} and 1 card"),
            n => format!("Removed {name} and {n} cards"),
        });
        Msg::ProjectRemoved(result)
    });
}

/// What goes with it. None is a count that failed, so it says less rather than guessing.
pub fn what_goes_with_it(cards: Option<usize>) -> String {
    let undone = "This cannot be undone.";
    match cards {
        None => format!("Its cards, their runs and transcripts, its repositories, and its pipeline all go with it. {undone}"),
        Some(0) => format!("It has no cards. Its repositories and its pipeline go with it. {undone}"),
        Some(n) => format!("Its {n} card{}, their runs and transcripts, its repositories, and its pipeline all go with it. {undone}", if n == 1 { "" } else { "s" }),
    }
}

fn archive_days(edit: &TextEdit) -> Option<u32> {
    edit.text.trim().parse::<u32>().ok().filter(|&days| days <= 3650)
}

fn save_archive_days(s: &mut State, _: &mut Tx) {
    let p = &s.settings.projects;
    let (Some(id), Some(days)) = (p.open.clone(), p.archive_days.as_ref().and_then(archive_days)) else { return };
    let Load::Ready(projects) = &p.list else { return };
    if s.settings.busy || !projects.iter().any(|project| project.id == id && project.session_auto_archive_days != days) {
        return;
    }
    s.settings.busy = s.conn.spawn(move |c| Msg::SessionArchiveSaved(c.set_session_auto_archive_days(&id, days).map_err(data::err)));
}

pub fn archive_saved(s: &mut State, result: Result<Project, String>) {
    s.settings.busy = false;
    match result {
        Ok(updated) => {
            let p = &mut s.settings.projects;
            if p.open.as_deref() == Some(updated.id.as_str()) {
                p.archive_days = None;
            }
            if let Load::Ready(projects) = &mut p.list {
                if let Some(project) = projects.iter_mut().find(|project| project.id == updated.id) {
                    project.session_auto_archive_days = updated.session_auto_archive_days;
                }
            }
        }
        Err(err) => s.toast(err),
    }
}

fn save_stage(s: &mut State) {
    let (pipeline, stored) = match &s.settings.projects.pipeline {
        Load::Ready((p, _)) => (p, &p.stages),
        _ => return,
    };
    let Some(d) = &s.settings.projects.stage else { return };
    let name = d.name.text.trim().to_owned();
    if name.is_empty() || s.settings.busy {
        return;
    }
    let pipeline = pipeline.id.clone();
    let before = d.id.as_ref().and_then(|id| stored.iter().find(|st| &st.id == id)).map_or(&[][..], |st| &st.gate_criteria[..]);
    // Sent only when changed, so an edit elsewhere in the dialog never rewrites them.
    let criteria = (d.criteria != before).then(|| d.criteria.clone());
    let mut patch = RequirementsPatch {
        stage: StagePatch {
            name: Some(name.clone()),
            default_agent_profile_id: Some(d.agent.clone()),
            gate_type: Some(d.gate),
            create_pr: Some(d.create_pr),
        },
        gate_criteria: None,
    };
    let id = d.id.clone();
    s.settings.busy = true;
    s.conn.spawn(move |c| {
        let result = (|| {
            if let Some(draft) = &criteria {
                let stored = match &id {
                    Some(id) if draft.contains(&GateCriterion::Unknown) => c.stage_requirements(id)?,
                    _ => Vec::new(),
                };
                patch.gate_criteria = Some(requirements_payload(draft, &stored)?);
            }
            match id {
                Some(id) => c.update_stage_requirements(&id, &patch),
                None => c.create_stage(&pipeline, &name).and_then(|created| {
                    patch.stage.name = None;
                    c.update_stage_requirements(&created.id, &patch)
                }),
            }
        })();
        Msg::StageSaved(result.map(drop).map_err(data::err))
    });
}

fn profiles(s: &State) -> &[AgentProfile] {
    match &s.settings.agents.profiles {
        Load::Ready(p) => p,
        _ => &[],
    }
}

pub fn view(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.projects;
    let open = match (&p.open, &p.list) {
        (Some(id), Load::Ready(list)) => list.iter().find(|x| &x.id == id),
        _ => None,
    };
    let body = match open {
        Some(project) => detail(s, project, t, k, layer),
        None => list(s, t, k),
    };
    dialogs(s, t, k, layer);
    col().w_full().gap(14.0).child(heading("Projects", "", t)).child(body)
}

fn list(s: &State, t: &Tokens, k: &Kit) -> El {
    let busy = s.settings.busy;
    let new = icons::button(&icons::PLUS, "New project")
        .variant(IconButtonVariant::Neutral)
        .disabled(busy || s.creating_project)
        .on_press(|s: &mut State, _: &mut Tx| crate::screens::new_project::open(s))
        .build(k)
        .key("project-new-button");
    let mut out = panel("projects-list", t).child(title_row("Your projects", Some(new), t));
    match &s.settings.projects.list {
        Load::Loading => out = out.child(state_line("Loading the projects.", t)),
        Load::Failed(e) => {
            out = out
                .child(label("Could not load the projects. Retry once the server is reachable.", 12.5, 450.0, t.failed).wrap())
                .child(note(e.clone(), t).selectable(true))
        }
        Load::Ready(list) if list.is_empty() => out = out.child(note("No projects yet.", t)),
        Load::Ready(list) => {
            for project in list {
                out = out.child(project_row(project, busy, t, k));
            }
        }
    }
    out
}

fn project_row(project: &Project, busy: bool, t: &Tokens, k: &Kit) -> El {
    let (id, name) = (project.id.clone(), project.name.clone());
    let mut info = col().grow(1.0).shrink().gap(2.0).child(label(project.name.clone(), 13.0, 500.0, t.text).truncate());
    // A project can exist before its code does, so this is often absent.
    if let Some(path) = &project.local_path {
        info = info.child(mono(path.clone(), 11.5, t.faint).truncate());
    }
    let (rid, rname) = (id.clone(), name.clone());
    let rename = move |s: &mut State, _: &mut Tx| {
        let mut edit = TextEdit::new(&rname);
        edit.focused = true;
        s.settings.projects.rename = Some(Rename { id: rid.clone(), name: rname.clone(), edit });
    };
    let oid = id.clone();
    let settings = move |s: &mut State, _: &mut Tx| open(s, Some(oid.clone()));
    let remove = move |s: &mut State, _: &mut Tx| {
        let mut typed = TextEdit::new("");
        typed.focused = true;
        s.settings.projects.remove = Some(Remove { id: id.clone(), name: name.clone(), cards: None, typed });
        let project = id.clone();
        s.conn.spawn(move |c| Msg::Cards { result: c.list_features(&project).map(|f| f.len()).map_err(data::err), project });
    };
    let ghost = |name: &str, key: String, f: Press| {
        Button::new(name).variant(ButtonVariant::Ghost).disabled(busy).on_press(f).build(k).key(key)
    };
    let glyph = |glyph: &'static rune::Icon, name: &str, key: String, f: Press| icons::button(glyph, name).disabled(busy).on_press(f).build(k).key(key);
    row()
        .key(format!("project-row-{}", project.id))
        .w_full()
        .py(4.0)
        .gap(6.0)
        .center_y()
        .child(info)
        .child(ghost("Settings", format!("project-settings-{}", project.id), Box::new(settings)))
        .child(glyph(&icons::EDIT, "Rename", format!("project-rename-{}", project.id), Box::new(rename)))
        .child(glyph(&icons::REMOVE, "Remove", format!("project-remove-{}", project.id), Box::new(remove)))
}

fn detail(s: &State, project: &Project, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let busy = s.settings.busy;
    let back = icons::button(&icons::BACK, "Back").on_press(|s: &mut State, _: &mut Tx| open(s, None)).build(k).key("project-back");
    let title = row().w_full().gap(8.0).center_y().child(back).child(label(project.name.clone(), 13.5, 600.0, t.text).truncate().shrink());
    let mut head = panel("project-head", t).child(title);
    if let Some(path) = &project.local_path {
        head = head.child(mono(path.clone(), 11.5, t.faint).wrap().selectable(true));
    }
    let can_add = matches!(s.settings.projects.pipeline, Load::Ready(_)) && !busy;
    let add = icons::button(&icons::PLUS, "Add stage")
        .variant(IconButtonVariant::Neutral)
        .disabled(!can_add)
        .on_press(|s: &mut State, _: &mut Tx| {
            let mut name = TextEdit::new("");
            name.focused = true;
            requirements::reset(s);
            s.settings.projects.stage =
                Some(StageDraft { id: None, title: "New stage".into(), name, agent: None, gate: GateType::Manual, create_pr: true, criteria: Vec::new() });
        })
        .build(k)
        .key("stage-add");
    let mut pipe = panel("project-pipeline", t).child(title_row("Pipeline", Some(add), t));
    match &s.settings.projects.pipeline {
        Load::Loading => pipe = pipe.child(state_line("Loading the pipeline.", t)),
        Load::Failed(e) => pipe = pipe.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true)),
        Load::Ready((pipeline, _)) if pipeline.stages.is_empty() => pipe = pipe.child(note("No stages yet.", t)),
        Load::Ready((pipeline, features)) => {
            let mut rows = col().key("stages").w_full();
            for (i, stage) in pipeline.stages.iter().enumerate() {
                if i > 0 {
                    rows = rows.child(line(t));
                }
                rows = rows.child(stage_row(s, stage, features, t, k));
            }
            pipe = pipe.child(rows);
        }
    }
    let body = col().w_full().gap(14.0).child(head).child(session_archive(s, project, t, k)).child(pipe);
    linear::view(s, project, t, k, layer).into_iter().fold(body, El::child)
}

fn session_archive(s: &State, project: &Project, t: &Tokens, k: &Kit) -> El {
    let saved = project.session_auto_archive_days;
    let initial = saved.to_string();
    let fallback = TextEdit::new(&initial);
    let edit = s.settings.projects.archive_days.as_ref().unwrap_or(&fallback);
    let busy = s.settings.busy;
    let dirty = archive_days(edit).is_some_and(|days| days != saved);
    let input = TextInput::new(edit)
        .label("Days of inactivity")
        .width(None)
        .disabled(busy)
        .on_edit(move |s: &mut State| s.settings.projects.archive_days.get_or_insert_with(|| TextEdit::new(&initial)))
        .on_submit(save_archive_days)
        .build(k)
        .key("session-archive-days");
    panel("session-auto-archive", t)
        .child(title_row("Session auto-archive", None, t))
        .child(note("Move inactive sessions in this project to Archived. You can restore them at any time. Enter 0 to turn off auto-archiving.", t))
        .child(Field::new().label("Days of inactivity (0 to 3650)").control(input).build(k))
        .child(crate::screens::parts::primary("Save", t, dirty && !busy, save_archive_days).key("session-archive-save"))
}

/// A stage's second line: "<agent> · <gate>[ · N requirements][ · Opens a PR automatically]".
pub fn stage_line(agent: Option<&str>, manual: bool, requirements: usize, create_pr: bool) -> String {
    let mut parts = vec![agent.unwrap_or("No agent assigned").to_owned(), if manual { "Manual approval" } else { "Advances automatically" }.to_owned()];
    if !manual && requirements > 0 {
        parts.push(format!("{requirements} requirement{}", if requirements == 1 { "" } else { "s" }));
    }
    if create_pr {
        parts.push("Opens a PR automatically".into());
    }
    parts.join(" · ")
}

fn stage_row(s: &State, stage: &Stage, features: &[Feature], t: &Tokens, k: &Kit) -> El {
    let busy = s.settings.busy;
    let profiles = profiles(s);
    let assigned = stage.default_agent_profile_id.as_ref().and_then(|id| profiles.iter().find(|p| &p.id == id));
    let manual = stage.gate_type == GateType::Manual;
    let meta = stage_line(assigned.map(|p| p.name.as_str()), manual, stage.gate_criteria.len(), stage.create_pr);
    let edit_stage = stage.clone();
    let edit = move |s: &mut State, _: &mut Tx| {
        let st = &edit_stage;
        requirements::reset(s);
        s.settings.projects.stage = Some(StageDraft {
            id: Some(st.id.clone()),
            title: format!("Edit {}", st.name),
            name: TextEdit::new(&st.name),
            agent: st.default_agent_profile_id.clone(),
            gate: if st.gate_type == GateType::Auto { GateType::Auto } else { GateType::Manual },
            create_pr: st.create_pr,
            criteria: st.gate_criteria.clone(),
        });
    };
    let occupants = features.iter().filter(|f| f.current_stage_id.as_deref() == Some(&stage.id)).count();
    let (id, name) = (stage.id.clone(), stage.name.clone());
    let remove = move |s: &mut State, _: &mut Tx| {
        let description = if occupants > 0 {
            format!(
                "{occupants} card{} in this stage. Move {} to another stage first; removal will be refused until the stage is empty.",
                if occupants == 1 { " is" } else { "s are" },
                if occupants == 1 { "it" } else { "them" }
            )
        } else {
            "The lane disappears from the board. Cards that passed through it keep their history.".into()
        };
        s.settings.confirm = Some(Confirm { title: format!("Remove {name}?"), description, label: "Remove stage", danger: true, action: Pending::RemoveStage(id.clone()) });
    };
    row()
        .key(format!("stage-{}", stage.id))
        .w_full()
        .hover_group()
        .py(8.0)
        .gap(10.0)
        .center_y()
        .child(col().grow(1.0).shrink().gap(3.0).child(label(stage.name.clone(), 13.0, 500.0, t.text).truncate()).child(label(meta, 12.0, 400.0, t.faint).wrap()))
        .child(icons::button(&icons::EDIT, &format!("Edit {}", stage.name)).disabled(busy).on_press(edit).build(k).key(format!("stage-edit-{}", stage.id)).group_opacity(0.45, 1.0))
        .child(icons::button(&icons::REMOVE, &format!("Remove {}", stage.name)).disabled(busy).on_press(remove).build(k).key(format!("stage-remove-{}", stage.id)).group_opacity(0.45, 1.0))
}

fn buttons(cancel: El, primary: El) -> El {
    row().w_full().padding(16.0).gap(8.0).justify_end().child(cancel).child(primary)
}

fn dialogs(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let p = &s.settings.projects;
    let busy = s.settings.busy;
    if let Some(r) = &p.rename {
        let submit = |s: &mut State, _: &mut Tx| rename(s);
        let field = Field::new()
            .label("Project name")
            .control(
                TextInput::new(&r.edit)
                    .label("Project name")
                    .width(None)
                    .on_edit(|s: &mut State| &mut s.settings.projects.rename.as_mut().expect("the dialog is open").edit)
                    .on_submit(submit)
                    .build(k)
                    .key("rename-input"),
            )
            .build(k);
        let ready = !busy && !r.edit.text.trim().is_empty();
        Dialog::new("rename-project", format!("Rename {}", r.name))
            .description("Only the name changes. Repositories, cards, and the pipeline stay exactly as they are.")
            .width(crate::theme::dialog::CONFIRM)
            .fit()
            .open(true)
            .close_disabled(busy)
            .on_close(|s: &mut State| s.settings.projects.rename = None)
            .child(col().w_full().px(16.0).child(field))
            .child(buttons(
                Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| s.settings.projects.rename = None).build(k).key("rename-cancel"),
                crate::screens::parts::primary("Rename", t, ready, submit).key("rename-submit"),
            ))
            .build(k, layer);
    }
    if let Some(r) = &p.remove {
        let submit = |s: &mut State, _: &mut Tx| remove(s);
        let field = Field::new()
            .label("Type the project name to confirm")
            .control(
                TextInput::new(&r.typed)
                    .label("Type the project name to confirm")
                    .placeholder(r.name.clone())
                    .width(None)
                    .spellcheck(false)
                    .on_edit(|s: &mut State| &mut s.settings.projects.remove.as_mut().expect("the dialog is open").typed)
                    .on_submit(submit)
                    .build(k)
                    .key("remove-input"),
            )
            .build(k);
        let ready = !busy && r.typed.text.trim() == r.name;
        Dialog::new("remove-project", format!("Remove {}?", r.name))
            .description(what_goes_with_it(r.cards))
            .width(crate::theme::dialog::CONFIRM)
            .fit()
            .open(true)
            .close_disabled(busy)
            .on_close(|s: &mut State| s.settings.projects.remove = None)
            .child(col().w_full().px(16.0).child(field))
            .child(buttons(
                Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| s.settings.projects.remove = None).build(k).key("remove-cancel"),
                Button::new("Remove project").variant(ButtonVariant::Danger).disabled(!ready).on_press(submit).build(k).key("remove-submit"),
            ))
            .build(k, layer);
    }
    if let Some(d) = &p.stage {
        stage_dialog(s, d, t, k, layer);
    }
}

fn stage_dialog(s: &State, d: &StageDraft, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let busy = s.settings.busy;
    let submit = |s: &mut State, _: &mut Tx| save_stage(s);
    let name = Field::new()
        .label("Name")
        .control(
            TextInput::new(&d.name)
                .label("Name")
                .placeholder("Security review")
                .width(None)
                .on_edit(|s: &mut State| &mut s.settings.projects.stage.as_mut().expect("the dialog is open").name)
                .on_submit(submit)
                .build(k)
                .key("stage-name"),
        )
        .build(k);
    const NONE: &str = "No agent (start runs by hand)";
    let choices: Vec<(String, Option<String>)> =
        std::iter::once((NONE.to_owned(), None)).chain(profiles(s).iter().map(|p| (format!("{} ({})", p.name, p.cli), Some(p.id.clone())))).collect();
    let labels: Vec<&str> = choices.iter().map(|(l, _)| l.as_str()).collect();
    let current = choices.iter().find(|(_, id)| *id == d.agent).map_or(NONE, |(l, _)| l.as_str());
    let agent = Select::new("stage-agent", &labels)
        .current(Some(current))
        .label("Agent")
        .appearance(rune_kit::SelectAppearance::Field)
        .fill()
        .open(s.settings.open_select == Some("stage-agent"))
        .on_toggle(|s: &mut State| toggle_select(s, "stage-agent"))
        .on_close(|s: &mut State| s.settings.open_select = None)
        .on_choose(move |s: &mut State, v: &str, _: &mut Tx| {
            s.settings.open_select = None;
            if let (Some(d), Some((_, id))) = (s.settings.projects.stage.as_mut(), choices.iter().find(|(l, _)| l == v)) {
                d.agent = id.clone();
            }
        })
        .build(k, layer);
    let agent = Field::new().label("Agent").control(agent).build(k);
    let gate = |g: GateType| move |s: &mut State| {
        if let Some(d) = s.settings.projects.stage.as_mut() {
            d.gate = g;
        }
    };
    let advance = RadioGroup::new()
        .label("Advancement")
        .item(RadioItem::new("Manual approval", d.gate == GateType::Manual).description("You review the result and decide what happens next.").on_select(gate(GateType::Manual)))
        .item(
            RadioItem::new("Automatic advancement", d.gate == GateType::Auto)
                .description("The card moves forward once every requirement passes.")
                .on_select(gate(GateType::Auto)),
        )
        .build(k)
        .key("stage-advance");
    let mut body = col()
        .key("stage-editor-body")
        .w_full()
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec::default())
        .px(16.0)
        .gap(14.0)
        .child(name)
        .child(agent)
        .child(advance);
    if d.gate == GateType::Auto {
        body = body.child(requirements::view(s, d, t, k, layer));
    }
    body = body.child(
        Checkbox::new(d.create_pr)
            .label("Open a pull request automatically")
            .description("When the agent finishes, push the card's branch and open a pull request, or update the one already open. Create PR on the card works either way.")
            .on_toggle(|s: &mut State| {
                if let Some(d) = s.settings.projects.stage.as_mut() {
                    d.create_pr ^= true;
                }
            })
            .build(k)
            .key("stage-pr"),
    );
    let ready = !busy && !d.name.text.trim().is_empty();
    let editing = d.id.is_some();
    Dialog::new("stage-editor", d.title.clone())
        .description(if editing {
            "Cards already in the stage keep going."
        } else {
            "The stage joins the end of the pipeline, waiting for your approval until you say otherwise."
        })
        .width(crate::theme::dialog::FORM)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(|s: &mut State| s.settings.projects.stage = None)
        .child(body)
        .child(buttons(
            Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| s.settings.projects.stage = None).build(k).key("stage-cancel"),
            crate::screens::parts::primary(if editing { "Save changes" } else { "Add stage" }, t, ready, submit).key("stage-save"),
        ))
        .build(k, layer);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stage_line_says_agent_gate_requirements_and_pr() {
        assert_eq!(stage_line(Some("Product Manager"), true, 0, false), "Product Manager · Manual approval");
        assert_eq!(stage_line(Some("Software Engineer"), false, 2, true), "Software Engineer · Advances automatically · 2 requirements · Opens a PR automatically");
        assert_eq!(stage_line(None, false, 1, false), "No agent assigned · Advances automatically · 1 requirement");
        // A manual gate's requirements are not used, so they are not counted.
        assert_eq!(stage_line(Some("Reviewer"), true, 3, true), "Reviewer · Manual approval · Opens a PR automatically");
    }

    #[test]
    fn removal_says_what_goes() {
        assert!(what_goes_with_it(Some(0)).starts_with("It has no cards."));
        assert!(what_goes_with_it(Some(1)).starts_with("Its 1 card, their runs"));
        assert!(what_goes_with_it(Some(3)).starts_with("Its 3 cards,"));
        assert!(what_goes_with_it(None).starts_with("Its cards,"));
    }
}
