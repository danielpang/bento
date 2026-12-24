//! The Config section of Settings: the agents file, exported to and imported from YAML.

mod fixtures;

use std::path::PathBuf;

use rune::{El, FileDialogOptions, Tx, col, row};
use rune_kit::{Button, ButtonVariant, Kit};

use super::{agents, heading, note, panel, title_row};
use crate::data;
use crate::pages::Scene;
use crate::state::State;
use crate::theme::Tokens;

const AGENTS_FILE: &str = "bento-agents.yaml";

#[derive(Default)]
pub struct Page {
    pub busy: bool,
    pub agents_imported: String,
}

pub enum Msg {
    Exported(Result<PathBuf, String>),
    AgentsImported(Result<u64, String>),
}

pub fn apply(s: &mut State, m: Msg) {
    s.settings.config.busy = false;
    match m {
        Msg::Exported(Ok(path)) => s.toast(format!("Saved {}", path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned()))),
        Msg::AgentsImported(Ok(n)) => {
            s.settings.config.agents_imported = format!("Imported {n} agent{}.", plural(n));
            agents::reload_profiles(s);
            data::refetch_board(s);
        }
        Msg::Exported(Err(e)) | Msg::AgentsImported(Err(e)) => s.toast(e),
    }
}

pub fn enter(s: &mut State) {
    let p = &mut s.settings.config;
    p.busy = false;
    p.agents_imported.clear();
}

fn plural(n: u64) -> &'static str {
    if n == 1 { "" } else { "s" }
}

fn yaml(title: &str, file_name: Option<&str>) -> FileDialogOptions {
    FileDialogOptions { title: title.into(), file_name: file_name.map(str::to_owned), ..Default::default() }.filter("YAML", &["yaml", "yml"])
}

fn export(tx: &mut Tx) {
    tx.save_file(yaml("Export YAML", Some(AGENTS_FILE)), move |s: &mut State, result, _| match result {
        Ok(Some(path)) => {
            let started = s.conn.spawn(move |c| {
                super::Msg::Config(Msg::Exported(c.export_agents().map_err(data::err).and_then(|yaml| std::fs::write(&path, yaml).map(|()| path).map_err(|e| e.to_string()))))
            });
            s.settings.config.busy = started;
        }
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

fn import(tx: &mut Tx) {
    tx.open_file(yaml("Import YAML", None), move |s: &mut State, result, _| match result {
        Ok(Some(path)) => {
            s.settings.config.agents_imported.clear();
            let started = s.conn.spawn(move |c| {
                let text = std::fs::read_to_string(&path).map_err(|e| e.to_string());
                super::Msg::Config(Msg::AgentsImported(text.and_then(|t| c.import_agents(&t).map(|r| r.agents).map_err(data::err))))
            });
            s.settings.config.busy = started;
        }
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

pub fn view(s: &State, t: &Tokens, k: &Kit, _: &mut Vec<El>) -> El {
    let p = &s.settings.config;
    let button = |name: &str, key: &str, f: fn(&mut Tx)| Button::new(name).variant(ButtonVariant::Neutral).disabled(p.busy).on_press(move |_: &mut State, tx: &mut Tx| f(tx)).build(k).key(key.to_owned());
    let mut agents_panel = panel("config-agents", t)
        .child(title_row("Agents file", None, t))
        .child(note("Your saved agents as YAML, to keep in a repository or move to another computer.", t))
        .child(row().key("config-agents-actions").gap(8.0).child(button("Export…", "config-agents-export", export)).child(button("Import…", "config-agents-import", import)));
    if !p.agents_imported.is_empty() {
        agents_panel = agents_panel.child(note(p.agents_imported.clone(), t).key("config-agents-imported"));
    }
    col().w_full().gap(14.0).child(heading("Config", "", t)).child(agents_panel)
}

pub const SCENES: &[Scene] = &[
    ("settings/config", fixtures::filled),
    ("settings/config-imported", fixtures::imported),
    ("settings/config-busy", fixtures::busy),
];
