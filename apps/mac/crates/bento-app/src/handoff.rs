//! Moving a card or session to another machine, and back. The machines never
//! talk to each other: this app reads the source's plan, asks the destination
//! whether it can take the card, then streams the source's export into the
//! destination's import and tells the source the move is done. The card keeps
//! its id everywhere, so the row in a list stays where it was with another mark.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use bento_client::{CANCELLED, Client, HandoffCheck, HandoffImported, HandoffPlan, HandoffRequest, RelayPhase, new_handoff_id, relay_handoff};

use crate::data::{self, Msg as AppMsg, err};
use crate::machines::Status;
use crate::placement;
use crate::state::{Screen, State};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    Saving,
    Sending(u64),
    SettingUp,
    HandingOver,
}

impl Step {
    /// Until the destination has the whole archive, a cancel undoes everything.
    pub fn cancellable(self) -> bool {
        matches!(self, Step::Saving | Step::Sending(_))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    /// Reading the plan and the destination's answer, or showing them.
    Choosing,
    /// The agent is mid turn; the move starts when it ends.
    Waiting { stopping: bool },
    Moving(Step),
    Cancelling,
    Failed(String),
    /// The destination has the card; the source has not been told yet.
    Unfinished(String),
}

pub struct Sheet {
    pub feature: String,
    pub title: String,
    /// Where the card is now; None is this Mac.
    pub from: Option<String>,
    /// Where it goes. None until one is picked; Some(None) is this Mac.
    pub to: Option<Option<String>>,
    pub picker_open: bool,
    pub plan: Option<Result<HandoffPlan, String>>,
    pub check: Option<Result<HandoffCheck, String>>,
    pub phase: Phase,
    /// Kept across retries, so a retry finishes the same move rather than starting a second.
    pub handoff_id: String,
    /// The destination's answer, once it has the card.
    landed: Option<HandoffImported>,
    cancel: Arc<AtomicBool>,
    generation: u64,
}

pub enum Msg {
    Plan { generation: u64, result: Box<Result<HandoffPlan, String>> },
    Check { generation: u64, result: Result<HandoffCheck, String> },
    Step { generation: u64, step: Step },
    Working { generation: u64 },
    TurnEnded { generation: u64 },
    Stopped { generation: u64, result: Result<(), String> },
    Finished { generation: u64, result: Result<HandoffImported, String> },
    Unfinished { generation: u64, imported: HandoffImported, why: String },
}

impl From<Msg> for AppMsg {
    fn from(m: Msg) -> AppMsg {
        AppMsg::Handoff(m)
    }
}

/// A place in words: a machine's name, or "this Mac".
pub fn place_name(s: &State, place: Option<&str>) -> String {
    match place {
        Some(m) => s.machines.name(m).to_owned(),
        None => "this Mac".to_owned(),
    }
}

/// What the pointer left on another machine calls this Mac.
fn this_mac_label() -> String {
    let out = if cfg!(target_os = "macos") {
        std::process::Command::new("scutil").args(["--get", "ComputerName"]).output().ok()
    } else {
        std::process::Command::new("hostname").output().ok()
    };
    let name = out.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned()).unwrap_or_default();
    if name.is_empty() { "a Mac".into() } else { name }
}

/// Places the card can go from `from`, with why each cannot take it.
pub fn destinations(s: &State, from: Option<&str>) -> Vec<(Option<String>, String, Option<String>)> {
    let mut out = Vec::new();
    if from.is_some() {
        out.push((None, "This Mac".to_owned(), None));
    }
    for m in s.machines.list.iter().filter(|m| Some(m.id.as_str()) != from) {
        let status = s.machines.status_of(&m.id);
        let why = match status {
            Status::Connected => None,
            other => Some(other.sentence()),
        };
        out.push((Some(m.id.clone()), m.name.clone(), why));
    }
    out
}

fn sheet(s: &mut State) -> Option<&mut Sheet> {
    s.moving.as_mut()
}

/// Opens the sheet for a card on `from`. Machines must be in play.
pub fn open(s: &mut State, from: Option<&str>, feature: &str, title: &str) {
    if !placement::active(s) {
        return;
    }
    let to = destinations(s, from).into_iter().find(|d| d.2.is_none()).map(|d| d.0);
    s.moving = Some(Sheet {
        feature: feature.to_owned(),
        title: title.to_owned(),
        from: from.map(str::to_owned),
        to,
        picker_open: false,
        plan: None,
        check: None,
        phase: Phase::Choosing,
        handoff_id: new_handoff_id(),
        landed: None,
        cancel: Arc::new(AtomicBool::new(false)),
        generation: next_generation(s),
    });
    load_plan(s);
}

fn next_generation(s: &State) -> u64 {
    s.moving.as_ref().map_or(1, |m| m.generation + 1)
}

pub fn close(s: &mut State) {
    let Some(m) = s.moving.as_ref() else { return };
    if matches!(m.phase, Phase::Moving(step) if !step.cancellable()) || m.phase == Phase::Cancelling {
        return;
    }
    if matches!(m.phase, Phase::Moving(_)) {
        return cancel(s);
    }
    m.cancel.store(true, Ordering::Relaxed);
    s.moving = None;
}

pub fn pick(s: &mut State, to: Option<String>) {
    let Some(m) = sheet(s) else { return };
    m.picker_open = false;
    if m.to.as_ref() == Some(&to) {
        return;
    }
    m.to = Some(to);
    m.check = None;
    m.phase = Phase::Choosing;
    run_check(s);
}

fn load_plan(s: &mut State) {
    let Some(m) = s.moving.as_ref() else { return };
    let (generation, feature) = (m.generation, m.feature.clone());
    let client = placement::client_for(s, m.from.as_deref());
    if !s.conn.spawn_on(client, move |c| Msg::Plan { generation, result: Box::new(c.handoff_plan(&feature).map_err(err)) }) {
        let name = place_name(s, s.moving.as_ref().and_then(|m| m.from.as_deref()));
        if let Some(m) = sheet(s) {
            m.plan = Some(Err(format!("Bento cannot reach {name} right now.")));
        }
    }
}

fn run_check(s: &mut State) {
    let Some(m) = s.moving.as_ref() else { return };
    let (Some(Ok(plan)), Some(to)) = (&m.plan, &m.to) else { return };
    let (generation, plan, to) = (m.generation, plan.clone(), to.clone());
    let (source, destination) = (place_name(s, m.from.as_deref()), place_name(s, to.as_deref()));
    let client = placement::client_for(s, to.as_deref());
    if !s.conn.spawn_on(client, move |c| Msg::Check { generation, result: c.check_handoff(&plan, &source, &destination).map_err(err) }) {
        let name = place_name(s, to.as_deref());
        if let Some(m) = sheet(s) {
            m.check = Some(Err(format!("Bento cannot reach {name} right now.")));
        }
    }
}

/// The move can start: the plan has no refusal and the destination said yes.
pub fn ready(m: &Sheet) -> bool {
    matches!(&m.plan, Some(Ok(p)) if p.refusal.is_none()) && matches!(&m.check, Some(Ok(c)) if c.ok && !c.already_here) && m.phase == Phase::Choosing
}

pub fn confirm(s: &mut State) {
    let Some(m) = s.moving.as_ref() else { return };
    if !(ready(m) || matches!(m.phase, Phase::Waiting { .. })) {
        return;
    }
    let (Some(Ok(check)), Some(to)) = (&m.check, &m.to) else { return };
    let (from_client, to_client) = (placement::client_for(s, m.from.as_deref()), placement::client_for(s, to.as_deref()));
    let (Some(from_client), Some(to_client)) = (from_client, to_client) else {
        let name = place_name(s, to.as_deref());
        if let Some(m) = sheet(s) {
            m.phase = Phase::Failed(format!("Bento cannot reach {name} right now."));
        }
        return;
    };
    let destination = match to.as_deref() {
        Some(machine) => s.machines.name(machine).to_owned(),
        None => this_mac_label(),
    };
    let request = HandoffRequest { handoff_id: m.handoff_id.clone(), destination, full_bundle: check.full_bundle.clone() };
    let (generation, feature, bus) = (m.generation, m.feature.clone(), s.conn.bus.clone());
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(m) = sheet(s) {
        m.cancel = cancel.clone();
        m.phase = Phase::Moving(Step::Saving);
    }
    std::thread::spawn(move || {
        let step = |step: Step| bus.send(Msg::Step { generation, step });
        match move_card(&from_client, &to_client, &feature, &request, &cancel, step) {
            Err(Failure::Working) => bus.send(Msg::Working { generation }),
            Err(Failure::Unfinished(imported, why)) => bus.send(Msg::Unfinished { generation, imported, why }),
            result => bus.send(Msg::Finished { generation, result: result.map_err(|f| f.to_string()) }),
        }
    });
}

#[derive(Debug)]
pub enum Failure {
    /// The agent is mid turn; nothing was locked.
    Working,
    Failed(String),
    /// The destination took the card and the source could not be told.
    Unfinished(HandoffImported, String),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::Working => f.write_str("The agent is in the middle of a turn."),
            Failure::Failed(why) | Failure::Unfinished(_, why) => f.write_str(why),
        }
    }
}

/// The whole move between two servers: export into import, then complete on
/// the source. Any failure before the destination has the card lifts the
/// source's lock, so the card is usable where it was.
pub fn move_card(from: &Client, to: &Client, feature: &str, request: &HandoffRequest, cancel: &AtomicBool, mut step: impl FnMut(Step)) -> Result<HandoffImported, Failure> {
    let relayed = relay_handoff(
        from,
        to,
        feature,
        request,
        |phase| {
            step(match phase {
                RelayPhase::Saving => Step::Saving,
                RelayPhase::Sending(n) => Step::Sending(n),
                RelayPhase::SettingUp => Step::SettingUp,
            })
        },
        cancel,
    );
    let imported = match relayed {
        Ok(imported) => imported,
        Err(e) if e.code() == Some("AGENT_WORKING") => return Err(Failure::Working),
        Err(e) => {
            let _ = from.cancel_handoff(feature, &request.handoff_id);
            if cancel.load(Ordering::Relaxed) {
                return Err(Failure::Failed(CANCELLED.into()));
            }
            return Err(Failure::Failed(err(e)));
        }
    };
    step(Step::HandingOver);
    match hand_over(from, feature, request) {
        Ok(()) => Ok(imported),
        Err(HandOver::Stale) => {
            // The copy made a moment ago is behind the card it came from, which stays live.
            let removed = to.delete_feature(&imported.feature_id).is_ok();
            Err(Failure::Failed(stale_words(&request.destination, removed)))
        }
        Err(HandOver::Failed(why)) => Err(Failure::Unfinished(imported, why)),
    }
}

enum HandOver {
    /// The source was used again while the destination set the card up.
    Stale,
    Failed(String),
}

fn hand_over(from: &Client, feature: &str, request: &HandoffRequest) -> Result<(), HandOver> {
    let mut last = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
        match from.complete_handoff(feature, &request.handoff_id, &request.destination) {
            Ok(_) => return Ok(()),
            Err(e) if e.code() == Some("HANDOFF_STALE") => return Err(HandOver::Stale),
            Err(e) => last = err(e),
        }
    }
    Err(HandOver::Failed(last))
}

fn stale_words(destination: &str, removed: bool) -> String {
    let copy = if removed { format!("The copy on {destination} was removed.") } else { format!("A copy is still on {destination}. Delete it there.") };
    format!("The card was used again where it was before the move finished, so it stays there. {copy}")
}

/// Tells the source again, for a move whose card already landed.
fn finish(s: &mut State) {
    let Some(m) = s.moving.as_ref() else { return };
    let (Some(imported), Some(to)) = (m.landed.clone(), m.to.clone()) else { return };
    let Some(from_client) = placement::client_for(s, m.from.as_deref()) else {
        let name = place_name(s, m.from.as_deref());
        if let Some(m) = sheet(s) {
            m.phase = Phase::Unfinished(format!("Bento cannot reach {name} right now."));
        }
        return;
    };
    let destination = match to.as_deref() {
        Some(machine) => s.machines.name(machine).to_owned(),
        None => this_mac_label(),
    };
    let request = HandoffRequest { handoff_id: m.handoff_id.clone(), destination, full_bundle: Vec::new() };
    let (generation, feature, bus) = (m.generation, m.feature.clone(), s.conn.bus.clone());
    if let Some(m) = sheet(s) {
        m.phase = Phase::Moving(Step::HandingOver);
    }
    std::thread::spawn(move || match hand_over(&from_client, &feature, &request) {
        Ok(()) => bus.send(Msg::Finished { generation, result: Ok(imported) }),
        // Left in place: this copy may have been worked on since it landed.
        Err(HandOver::Stale) => bus.send(Msg::Finished { generation, result: Err(stale_words(&request.destination, false)) }),
        Err(HandOver::Failed(why)) => bus.send(Msg::Unfinished { generation, imported, why }),
    });
}

/// Stops the agent's turn, and the move goes ahead once it has stopped.
pub fn stop_and_move(s: &mut State) {
    let Some(m) = sheet(s) else { return };
    if !matches!(m.phase, Phase::Waiting { stopping: false }) {
        return;
    }
    m.phase = Phase::Waiting { stopping: true };
    let (generation, feature) = (m.generation, m.feature.clone());
    let client = placement::client_for(s, s.moving.as_ref().and_then(|m| m.from.as_deref()));
    s.conn.spawn_on(client, move |c| {
        let result = c.get_feature(&feature).map_err(err).and_then(|d| match d.runs.iter().find(|r| r.status.is_active()) {
            Some(run) => c.cancel_run(&run.id).map(|_| ()).map_err(err),
            None => Ok(()),
        });
        Msg::Stopped { generation, result }
    });
}

/// Reads the plan until the agent is no longer mid turn.
fn wait_for_turn(s: &mut State) {
    let Some(m) = s.moving.as_ref() else { return };
    let (generation, feature, cancel, bus) = (m.generation, m.feature.clone(), m.cancel.clone(), s.conn.bus.clone());
    let Some(client) = placement::client_for(s, m.from.as_deref()) else { return };
    std::thread::spawn(move || {
        while !cancel.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_secs(2));
            if let Ok(plan) = client.handoff_plan(&feature)
                && !plan.agent_working
            {
                bus.send(Msg::TurnEnded { generation });
                return;
            }
        }
    });
}

pub fn cancel(s: &mut State) {
    let Some(m) = sheet(s) else { return };
    match m.phase {
        Phase::Moving(step) if step.cancellable() => {
            m.cancel.store(true, Ordering::Relaxed);
            m.phase = Phase::Cancelling;
        }
        Phase::Moving(_) | Phase::Cancelling => {}
        _ => {
            m.cancel.store(true, Ordering::Relaxed);
            s.moving = None;
        }
    }
}

pub fn retry(s: &mut State) {
    let Some(m) = sheet(s) else { return };
    if matches!(m.phase, Phase::Unfinished(_)) {
        return finish(s);
    }
    m.phase = Phase::Choosing;
    m.plan = None;
    m.check = None;
    m.generation += 1;
    load_plan(s);
}

pub fn apply(s: &mut State, msg: Msg) {
    let Some(m) = s.moving.as_mut() else { return };
    let generation = match &msg {
        Msg::Plan { generation, .. }
        | Msg::Check { generation, .. }
        | Msg::Step { generation, .. }
        | Msg::Working { generation }
        | Msg::TurnEnded { generation }
        | Msg::Stopped { generation, .. }
        | Msg::Finished { generation, .. }
        | Msg::Unfinished { generation, .. } => *generation,
    };
    if generation != m.generation {
        return;
    }
    match msg {
        Msg::Plan { result, .. } => {
            m.plan = Some(*result);
            run_check(s);
        }
        Msg::Check { result, .. } => m.check = Some(result),
        Msg::Step { step, .. } => {
            if matches!(m.phase, Phase::Moving(_)) {
                m.phase = Phase::Moving(step);
            }
        }
        Msg::Working { .. } => {
            m.phase = Phase::Waiting { stopping: false };
            wait_for_turn(s);
        }
        Msg::TurnEnded { .. } => {
            if matches!(m.phase, Phase::Waiting { .. }) {
                confirm(s);
            }
        }
        Msg::Stopped { result: Ok(()), .. } => {}
        Msg::Stopped { result: Err(why), .. } => {
            m.phase = Phase::Waiting { stopping: false };
            s.toast(format!("Could not stop the agent. {why}"));
        }
        Msg::Finished { result: Ok(imported), .. } => {
            let (from, to, feature) = (m.from.clone(), m.to.clone().flatten(), imported.feature_id.clone());
            let name = place_name(s, to.as_deref());
            s.moving = None;
            follow(s, from.as_deref(), to.as_deref(), &feature);
            s.toast(format!("Moved to {name}."));
        }
        Msg::Unfinished { imported, why, .. } => {
            m.landed = Some(imported);
            m.phase = Phase::Unfinished(why);
        }
        Msg::Finished { result: Err(why), .. } => {
            m.landed = None;
            if why == CANCELLED {
                s.moving = None;
            } else {
                m.phase = Phase::Failed(why);
            }
        }
    }
}

/// The open conversation and the drawer follow the card to its new machine, and every list is read again.
fn follow(s: &mut State, from: Option<&str>, to: Option<&str>, feature: &str) {
    let open_here = s.sessions.open.as_ref().is_some_and(|o| o.feature == feature && o.machine.as_deref() == from);
    if open_here {
        crate::pages::sessions::open_on(s, to, feature);
    }
    if s.selected.as_deref() == Some(feature) && s.selected_machine.as_deref() == from {
        data::select_card_on(s, to, feature);
    }
    crate::machines::refresh_sessions(s);
    if s.screen == Screen::Sessions {
        crate::pages::sessions::enter(s);
    }
    data::refetch_board(s);
    placement::refresh_boards(s);
}

/// Bytes as a person reads them, the way the server's check writes them.
pub fn size_words(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    let b = bytes as f64;
    if b < KB * KB {
        format!("{} KB", (b / KB).round().max(1.0))
    } else if b < KB * KB * KB {
        format!("{:.1} MB", b / (KB * KB))
    } else {
        format!("{:.1} GB", b / (KB * KB * KB))
    }
}

/// For fixture scenes: the sheet for the open session's card, from `from` to `to` (None is this Mac).
pub fn fixture(s: &mut State, from: Option<&str>, to: Option<&str>, phase: Phase, plan: HandoffPlan, check: Option<HandoffCheck>) {
    s.moving = Some(Sheet {
        feature: plan.feature_id.clone(),
        title: plan.title.clone(),
        from: from.map(str::to_owned),
        to: Some(to.map(str::to_owned)),
        picker_open: false,
        plan: Some(Ok(plan)),
        check: check.map(Ok),
        phase,
        handoff_id: "00000000-0000-4000-8000-000000000000".into(),
        landed: None,
        cancel: Arc::new(AtomicBool::new(false)),
        generation: 1,
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_read_plainly() {
        assert_eq!(size_words(512), "1 KB");
        assert_eq!(size_words(41_200), "40 KB");
        assert_eq!(size_words(312 * 1024 * 1024), "312.0 MB");
        assert_eq!(size_words(5 * 1024 * 1024 * 1024 / 2), "2.5 GB");
    }

    #[test]
    fn only_a_move_still_sending_can_be_cancelled() {
        assert!(Step::Saving.cancellable());
        assert!(Step::Sending(10).cancellable());
        assert!(!Step::SettingUp.cancellable());
        assert!(!Step::HandingOver.cancellable());
    }

    fn server(var: &str, token: Option<&str>) -> Option<Client> {
        let url = std::env::var(var).ok()?;
        let c = Client::new(&url).ok()?;
        Some(match token.and_then(|t| std::env::var(t).ok()) {
            Some(t) => c.with_token(t),
            None => c,
        })
    }

    /// Against two real servers: BENTO_HANDOFF_TEST_LOCAL (this Mac's) and
    /// BENTO_HANDOFF_TEST_REMOTE with BENTO_HANDOFF_TEST_TOKEN (`bento serve
    /// --remote`), and BENTO_HANDOFF_TEST_FEATURE, a session on the local one
    /// whose project is on both. Moves it there, sends a message there, and
    /// brings it back.
    #[test]
    fn a_session_moves_to_a_real_machine_and_comes_back() {
        let (Some(local), Some(remote), Ok(feature)) =
            (server("BENTO_HANDOFF_TEST_LOCAL", None), server("BENTO_HANDOFF_TEST_REMOTE", Some("BENTO_HANDOFF_TEST_TOKEN")), std::env::var("BENTO_HANDOFF_TEST_FEATURE"))
        else {
            return;
        };
        let go = |from: &Client, to: &Client, label: &str| {
            let plan = from.handoff_plan(&feature).unwrap();
            assert_eq!(plan.refusal, None);
            let check = to.check_handoff(&plan, "this Mac", label).unwrap();
            eprintln!("check: {:#?}", check.items);
            assert!(check.ok, "{check:?}");
            let request = HandoffRequest { handoff_id: new_handoff_id(), destination: label.into(), full_bundle: check.full_bundle.clone() };
            let steps = std::sync::Mutex::new(Vec::new());
            let imported = move_card(from, to, &feature, &request, &AtomicBool::new(false), |s| steps.lock().unwrap().push(s)).unwrap();
            let steps = steps.into_inner().unwrap();
            eprintln!("steps: {steps:?}");
            assert!(steps.contains(&Step::Saving) && steps.contains(&Step::SettingUp) && steps.contains(&Step::HandingOver));
            assert!(!imported.already_here);
            imported
        };
        let there = go(&local, &remote, "devbox");
        let pointer = local.get_feature(&feature).unwrap();
        assert_eq!(pointer.feature.moved_to.as_deref(), Some("devbox"));
        let refused = local.message_feature(&feature, "still here?", &[]).unwrap_err();
        assert_eq!(refused.code(), Some("CARD_MOVED"), "{refused}");
        assert!(remote.list_sessions(&there.project_id).unwrap().sessions.iter().any(|r| r.feature_id == feature && r.moved_to.is_none()));
        remote.message_feature(&feature, "say hello again", &[]).unwrap();
        for _ in 0..120 {
            let d = remote.get_feature(&feature).unwrap();
            if d.runs.first().is_some_and(|r| !r.status.is_active()) && d.runs.len() >= 2 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
        let back = go(&remote, &local, "this Mac");
        assert_eq!(back.feature_id, feature);
        assert_eq!(local.get_feature(&feature).unwrap().feature.moved_to, None);
        assert_eq!(remote.get_feature(&feature).unwrap().feature.moved_to.as_deref(), Some("this Mac"));
    }
}
