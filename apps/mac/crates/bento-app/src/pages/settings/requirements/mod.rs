//! Editing what a card must pass to leave a stage, inside the Projects section.

use bento_client::{AgentProfile, GateCriterion};
use rune::{El, TextEdit, col, row};
use rune_kit::{Button, ButtonVariant, Kit, Select, SelectAppearance, TextInput};

use super::projects::StageDraft;
use super::{Load, note, toggle_select};
use crate::icons;
use crate::pages::Scene;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

/// What the console gives a command it adds; there is no field for it.
const COMMAND_TIMEOUT_SEC: u32 = 600;
const JUDGE_SELECT: &str = "stage-judge";

/// The half-typed command and the chosen judge, not yet requirements.
#[derive(Default)]
pub struct Page {
    pub command: TextEdit,
    pub judge: Option<String>,
}

/// A stage editor opening starts with nothing typed.
pub fn reset(s: &mut State) {
    s.settings.requirements = Page::default();
}

pub fn describe(c: &GateCriterion, profiles: &[AgentProfile]) -> String {
    match c {
        GateCriterion::Manual => "A person approves".into(),
        GateCriterion::RunSucceeded => "The agent finished".into(),
        GateCriterion::AgentJudge { agent_profile_id } => match profiles.iter().find(|p| &p.id == agent_profile_id) {
            Some(p) => format!("{} verifies the work is complete", p.name),
            None => "An agent verifies the work is complete".into(),
        },
        GateCriterion::Command { cmd, timeout_sec } => {
            let minutes = (timeout_sec.unwrap_or(COMMAND_TIMEOUT_SEC) as f32 / 60.0).round() as u32;
            format!("A command succeeds: {cmd} (gives up after {minutes} minute{})", if minutes == 1 { "" } else { "s" })
        }
        GateCriterion::ChecksPass => "GitHub checks pass".into(),
        GateCriterion::PrCommentsResolved => "No unresolved review comments".into(),
        GateCriterion::Unknown => "A requirement this version does not recognize".into(),
    }
}

/// Every kind but a command appears at most once.
fn has(criteria: &[GateCriterion], c: &GateCriterion) -> bool {
    criteria.iter().any(|x| std::mem::discriminant(x) == std::mem::discriminant(c))
}

fn add(s: &mut State, c: GateCriterion) {
    let Some(d) = s.settings.projects.stage.as_mut() else { return };
    if !matches!(c, GateCriterion::Command { .. }) && has(&d.criteria, &c) {
        return;
    }
    d.criteria.push(c);
}

fn add_command(s: &mut State) {
    let cmd = s.settings.requirements.command.text.trim().to_owned();
    if cmd.is_empty() || s.settings.busy {
        return;
    }
    add(s, GateCriterion::Command { cmd, timeout_sec: Some(COMMAND_TIMEOUT_SEC) });
    s.settings.requirements.command = TextEdit::new("");
}

fn add_judge(s: &mut State) {
    let Some(id) = s.settings.requirements.judge.take() else { return };
    add(s, GateCriterion::AgentJudge { agent_profile_id: id });
}

fn profiles(s: &State) -> &[AgentProfile] {
    match &s.settings.agents.profiles {
        Load::Ready(p) => p,
        _ => &[],
    }
}

pub fn view(s: &State, d: &StageDraft, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let busy = s.settings.busy;
    let profiles = profiles(s);
    let mut list = col().key("requirements-list").w_full().gap(6.0);
    if d.criteria.is_empty() {
        list = list.child(note("Nothing required yet: the stage advances as soon as its agent finishes.", t));
    }
    for (i, c) in d.criteria.iter().enumerate() {
        let remove = move |s: &mut State| {
            if let Some(d) = s.settings.projects.stage.as_mut().filter(|d| i < d.criteria.len()) {
                d.criteria.remove(i);
            }
        };
        list = list.child(
            row()
                .key(format!("requirement-{i}"))
                .w_full()
                .py(2.0)
                .pl(10.0)
                .gap(8.0)
                .radius(7.0)
                .border(1.0, t.line)
                .center_y()
                .child(mono(describe(c, profiles), 11.5, t.dim).wrap().grow(1.0).shrink().selectable(true))
                .child(icons::button(&icons::REMOVE, "Remove").disabled(busy).on_press(remove).build(k).key(format!("requirement-remove-{i}"))),
        );
    }

    let simple = |name: &str, c: GateCriterion, key: &str| {
        let taken = has(&d.criteria, &c);
        Button::new(name).variant(ButtonVariant::Neutral).disabled(busy || taken).on_press(move |s: &mut State| add(s, c.clone())).build(k).key(key.to_owned())
    };
    let kinds = row()
        .key("requirements-kinds")
        .w_full()
        .gap(8.0)
        .flex_wrap()
        .child(
            Button::new("The agent finished")
                .variant(ButtonVariant::Neutral)
                .disabled(busy || has(&d.criteria, &GateCriterion::RunSucceeded))
                .help("Simple and automatic: passes when the stage's agent finishes without an error")
                .on_press(|s: &mut State| add(s, GateCriterion::RunSucceeded))
                .build(k)
                .key("requirement-add-run"),
        )
        .child(simple("Verify no unresolved review comments", GateCriterion::PrCommentsResolved, "requirement-add-comments"))
        .child(simple("GitHub checks pass", GateCriterion::ChecksPass, "requirement-add-checks"));

    let page = &s.settings.requirements;
    let choices: Vec<(String, String)> = profiles.iter().map(|p| (format!("{} ({})", p.name, p.cli), p.id.clone())).collect();
    let labels: Vec<&str> = choices.iter().map(|(l, _)| l.as_str()).collect();
    let current = page.judge.as_ref().and_then(|id| choices.iter().find(|(_, x)| x == id)).map(|(l, _)| l.as_str());
    let judge = Select::new(JUDGE_SELECT, &labels)
        .current(current)
        .placeholder("Choose a judge agent...")
        .label("Judge agent")
        .appearance(SelectAppearance::Field)
        .fill()
        .menu_width(340.0)
        .open(s.settings.open_select == Some(JUDGE_SELECT))
        .on_toggle(|s: &mut State| toggle_select(s, JUDGE_SELECT))
        .on_close(|s: &mut State| s.settings.open_select = None)
        .on_choose(move |s: &mut State, v: &str, _: &mut rune::Tx| {
            s.settings.open_select = None;
            s.settings.requirements.judge = choices.iter().find(|(l, _)| l == v).map(|(_, id)| id.clone());
        })
        .build(k, layer);
    let judge_taken = d.criteria.iter().any(|c| matches!(c, GateCriterion::AgentJudge { .. }));
    let judges = row()
        .key("requirements-judge")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(col().grow(1.0).shrink().min_w(0.0).child(judge))
        .child(
            Button::new("Add judge")
                .variant(ButtonVariant::Neutral)
                .disabled(busy || page.judge.is_none() || judge_taken)
                .on_press(add_judge)
                .build(k)
                .key("requirement-add-judge"),
        );

    let command = TextInput::new(&page.command)
        .label("Command to run")
        .placeholder("pnpm test")
        .width(None)
        .spellcheck(false)
        .disabled(busy)
        .on_edit(|s: &mut State| &mut s.settings.requirements.command)
        .build(k)
        .key("requirement-command");
    let commands = row()
        .key("requirements-command")
        .w_full()
        .gap(8.0)
        .center_y()
        .child(col().grow(1.0).shrink().min_w(0.0).child(command))
        // Disabled while empty, so the placeholder never becomes a requirement nobody typed.
        .child(
            Button::new("Add command")
                .variant(ButtonVariant::Neutral)
                .disabled(busy || page.command.text.trim().is_empty())
                .on_press(add_command)
                .build(k)
                .key("requirement-add-command"),
        );

    col()
        .key("stage-requirements")
        .w_full()
        .gap(10.0)
        .child(label("Requirements", 12.5, 600.0, t.text))
        .child(list)
        .child(kinds)
        .child(judges)
        .child(note("A judge is a second agent that reviews the work and rules on it. Give it its own skill and a different model from the agent doing the work.", t))
        .child(commands)
}

mod scenes {
    use rune::TextEdit;
    use serde_json::json;

    use super::super::{Load, fixtures};
    use crate::state::State;

    fn auto(s: &mut State, criteria: serde_json::Value) {
        fixtures::stage(s);
        let d = s.settings.projects.stage.as_mut().expect("the stage fixture opens the editor");
        d.gate = bento_client::GateType::Auto;
        d.criteria = serde_json::from_value(criteria).expect("fixture shape");
    }

    /// One of each kind the console offers, plus one from a newer server.
    pub fn filled(s: &mut State) {
        auto(
            s,
            json!([
                {"type": "run_succeeded"},
                {"type": "pr_comments_resolved"},
                {"type": "checks_pass"},
                {"type": "agent_judge", "agentProfileId": "judge"},
                {"type": "command", "cmd": "pnpm test", "timeoutSec": 600},
                {"type": "command", "cmd": "pnpm typecheck", "timeoutSec": 60},
                {"type": "from_the_future"},
            ]),
        );
    }

    pub fn empty(s: &mut State) {
        auto(s, json!([]));
    }

    pub fn typed(s: &mut State) {
        auto(s, json!([{"type": "run_succeeded"}]));
        let p = &mut s.settings.requirements;
        p.command = TextEdit::new("cargo test --workspace");
        p.judge = Some("judge".into());
    }

    pub fn judges(s: &mut State) {
        auto(s, json!([{"type": "checks_pass"}]));
        s.settings.open_select = Some(super::JUDGE_SELECT);
    }

    /// The judge's agent was removed, and the list of agents could not load.
    pub fn missing_judge(s: &mut State) {
        auto(s, json!([{"type": "agent_judge", "agentProfileId": "gone"}, {"type": "manual"}]));
        s.settings.agents.profiles = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
    }

    pub fn saving(s: &mut State) {
        filled(s);
        s.settings.busy = true;
    }
}

pub const SCENES: &[Scene] = &[
    ("settings/requirements", scenes::filled),
    ("settings/requirements-empty", scenes::empty),
    ("settings/requirements-typed", scenes::typed),
    ("settings/requirements-judges", scenes::judges),
    ("settings/requirements-missing-judge", scenes::missing_judge),
    ("settings/requirements-saving", scenes::saving),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_commands_repeat() {
        let mut s = State::new();
        scenes::empty(&mut s);
        add(&mut s, GateCriterion::ChecksPass);
        add(&mut s, GateCriterion::ChecksPass);
        s.settings.requirements.command = TextEdit::new("  make check  ");
        add_command(&mut s);
        s.settings.requirements.command = TextEdit::new("make check");
        add_command(&mut s);
        s.settings.requirements.command = TextEdit::new("   ");
        add_command(&mut s);
        let d = s.settings.projects.stage.as_ref().unwrap();
        assert_eq!(
            d.criteria,
            [
                GateCriterion::ChecksPass,
                GateCriterion::Command { cmd: "make check".into(), timeout_sec: Some(600) },
                GateCriterion::Command { cmd: "make check".into(), timeout_sec: Some(600) },
            ]
        );
        assert!(s.settings.requirements.command.text.trim().is_empty());
    }

    #[test]
    fn one_judge() {
        let mut s = State::new();
        scenes::empty(&mut s);
        s.settings.requirements.judge = Some("judge".into());
        add_judge(&mut s);
        s.settings.requirements.judge = Some("pm".into());
        add_judge(&mut s);
        let d = s.settings.projects.stage.as_ref().unwrap();
        assert_eq!(d.criteria, [GateCriterion::AgentJudge { agent_profile_id: "judge".into() }]);
    }

    #[test]
    fn describes_like_the_console() {
        let c = GateCriterion::Command { cmd: "pnpm test".into(), timeout_sec: Some(90) };
        assert_eq!(describe(&c, &[]), "A command succeeds: pnpm test (gives up after 2 minutes)");
        assert_eq!(describe(&GateCriterion::AgentJudge { agent_profile_id: "x".into() }, &[]), "An agent verifies the work is complete");
    }
}
