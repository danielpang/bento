//! The Config section of Settings: the agents file and a project's pipeline file, exported to
//! and imported from YAML. The same files the console offers, so both can move without the board.

mod fixtures;

use std::path::PathBuf;

use bento_client::{ConfigPipelineImport, Project};
use rune::{El, FileDialogOptions, Tx, col, row};
use rune_kit::{Button, ButtonVariant, Kit, Select, SelectAppearance};

use super::{Load, agents, heading, note, panel, projects, state_line, title_row};
use crate::data;
use crate::pages::Scene;
use crate::state::State;
use crate::theme::{Tokens, label};

const AGENTS_FILE: &str = "bento-agents.yaml";
const PIPELINE_FILE: &str = "bento-pipeline.yaml";

#[derive(Default)]
pub struct Page {
    pub busy: bool,
    /// The project picked for the pipeline file; the first one until a person picks.
    pub project: Option<String>,
    pub agents_imported: String,
    pub pipeline_imported: String,
}

pub enum Msg {
    Exported(Result<PathBuf, String>),
    AgentsImported(Result<u64, String>),
    PipelineImported { project: String, result: Result<ConfigPipelineImport, String> },
}

pub fn apply(s: &mut State, m: Msg) {
    s.settings.config.busy = false;
    match m {
        Msg::Exported(Ok(path)) => s.toast(format!("Saved {}", path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned()))),
        Msg::AgentsImported(Ok(n)) => {
            s.settings.config.agents_imported = format!("Imported {n} agent{}.", if n == 1 { "" } else { "s" });
            agents::reload_profiles(s);
            data::refetch_board(s);
        }
        Msg::PipelineImported { project, result: Ok(r) } => {
            if chosen(s).is_some_and(|p| p.id == project) {
                s.settings.config.pipeline_imported = summary(&r);
            }
            agents::reload_profiles(s);
            projects::load_pipeline(s);
            if s.project.as_deref() == Some(&project) {
                data::refetch_board(s);
            }
        }
        Msg::Exported(Err(e)) | Msg::AgentsImported(Err(e)) | Msg::PipelineImported { result: Err(e), .. } => s.toast(e),
    }
}

pub fn enter(s: &mut State) {
    let p = &mut s.settings.config;
    p.busy = false;
    p.agents_imported.clear();
    p.pipeline_imported.clear();
}

fn summary(r: &ConfigPipelineImport) -> String {
    let mut parts = vec![format!("Imported {} stages and {} agents.", r.stages, r.agents)];
    if !r.removed_stages.is_empty() {
        parts.push(format!("Removed: {}.", r.removed_stages.join(", ")));
    }
    if !r.skipped_repositories.is_empty() {
        parts.push(format!("No repository here is called {}, so those commands were skipped.", r.skipped_repositories.join(" or ")));
    }
    parts.join(" ")
}

fn listed(s: &State) -> &[Project] {
    match &s.settings.projects.list {
        Load::Ready(list) => list,
        _ => &[],
    }
}

/// The picked project while it still exists, else the first.
fn chosen(s: &State) -> Option<&Project> {
    let list = listed(s);
    s.settings.config.project.as_ref().and_then(|id| list.iter().find(|p| &p.id == id)).or_else(|| list.first())
}

fn yaml(title: &str, file_name: Option<&str>) -> FileDialogOptions {
    FileDialogOptions { title: title.into(), file_name: file_name.map(str::to_owned), ..Default::default() }.filter("YAML", &["yaml", "yml"])
}

/// Asks where to save, then fetches the file and writes it there.
fn export(tx: &mut Tx, file_name: &'static str, project: Option<String>) {
    tx.save_file(yaml("Export YAML", Some(file_name)), move |s: &mut State, result, _| match result {
        Ok(Some(path)) => {
            s.settings.config.busy = true;
            let started = s.conn.spawn(move |c| {
                let body = match &project {
                    Some(id) => c.export_pipeline(id),
                    None => c.export_agents(),
                };
                super::Msg::Config(Msg::Exported(body.map_err(data::err).and_then(|yaml| std::fs::write(&path, yaml).map(|()| path).map_err(|e| e.to_string()))))
            });
            s.settings.config.busy = started;
        }
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

fn import(tx: &mut Tx, project: Option<String>) {
    tx.open_file(yaml("Import YAML", None), move |s: &mut State, result, _| match result {
        Ok(Some(path)) => {
            let p = &mut s.settings.config;
            match project {
                Some(_) => p.pipeline_imported.clear(),
                None => p.agents_imported.clear(),
            }
            p.busy = true;
            let started = s.conn.spawn(move |c| {
                let text = std::fs::read_to_string(&path).map_err(|e| e.to_string());
                let m = match project {
                    Some(project) => {
                        let result = text.and_then(|t| c.import_pipeline(&project, &t).map_err(data::err));
                        Msg::PipelineImported { project, result }
                    }
                    None => Msg::AgentsImported(text.and_then(|t| c.import_agents(&t).map(|r| r.agents).map_err(data::err))),
                };
                super::Msg::Config(m)
            });
            s.settings.config.busy = started;
        }
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

fn actions(key: &str, busy: bool, disabled: bool, on_export: impl Fn(&mut State, &mut Tx) + 'static, on_import: impl Fn(&mut State, &mut Tx) + 'static, k: &Kit) -> El {
    let off = busy || disabled;
    row()
        .key(format!("{key}-actions"))
        .gap(8.0)
        .child(Button::new("Export YAML").variant(ButtonVariant::Neutral).disabled(off).on_press_tx(on_export).build(k).key(format!("{key}-export")))
        .child(Button::new("Import YAML").variant(ButtonVariant::Neutral).disabled(off).on_press_tx(on_import).build(k).key(format!("{key}-import")))
}

pub fn view(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.config;
    let busy = p.busy;

    let mut agents_panel = panel("config-agents", t)
        .child(title_row("Agents file", None, t))
        .child(note("YAML file that defines each agent, model, and skill.", t))
        .child(actions("config-agents", busy, false, |_, tx| export(tx, AGENTS_FILE, None), |_, tx| import(tx, None), k));
    if !p.agents_imported.is_empty() {
        agents_panel = agents_panel.child(note(p.agents_imported.clone(), t).key("config-agents-imported"));
    }

    let mut pipeline_panel = panel("config-pipeline", t)
        .child(title_row("Pipeline file", None, t))
        .child(note("YAML configuration that defines each pipeline (agent, repository, requirements, etc).", t));
    pipeline_panel = match &s.settings.projects.list {
        Load::Loading => pipeline_panel.child(state_line("Loading the projects.", t)),
        Load::Failed(e) => pipeline_panel
            .child(label("Could not load the projects. Retry once the server is reachable.", 12.5, 450.0, t.failed).wrap())
            .child(note(e.clone(), t).selectable(true)),
        Load::Ready(list) if list.is_empty() => pipeline_panel.child(note("No projects yet. Create a project first, then export its pipeline here.", t)),
        Load::Ready(list) => {
            let names: Vec<&str> = list.iter().map(|p| p.name.as_str()).collect();
            let ids: Vec<String> = list.iter().map(|p| p.id.clone()).collect();
            let picker = Select::new("config-project", &names)
                .current(chosen(s).map(|p| p.name.as_str()))
                .label("Project")
                .appearance(SelectAppearance::Field)
                .fill()
                .disabled(busy)
                .open(s.settings.open_select == Some("config-project"))
                .on_toggle(|s: &mut State| super::toggle_select(s, "config-project"))
                .on_close(|s: &mut State| s.settings.open_select = None)
                .on_choose(move |s: &mut State, v: &str, _: &mut Tx| {
                    s.settings.open_select = None;
                    if let Some(i) = names_index(s, v) {
                        s.settings.config.project = ids.get(i).cloned();
                        s.settings.config.pipeline_imported.clear();
                    }
                })
                .build(k, layer);
            pipeline_panel.child(col().w_full().child(picker))
        }
    };
    let project = chosen(s).map(|p| p.id.clone());
    let (to_export, to_import) = (project.clone(), project.clone());
    pipeline_panel = pipeline_panel.child(actions(
        "config-pipeline",
        busy,
        project.is_none(),
        move |_, tx| {
            if let Some(id) = &to_export {
                export(tx, PIPELINE_FILE, Some(id.clone()));
            }
        },
        move |_, tx| {
            if let Some(id) = &to_import {
                import(tx, Some(id.clone()));
            }
        },
        k,
    ));
    if !p.pipeline_imported.is_empty() {
        pipeline_panel = pipeline_panel.child(note(p.pipeline_imported.clone(), t).key("config-pipeline-imported"));
    }

    col()
        .w_full()
        .gap(14.0)
        .child(heading("Config", "Keep your agents and pipelines portable with YAML files.", t))
        .child(agents_panel)
        .child(pipeline_panel)
}

fn names_index(s: &State, name: &str) -> Option<usize> {
    listed(s).iter().position(|p| p.name == name)
}

pub const SCENES: &[Scene] = &[
    ("settings/config", fixtures::filled),
    ("settings/config-imported", fixtures::imported),
    ("settings/config-busy", fixtures::busy),
    ("settings/config-loading", fixtures::loading),
    ("settings/config-failed", fixtures::failed),
    ("settings/config-no-projects", fixtures::no_projects),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_summary_names_what_was_removed_and_skipped() {
        let r = ConfigPipelineImport { stages: 3, agents: 2, removed_stages: vec!["Spec".into(), "QA".into()], skipped_repositories: vec!["api".into(), "web".into()] };
        assert_eq!(summary(&r), "Imported 3 stages and 2 agents. Removed: Spec, QA. No repository here is called api or web, so those commands were skipped.");
        let plain = ConfigPipelineImport { stages: 1, agents: 0, removed_stages: vec![], skipped_repositories: vec![] };
        assert_eq!(summary(&plain), "Imported 1 stages and 0 agents.");
    }
}
