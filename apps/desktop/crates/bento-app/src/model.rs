//! What the window shows, derived from server data. Pure, so it is tested without a server.

use std::collections::HashMap;

use bento_client::{AdvanceRule, AgentEvent, AgentProfile, Board, CardRun, Feature, FeatureStatus, MessageRole, RunStatus, ToolPhase};

pub use crate::screens::drawer::tools::{self, ToolCall};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Status {
    Idle,
    Running,
    Gated,
    Failed,
    Succeeded,
}

impl Status {
    pub fn word(self) -> &'static str {
        match self {
            Status::Idle => "idle",
            Status::Running => "running",
            Status::Gated => "gated",
            Status::Failed => "failed",
            Status::Succeeded => "succeeded",
        }
    }
}

#[derive(Clone, PartialEq, Eq, Debug)]
pub enum LaneKind {
    Backlog,
    Stage(String),
    Completed,
}

#[derive(Clone, Debug)]
pub struct Card {
    pub id: String,
    pub title: String,
    pub description: String,
    /// The agent's latest line, or a short note.
    pub note: String,
    pub agent: String,
    pub status: Status,
    pub run_id: Option<String>,
    pub run_status: Option<RunStatus>,
    pub pr: Option<(u64, Option<String>)>,
    /// A session's card: its agent works while the card waits in the backlog, in no stage.
    pub stageless: bool,
    /// Its agent finished a turn and is held open for the next message.
    pub held: bool,
}

#[derive(Clone, Debug)]
pub struct Lane {
    pub kind: LaneKind,
    pub name: String,
    /// "Review before advancing" or "Advances automatically"; empty for Backlog and Completed.
    pub rule: String,
    /// The assigned agent's name, "No agent", or empty for Backlog and Completed.
    pub agent: String,
    pub agent_profile_id: Option<String>,
    pub cards: Vec<Card>,
}

impl Lane {
    pub fn key(&self) -> String {
        match &self.kind {
            LaneKind::Backlog => "backlog".into(),
            LaneKind::Stage(id) => format!("stage-{id}"),
            LaneKind::Completed => "completed".into(),
        }
    }
}

pub const REVIEW_RULE: &str = "Review before advancing";
pub const AUTO_RULE: &str = "Advances automatically";
pub const NO_AGENT: &str = "No agent";

/// A card's status: an active run wins, then a gate, then how the last run
/// ended.
pub fn status(feature: FeatureStatus, run: Option<&CardRun>) -> Status {
    let run = run.map(|r| r.status);
    if run.is_some_and(RunStatus::is_active) {
        return Status::Running;
    }
    if feature == FeatureStatus::Gated {
        return Status::Gated;
    }
    match run {
        Some(RunStatus::Failed) => Status::Failed,
        Some(RunStatus::Succeeded) => Status::Succeeded,
        _ if feature == FeatureStatus::Done => Status::Succeeded,
        _ => Status::Idle,
    }
}

/// Whether a card is a session never moved into a stage, as the console's
/// `isSessionCard`. Its runs name the first stage only because every run must
/// name one.
pub fn stageless(f: &Feature) -> bool {
    f.standalone && f.current_stage_id.is_none() && !f.status.is_finished()
}

fn board_order(a: &Feature, b: &Feature) -> std::cmp::Ordering {
    // board_position is a decimal string; lexical order is not numeric order.
    let pos = |f: &Feature| f.board_position.as_deref().and_then(|p| p.parse::<f64>().ok()).unwrap_or(f64::MAX);
    pos(a).total_cmp(&pos(b)).then_with(|| a.created_at.cmp(&b.created_at))
}

pub fn lanes(board: &Board, profiles: &[AgentProfile]) -> Vec<Lane> {
    let names: HashMap<&str, &str> = profiles.iter().map(|p| (p.id.as_str(), p.name.as_str())).collect();
    let card = |f: &Feature, lane_agent: &str| {
        let run = board.runs.get(&f.id);
        let status = status(f.status, run);
        Card {
            id: f.id.clone(),
            title: f.title.clone(),
            description: f.description.clone(),
            note: run.and_then(|r| r.output.clone()).unwrap_or_default(),
            agent: if status == Status::Running { lane_agent.to_owned() } else { String::new() },
            status,
            run_id: run.and_then(|r| r.run_id.clone()),
            run_status: run.map(|r| r.status),
            pr: f.pr_number.map(|n| (n, f.pr_url.clone())),
            stageless: stageless(f),
            held: status == Status::Running && run.is_some_and(|r| r.waiting),
        }
    };
    fn sorted<'a>(it: impl Iterator<Item = &'a Feature>) -> Vec<&'a Feature> {
        let mut v: Vec<&Feature> = it.collect();
        v.sort_by(|a, b| board_order(a, b));
        v
    }
    let mut out = vec![Lane {
        kind: LaneKind::Backlog,
        name: "Backlog".into(),
        rule: String::new(),
        agent: String::new(),
        agent_profile_id: None,
        cards: sorted(board.backlog()).into_iter().map(|f| card(f, "")).collect(),
    }];
    for stage in &board.pipeline.stages {
        let agent_id = stage.default_agent_profile_id.clone();
        let agent = agent_id.as_deref().and_then(|id| names.get(id).copied());
        let manual = stage.advance_rule() == AdvanceRule::Manual;
        out.push(Lane {
            kind: LaneKind::Stage(stage.id.clone()),
            name: stage.name.clone(),
            rule: if manual { REVIEW_RULE } else { AUTO_RULE }.into(),
            agent: agent.unwrap_or(NO_AGENT).into(),
            agent_profile_id: agent.and(agent_id),
            cards: sorted(board.in_stage(&stage.id)).into_iter().map(|f| card(f, agent.unwrap_or(""))).collect(),
        });
    }
    out.push(Lane {
        kind: LaneKind::Completed,
        name: "Completed".into(),
        rule: String::new(),
        agent: String::new(),
        agent_profile_id: None,
        cards: sorted(board.completed()).into_iter().map(|f| card(f, "")).collect(),
    });
    out
}

#[derive(Clone, Debug, PartialEq)]
pub enum Entry {
    /// A person's message, and when it was recorded (`Said`).
    User(String, Said),
    Agent(String, Said),
    System(String),
    Tools(Vec<ToolCall>),
    ThreadTodos(Vec<bento_client::ThreadTodo>),
    Failed(String),
    /// Files the run saved, drawn as the files themselves (`media::strip`).
    Media(Vec<bento_client::MediaFile>),
    /// The boot's status line in plain words (`step_label`). Only ever the last entry: the next
    /// step replaces it, and anything else takes it away.
    Step(String),
}

/// A boot step as a status line says it: getting ready, then working, then thinking.
pub fn step_label(text: &str) -> &'static str {
    match text.trim() {
        "Agent started." => "Thinking…",
        "Starting agent." => "Working…",
        _ => "Starting…",
    }
}

/// Seconds since the epoch a message was recorded at, when the server said.
pub type Said = Option<i64>;

impl Entry {
    /// When a message was said. Only messages carry it: a day divider stands before one.
    pub fn said(&self) -> Said {
        match self {
            Entry::User(_, at) | Entry::Agent(_, at) => *at,
            _ => None,
        }
    }

    /// The status line still showing at the end of a run's entries.
    pub fn trailing_step(entries: &[Entry]) -> Option<&str> {
        match entries.last() {
            Some(Entry::Step(words)) => Some(words),
            _ => None,
        }
    }
}

/// A run's events as entries: tool calls that follow one another fold into one line.
/// Bookkeeping an older server wrote into the transcript that a person has no use for.
const HIDDEN_SYSTEM_LINES: [&str; 1] = ["The coordinator started a fresh session. It was given the recent conversation and the open threads."];

#[cfg(test)]
fn push_event(entries: &mut Vec<Entry>, event: &AgentEvent) {
    push_recorded(entries, event, None);
}

/// [`push_event`] for an event the server recorded at `at` (its `recordedAt`).
pub fn push_recorded(entries: &mut Vec<Entry>, event: &AgentEvent, at: Option<&str>) {
    if let AgentEvent::Step(text) = event {
        if let Some(Entry::Step(_)) = entries.last() {
            entries.pop();
        }
        entries.push(Entry::Step(step_label(text).to_owned()));
        return;
    }
    // Only something the run said takes the status line away; an init or a quiet result does not.
    let said = match event {
        AgentEvent::Message { role: MessageRole::System, text } => !text.trim().is_empty() && !HIDDEN_SYSTEM_LINES.contains(&text.trim()),
        AgentEvent::Message { text, .. } => !text.trim().is_empty(),
        AgentEvent::Tool { .. } | AgentEvent::Media { .. } | AgentEvent::ThreadTodos(_) => true,
        AgentEvent::Result { ok: false, error: Some(e), interrupted: false, .. } => !e.trim().is_empty(),
        _ => false,
    };
    if said && matches!(entries.last(), Some(Entry::Step(_))) {
        entries.pop();
    }
    push_line(entries, event, at.and_then(crate::pages::sessions::unix_of));
}

fn push_line(entries: &mut Vec<Entry>, event: &AgentEvent, said: Said) {
    match event {
        AgentEvent::Message { role: MessageRole::System, text } if HIDDEN_SYSTEM_LINES.contains(&text.trim()) => {}
        AgentEvent::Message { role, text } if !text.trim().is_empty() => entries.push(match role {
            MessageRole::User => Entry::User(text.clone(), said),
            MessageRole::Assistant => Entry::Agent(text.clone(), said),
            _ => Entry::System(text.clone()),
        }),
        AgentEvent::Media { files, .. } => entries.push(Entry::Media(files.clone())),
        AgentEvent::ThreadTodos(items) => {
            // Keep the checklist where it first appeared instead of adding a line per update.
            let current = entries.iter_mut().rev().take_while(|e| !matches!(e, Entry::User(..))).find_map(|e| match e {
                Entry::ThreadTodos(current) => Some(current),
                _ => None,
            });
            if let Some(current) = current {
                current.clone_from(items);
            } else {
                entries.push(Entry::ThreadTodos(items.clone()));
            }
        }
        AgentEvent::Tool { name, phase, detail, raw } => {
            let call = tools::activity(name, *phase == ToolPhase::End, detail.as_ref(), raw.as_ref());
            // An end, or a start repeated by a resumed stream, lands on the call it names.
            let earlier = call.id.as_ref().and_then(|id| {
                entries.iter_mut().rev().find_map(|e| match e {
                    Entry::Tools(calls) => calls.iter_mut().find(|c| c.id.as_ref() == Some(id)),
                    _ => None,
                })
            });
            if let Some(known) = earlier {
                tools::merge(known, call);
            } else if let Some(Entry::Tools(calls)) = entries.last_mut() {
                calls.push(call);
            } else {
                entries.push(Entry::Tools(vec![call]));
            }
        }
        AgentEvent::Result { ok: false, error: Some(e), interrupted: false, .. } if !e.trim().is_empty() => {
            entries.push(Entry::Failed(e.clone()))
        }
        _ => {}
    }
}

/// Writes a streamed fragment into the draft at `offset`, which the server counts in UTF-16 units.
pub fn splice_draft(draft: &mut String, offset: u64, text: &str) {
    let mut units = 0;
    let mut at = draft.len();
    for (i, c) in draft.char_indices() {
        if units >= offset {
            at = i;
            break;
        }
        units += c.len_utf16() as u64;
    }
    if units == offset {
        draft.truncate(at);
        draft.push_str(text);
    }
}

/// "Bash, Read ×3, Edit": names in first-use order with repeat counts.
pub fn tools_line(calls: &[ToolCall]) -> String {
    let mut seen: Vec<(&str, usize)> = Vec::new();
    for n in calls.iter().map(|c| c.name.as_str()) {
        match seen.iter_mut().find(|(s, _)| *s == n) {
            Some((_, c)) => *c += 1,
            None => seen.push((n, 1)),
        }
    }
    seen.iter().map(|(n, c)| if *c > 1 { format!("{n} ×{c}") } else { (*n).to_owned() }).collect::<Vec<_>>().join(", ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use bento_client::{Pipeline, Stage};

    #[test]
    fn a_draft_fragment_lands_at_its_utf16_offset() {
        let mut draft = String::new();
        for (offset, text) in [(0, "é"), (1, "😀"), (3, "a"), (9, "lost"), (2, "torn"), (1, "b")] {
            splice_draft(&mut draft, offset, text);
        }
        assert_eq!(draft, "éb");
    }

    fn feature(id: &str, status: &str, stage: Option<&str>, pos: &str) -> Feature {
        serde_json::from_value(serde_json::json!({"id": id, "projectId": "p", "title": id, "status": status, "currentStageId": stage, "boardPosition": pos})).unwrap()
    }

    fn stage(id: &str, gate: &str, agent: Option<&str>) -> Stage {
        serde_json::from_value(serde_json::json!({"id": id, "pipelineId": "pl", "position": 0, "name": id, "gateType": gate, "defaultAgentProfileId": agent})).unwrap()
    }

    fn run(status: RunStatus, output: Option<&str>) -> CardRun {
        CardRun { run_id: Some("r".into()), status, cost_usd: None, output: output.map(Into::into), waiting: false }
    }

    #[test]
    fn todo_snapshots_replace_the_checklist_in_place_until_the_next_message() {
        let todo = |done| {
            AgentEvent::from_value(serde_json::json!({
                "type": "thread_todos", "items": [{"text": "Verify the change", "done": done}]
            }))
        };
        let AgentEvent::ThreadTodos(done) = todo(true) else { panic!("expected a decoded checklist") };
        let mut entries = Vec::new();
        push_event(&mut entries, &todo(false));
        push_event(&mut entries, &AgentEvent::Message { role: MessageRole::Assistant, text: "Verified it.".into() });
        push_event(&mut entries, &todo(true));
        assert_eq!(entries, vec![Entry::ThreadTodos(done.clone()), Entry::Agent("Verified it.".into(), None)]);

        push_event(&mut entries, &AgentEvent::Message { role: MessageRole::User, text: "Do something else.".into() });
        push_event(&mut entries, &todo(false));
        assert_eq!(entries[0], Entry::ThreadTodos(done));
        assert!(matches!(&entries[3], Entry::ThreadTodos(items) if !items[0].done));
    }

    #[test]
    fn status_prefers_an_active_run_then_the_gate() {
        assert_eq!(status(FeatureStatus::Gated, Some(&run(RunStatus::Running, None))), Status::Running);
        assert_eq!(status(FeatureStatus::Active, Some(&run(RunStatus::Queued, None))), Status::Running);
        assert_eq!(status(FeatureStatus::Gated, Some(&run(RunStatus::Failed, None))), Status::Gated);
        assert_eq!(status(FeatureStatus::Active, Some(&run(RunStatus::Failed, None))), Status::Failed);
        assert_eq!(status(FeatureStatus::Active, Some(&run(RunStatus::Succeeded, None))), Status::Succeeded);
        assert_eq!(status(FeatureStatus::Done, None), Status::Succeeded);
        assert_eq!(status(FeatureStatus::Active, Some(&run(RunStatus::Cancelled, None))), Status::Idle);
        assert_eq!(status(FeatureStatus::Backlog, None), Status::Idle);
    }

    #[test]
    fn only_a_session_waiting_in_the_backlog_is_stageless() {
        let with = |standalone: bool, status: &str, stage: Option<&str>| -> Feature {
            serde_json::from_value(serde_json::json!({"id": "f", "projectId": "p", "title": "f", "status": status, "currentStageId": stage, "standalone": standalone})).unwrap()
        };
        assert!(stageless(&with(true, "active", None)));
        assert!(stageless(&with(true, "backlog", None)));
        // Moved into a stage, it is in the pipeline like any card.
        assert!(!stageless(&with(true, "active", Some("s1"))));
        // A finished session sits in Completed, which says where it is.
        assert!(!stageless(&with(true, "done", None)));
        // An ordinary backlog card is waiting for the pipeline, not working outside it.
        assert!(!stageless(&with(false, "backlog", None)));
    }

    #[test]
    fn lanes_follow_the_pipeline_between_backlog_and_completed() {
        let board = Board {
            pipeline: Pipeline { id: "pl".into(), name: "Default".into(), stages: vec![stage("s1", "manual", Some("a1")), stage("s2", "auto", None), stage("s3", "auto", Some("gone"))] },
            features: vec![
                feature("b2", "backlog", None, "10"),
                feature("b1", "backlog", None, "9"),
                feature("w", "active", Some("s1"), "0"),
                feature("g", "gated", Some("s1"), "1"),
                feature("d", "done", Some("s2"), "0"),
            ],
            runs: HashMap::from([("w".to_owned(), run(RunStatus::Running, Some("Editing a.ts")))]),
        };
        let profiles: Vec<AgentProfile> = serde_json::from_value(serde_json::json!([{"id": "a1", "name": "Engineer", "cli": "fake", "model": "m"}])).unwrap();
        let lanes = lanes(&board, &profiles);
        let names: Vec<&str> = lanes.iter().map(|l| l.name.as_str()).collect();
        assert_eq!(names, ["Backlog", "s1", "s2", "s3", "Completed"]);
        assert_eq!(lanes[0].cards.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(), ["b1", "b2"]);
        assert_eq!((lanes[1].rule.as_str(), lanes[1].agent.as_str()), (REVIEW_RULE, "Engineer"));
        assert_eq!(lanes[1].agent_profile_id.as_deref(), Some("a1"));
        assert_eq!((lanes[2].rule.as_str(), lanes[2].agent.as_str()), (AUTO_RULE, NO_AGENT));
        // A profile that no longer exists reads as no agent, and cannot be started.
        assert_eq!((lanes[3].agent.as_str(), lanes[3].agent_profile_id.as_deref()), (NO_AGENT, None));
        let w = &lanes[1].cards[0];
        assert_eq!((w.status, w.note.as_str(), w.agent.as_str()), (Status::Running, "Editing a.ts", "Engineer"));
        assert_eq!(lanes[1].cards[1].status, Status::Gated);
        assert!(lanes[1].cards[1].agent.is_empty());
        assert_eq!(lanes[4].cards[0].status, Status::Succeeded);
        assert_eq!(lanes[0].rule, "");
    }

    #[test]
    fn boot_steps_are_one_status_line_until_the_run_says_something() {
        let step = |t: &str| AgentEvent::Step(t.into());
        let mut entries = Vec::new();
        for e in [step("Starting sandbox."), step("Installing tools.")] {
            push_event(&mut entries, &e);
        }
        assert_eq!(entries, [Entry::Step("Starting…".into())]);
        push_event(&mut entries, &AgentEvent::Message { role: MessageRole::System, text: "pi does not support remote MCP servers yet.".into() });
        for e in [step("Starting agent."), step("Agent started."), AgentEvent::Init { session_id: None, model: None }] {
            push_event(&mut entries, &e);
        }
        assert_eq!(Entry::trailing_step(&entries), Some("Thinking…"), "an init is not the agent saying anything");
        push_event(&mut entries, &AgentEvent::Message { role: MessageRole::Assistant, text: "On it.".into() });
        assert_eq!(entries, [Entry::System("pi does not support remote MCP servers yet.".into()), Entry::Agent("On it.".into(), None)]);
    }

    #[test]
    fn a_message_keeps_when_it_was_recorded() {
        let mut entries = Vec::new();
        let said = AgentEvent::Message { role: MessageRole::User, text: "hi".into() };
        push_recorded(&mut entries, &said, Some("2026-12-18T11:32:00.000Z"));
        push_recorded(&mut entries, &AgentEvent::Message { role: MessageRole::Assistant, text: "Hello.".into() }, None);
        assert_eq!(entries, [Entry::User("hi".into(), Some(1_797_593_520)), Entry::Agent("Hello.".into(), None)]);
        assert_eq!(entries[0].said(), Some(1_797_593_520));
    }

    #[test]
    fn events_fold_tool_runs_and_keep_failures() {
        let mut entries = Vec::new();
        let named = ToolCall::named;
        let tool = |n: &str, phase| AgentEvent::Tool { name: n.into(), phase, detail: None, raw: None };
        for e in [
            AgentEvent::Message { role: MessageRole::User, text: "do it".into() },
            AgentEvent::Init { session_id: None, model: None },
            tool("Bash", ToolPhase::Start),
            tool("Bash", ToolPhase::End),
            tool("Read", ToolPhase::Start),
            tool("Read", ToolPhase::Start),
            AgentEvent::Message { role: MessageRole::Assistant, text: "Done.".into() },
            AgentEvent::Message { role: MessageRole::Assistant, text: "  ".into() },
            tool("Edit", ToolPhase::Start),
            AgentEvent::Result { ok: false, session_id: None, cost_usd: None, input_tokens: None, output_tokens: None, num_turns: None, error: Some("boom".into()), interrupted: false },
            AgentEvent::Result { ok: false, session_id: None, cost_usd: None, input_tokens: None, output_tokens: None, num_turns: None, error: Some("stopped".into()), interrupted: true },
        ] {
            push_event(&mut entries, &e);
        }
        assert_eq!(
            entries,
            [
                Entry::User("do it".into(), None),
                Entry::Tools(vec![named("Bash"), ToolCall { done: true, ..named("Bash") }, named("Read"), named("Read")]),
                Entry::Agent("Done.".into(), None),
                Entry::Tools(vec![named("Edit")]),
                Entry::Failed("boom".into()),
            ]
        );
        assert_eq!(tools_line(&["Bash", "Read", "Read", "Bash"].map(named)), "Bash ×2, Read ×2");
    }
}
