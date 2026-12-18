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
    /// The machine the card lives on; None for this Mac. Every action on it goes there.
    pub machine: Option<String>,
    /// Where the card moved; this one is only a pointer.
    pub moved_to: Option<String>,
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
    /// A stage only another machine's pipeline has; None for this Mac's lanes.
    pub machine: Option<String>,
}

impl Lane {
    pub fn key(&self) -> String {
        if let (Some(m), LaneKind::Stage(id)) = (&self.machine, &self.kind) {
            return format!("machine-{m}-stage-{id}");
        }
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
            note: match &f.moved_to {
                Some(place) => format!("Moved to {place}."),
                None => run.and_then(|r| r.output.clone()).unwrap_or_default(),
            },
            agent: if status == Status::Running { lane_agent.to_owned() } else { String::new() },
            status,
            run_id: run.and_then(|r| r.run_id.clone()),
            run_status: run.map(|r| r.status),
            pr: f.pr_number.map(|n| (n, f.pr_url.clone())),
            stageless: stageless(f),
            machine: None,
            moved_to: f.moved_to.clone(),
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
        machine: None,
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
            machine: None,
        });
    }
    out.push(Lane {
        kind: LaneKind::Completed,
        name: "Completed".into(),
        rule: String::new(),
        agent: String::new(),
        agent_profile_id: None,
        cards: sorted(board.completed()).into_iter().map(|f| card(f, "")).collect(),
        machine: None,
    });
    out
}

/// Another machine's lanes folded into this Mac's. Backlog and Completed go
/// into theirs and a stage into this Mac's stage of the same name; a stage
/// this Mac has no lane for keeps a lane of its own, marked with the machine,
/// before Completed, so no card is filed under a stage it is not in.
pub fn merge(lanes: &mut Vec<Lane>, machine: &str, theirs: Vec<Lane>) {
    let same = |a: &str, b: &str| a.trim().eq_ignore_ascii_case(b.trim());
    for mut lane in theirs {
        for c in &mut lane.cards {
            c.machine = Some(machine.to_owned());
        }
        let home = lanes.iter_mut().find(|l| {
            l.machine.is_none()
                && match (&l.kind, &lane.kind) {
                    (LaneKind::Backlog, LaneKind::Backlog) | (LaneKind::Completed, LaneKind::Completed) => true,
                    (LaneKind::Stage(_), LaneKind::Stage(_)) => same(&l.name, &lane.name),
                    _ => false,
                }
        });
        match home {
            Some(home) => home.cards.extend(lane.cards),
            None if lane.cards.is_empty() => {}
            None => {
                lane.machine = Some(machine.to_owned());
                let at = lanes.iter().position(|l| l.kind == LaneKind::Completed).unwrap_or(lanes.len());
                lanes.insert(at, lane);
            }
        }
    }
}

/// A card that moved leaves a pointer on its old machine. Once the card itself
/// is on the board from its new machine, it is drawn where the pointer was,
/// and the pointer is not drawn at all.
pub fn drop_pointers(lanes: &mut [Lane]) {
    let live: std::collections::HashSet<String> = lanes.iter().flat_map(|l| &l.cards).filter(|c| c.moved_to.is_none()).map(|c| c.id.clone()).collect();
    for lane in lanes.iter_mut() {
        let mut out: Vec<Card> = Vec::with_capacity(lane.cards.len());
        let cards = std::mem::take(&mut lane.cards);
        let mut twins: HashMap<String, Card> = cards.iter().filter(|c| c.moved_to.is_none()).map(|c| (c.id.clone(), c.clone())).collect();
        for c in &cards {
            if c.moved_to.is_some() {
                if let Some(twin) = twins.remove(&c.id) {
                    out.push(twin);
                } else if !live.contains(&c.id) {
                    out.push(c.clone());
                }
            } else if twins.remove(&c.id).is_some() {
                out.push(c.clone());
            }
        }
        lane.cards = out;
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Entry {
    User(String),
    Agent(String),
    System(String),
    Tools(Vec<ToolCall>),
    Failed(String),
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

impl Entry {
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

pub fn push_event(entries: &mut Vec<Entry>, event: &AgentEvent) {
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
        AgentEvent::Tool { .. } => true,
        AgentEvent::Result { ok: false, error: Some(e), interrupted: false, .. } => !e.trim().is_empty(),
        _ => false,
    };
    if said && matches!(entries.last(), Some(Entry::Step(_))) {
        entries.pop();
    }
    push_line(entries, event);
}

fn push_line(entries: &mut Vec<Entry>, event: &AgentEvent) {
    match event {
        AgentEvent::Message { role: MessageRole::System, text } if HIDDEN_SYSTEM_LINES.contains(&text.trim()) => {}
        AgentEvent::Message { role, text } if !text.trim().is_empty() => entries.push(match role {
            MessageRole::User => Entry::User(text.clone()),
            MessageRole::Assistant => Entry::Agent(text.clone()),
            _ => Entry::System(text.clone()),
        }),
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
        assert_eq!(entries, [Entry::System("pi does not support remote MCP servers yet.".into()), Entry::Agent("On it.".into())]);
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
                Entry::User("do it".into()),
                Entry::Tools(vec![named("Bash"), ToolCall { done: true, ..named("Bash") }, named("Read"), named("Read")]),
                Entry::Agent("Done.".into()),
                Entry::Tools(vec![named("Edit")]),
                Entry::Failed("boom".into()),
            ]
        );
        assert_eq!(tools_line(&["Bash", "Read", "Read", "Bash"].map(named)), "Bash ×2, Read ×2");
    }
}
