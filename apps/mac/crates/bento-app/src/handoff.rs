//! Moving a card, a session or a workstream to another machine, and back. The
//! machines never talk to each other: this app reads the source's plan, asks
//! the destination whether it can take it, then streams the source's export
//! into the destination's import and tells the source the move is done. Ids
//! stay the same everywhere, so a row in a list stays where it was with
//! another mark.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use bento_client::{CANCELLED, CheckStatus, Client, HandoffCheck, HandoffImported, HandoffPlan, HandoffRequest, HandoffSubject, RelayPhase, new_handoff_id, relay_handoff};

use crate::data::{self, Msg as AppMsg, err};
use crate::machines::Status;
use crate::placement;
use crate::state::{Screen, State};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Step {
    /// The destination lacks the project and is cloning it.
    Cloning,
    Saving,
    Sending(u64),
    SettingUp,
    HandingOver,
}

impl Step {
    /// Until the destination has the whole archive, a cancel undoes everything.
    pub fn cancellable(self) -> bool {
        matches!(self, Step::Cloning | Step::Saving | Step::Sending(_))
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

/// A workstream's ids on the machine it moves from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Workstream {
    pub project: String,
    pub session: String,
}

pub struct Sheet {
    /// The card, or a workstream's chat card.
    pub feature: String,
    /// Set when the whole workstream moves.
    pub workstream: Option<Workstream>,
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
    /// What the destination is doing to get the project, while it clones.
    pub cloning: Option<String>,
    /// The destination's answer, once it has the card.
    landed: Option<HandoffImported>,
    cancel: Arc<AtomicBool>,
    generation: u64,
}

pub enum Msg {
    Plan { generation: u64, result: Box<Result<HandoffPlan, String>> },
    Check { generation: u64, result: Result<HandoffCheck, String> },
    Step { generation: u64, step: Step },
    Cloning { generation: u64, words: String },
    Working { generation: u64 },
    TurnEnded { generation: u64 },
    Stopped { generation: u64, result: Result<(), String> },
    Finished { generation: u64, result: Result<HandoffImported, String> },
    Unfinished { generation: u64, imported: HandoffImported, why: String },
    /// A move this app did not see finish was settled in the background.
    Resumed { pending: Pending, result: Result<(), String> },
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

/// A move in flight, kept on disk: if the app goes away after the destination
/// has the card and before the source is told, the next launch settles it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Pending {
    pub handoff_id: String,
    pub feature: String,
    /// A workstream's project and chat on the source.
    pub workstream: Option<(String, String)>,
    pub title: String,
    pub from: Option<String>,
    pub to: Option<String>,
    /// Each side as the other's pointer names it.
    pub source: String,
    pub destination: String,
}

impl Pending {
    fn subject(&self) -> HandoffSubject {
        match &self.workstream {
            Some((project, session)) => HandoffSubject::Workstream { project: project.clone(), session: session.clone() },
            None => HandoffSubject::Card(self.feature.clone()),
        }
    }
}

mod journal {
    use super::Pending;
    use std::collections::HashSet;
    use std::sync::Mutex;

    static LOCK: Mutex<()> = Mutex::new(());
    /// Moves a thread of this app is driving now.
    static DRIVEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);

    fn file() -> std::path::PathBuf {
        crate::data::data_dir().join("mac-app").join("pending-moves.json")
    }

    pub fn load() -> Vec<Pending> {
        std::fs::read_to_string(file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }

    fn save(list: &[Pending]) {
        let path = file();
        if list.is_empty() {
            let _ = std::fs::remove_file(path);
            return;
        }
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(text) = serde_json::to_string_pretty(list) {
            let _ = std::fs::write(path, text);
        }
    }

    pub fn add(p: &Pending) {
        let _held = LOCK.lock();
        let mut list = load();
        list.retain(|x| x.handoff_id != p.handoff_id);
        list.push(p.clone());
        save(&list);
    }

    pub fn remove(handoff_id: &str) {
        let _held = LOCK.lock();
        let mut list = load();
        let before = list.len();
        list.retain(|x| x.handoff_id != handoff_id);
        if list.len() != before {
            save(&list);
        }
    }

    /// False when another thread already drives this move.
    pub fn drive(handoff_id: &str) -> bool {
        DRIVEN.lock().is_ok_and(|mut d| d.get_or_insert_with(HashSet::new).insert(handoff_id.to_owned()))
    }

    pub fn release(handoff_id: &str) {
        if let Ok(mut d) = DRIVEN.lock() {
            d.get_or_insert_with(HashSet::new).remove(handoff_id);
        }
    }
}

/// What became of a move found in the journal.
#[derive(Debug, PartialEq)]
enum Settled {
    /// The source was told; the move is done.
    Finished,
    /// The destination never had it, so the source keeps it.
    Undone,
    /// Both sides were used: the source keeps it, and the words say what became of the copy.
    Stale(String),
    /// A machine did not answer; ask again later.
    Later,
}

fn settle(from: &Client, to: &Client, p: &Pending) -> Settled {
    let subject = p.subject();
    let request = HandoffRequest { handoff_id: p.handoff_id.clone(), destination: p.destination.clone(), full_bundle: Vec::new() };
    match to.handoff_arrived(&subject, &p.handoff_id) {
        Err(_) => Settled::Later,
        Ok(false) => match from.cancel_handoff(&subject, &p.handoff_id) {
            Err(e) if e.status().is_none() => Settled::Later,
            _ => Settled::Undone,
        },
        Ok(true) => match hand_over(from, &subject, &request) {
            Ok(()) => Settled::Finished,
            Err(HandOver::Stale) => {
                // A card's copy is left: it may have been worked on since it landed.
                let removed = p.workstream.is_some() && to.discard_workstream(&p.workstream.as_ref().unwrap().1, &p.handoff_id, &p.source).is_ok();
                Settled::Stale(stale_words(&subject, &p.destination, removed))
            }
            Err(HandOver::Failed(_)) => Settled::Later,
        },
    }
}

/// Settles every journaled move whose two machines answer. Called as machines connect.
pub fn resume(s: &mut State) {
    for p in journal::load() {
        let known = |m: &Option<String>| m.as_ref().is_none_or(|id| s.machines.list.iter().any(|x| &x.id == id));
        if !known(&p.from) || !known(&p.to) {
            journal::remove(&p.handoff_id);
            continue;
        }
        let (Some(from), Some(to)) = (placement::client_for(s, p.from.as_deref()), placement::client_for(s, p.to.as_deref())) else { continue };
        if !journal::drive(&p.handoff_id) {
            continue;
        }
        let bus = s.conn.bus.clone();
        std::thread::spawn(move || {
            let settled = settle(&from, &to, &p);
            journal::release(&p.handoff_id);
            if settled == Settled::Later {
                return;
            }
            journal::remove(&p.handoff_id);
            match settled {
                Settled::Finished => bus.send(Msg::Resumed { pending: p, result: Ok(()) }),
                Settled::Stale(why) => bus.send(Msg::Resumed { pending: p, result: Err(why) }),
                Settled::Undone | Settled::Later => {}
            }
        });
    }
}

fn sheet(s: &mut State) -> Option<&mut Sheet> {
    s.moving.as_mut()
}

impl Sheet {
    pub fn subject(&self) -> HandoffSubject {
        match &self.workstream {
            Some(w) => HandoffSubject::Workstream { project: w.project.clone(), session: w.session.clone() },
            None => HandoffSubject::Card(self.feature.clone()),
        }
    }
}

/// Opens the sheet for a card on `from`. Machines must be in play.
pub fn open(s: &mut State, from: Option<&str>, feature: &str, title: &str) {
    open_sheet(s, from, feature, None, title);
}

/// Opens the sheet for a workstream on `from`: `project` and `session` are that machine's ids, `feature` its chat's card.
pub fn open_workstream(s: &mut State, from: Option<&str>, project: &str, session: &str, feature: &str, title: &str) {
    let workstream = Workstream { project: project.to_owned(), session: session.to_owned() };
    open_sheet(s, from, feature, Some(workstream), title);
}

fn open_sheet(s: &mut State, from: Option<&str>, feature: &str, workstream: Option<Workstream>, title: &str) {
    if !placement::active(s) {
        return;
    }
    let to = destinations(s, from).into_iter().find(|d| d.2.is_none()).map(|d| d.0);
    s.moving = Some(Sheet {
        feature: feature.to_owned(),
        workstream,
        title: title.to_owned(),
        from: from.map(str::to_owned),
        to,
        picker_open: false,
        plan: None,
        check: None,
        phase: Phase::Choosing,
        handoff_id: new_handoff_id(),
        cloning: None,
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
    let (generation, subject) = (m.generation, m.subject());
    let client = placement::client_for(s, m.from.as_deref());
    if !s.conn.spawn_on(client, move |c| Msg::Plan { generation, result: Box::new(c.handoff_plan(&subject).map_err(err)) }) {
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
    let mut request = HandoffRequest { handoff_id: m.handoff_id.clone(), destination, full_bundle: check.full_bundle.clone() };
    let source = label_of(s, m.from.as_deref());
    let clone_first = match (&m.plan, check.project_missing) {
        (Some(Ok(plan)), true) => Some((plan.clone(), place_name(s, m.from.as_deref()), place_name(s, to.as_deref()))),
        _ => None,
    };
    let (generation, subject, bus) = (m.generation, m.subject(), s.conn.bus.clone());
    let pending = Pending {
        handoff_id: m.handoff_id.clone(),
        feature: m.feature.clone(),
        workstream: m.workstream.as_ref().map(|w| (w.project.clone(), w.session.clone())),
        title: m.title.clone(),
        from: m.from.clone(),
        to: to.clone(),
        source: source.clone(),
        destination: request.destination.clone(),
    };
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(m) = sheet(s) {
        m.cancel = cancel.clone();
        m.phase = Phase::Moving(if clone_first.is_some() { Step::Cloning } else { Step::Saving });
    }
    journal::add(&pending);
    journal::drive(&pending.handoff_id);
    std::thread::spawn(move || {
        let step = |step: Step| bus.send(Msg::Step { generation, step });
        // Nothing is locked or sent until the destination has the project.
        let cloned = clone_first.map_or(Ok(None), |(plan, from_name, to_name)| {
            let said = |words: String| bus.send(Msg::Cloning { generation, words });
            clone_project(&from_client, &to_client, &plan, &from_name, &to_name, &cancel, &said).map(Some)
        });
        let result = match cloned {
            Ok(full_bundle) => {
                if let Some(full_bundle) = full_bundle {
                    request.full_bundle = full_bundle;
                }
                move_card(&from_client, &to_client, &subject, &request, &source, &cancel, step)
            }
            Err(why) => Err(Failure::Failed(why)),
        };
        journal::release(&request.handoff_id);
        // Only a move the destination has and the source does not know of is left for later.
        if !matches!(result, Err(Failure::Unfinished(..))) {
            journal::remove(&request.handoff_id);
        }
        match result {
            Err(Failure::Working) => bus.send(Msg::Working { generation }),
            Err(Failure::Unfinished(imported, why)) => bus.send(Msg::Unfinished { generation, imported, why }),
            result => bus.send(Msg::Finished { generation, result: result.map_err(|f| f.to_string()) }),
        }
    });
}

/// Puts the plan's project on the destination and asks it again, now that it
/// can say which histories it lacks. Answers the repositories to send whole.
fn clone_project(
    from: &Client,
    to: &Client,
    plan: &HandoffPlan,
    source: &str,
    destination: &str,
    cancel: &AtomicBool,
    said: &impl Fn(String),
) -> Result<Vec<String>, String> {
    let keys: std::collections::BTreeSet<&str> = plan.repositories.iter().map(|r| r.key.as_str()).collect();
    let mine = placement::catalogue(from)?
        .into_iter()
        .find(|p| p.keys().as_ref() == Some(&keys))
        .ok_or_else(|| format!("Bento could not find this project on {source}."))?;
    let send = |step: placement::Step| said(placement::step_words(&step, destination));
    if let Err(why) = placement::put_on(from, to, &mine, &send, &|| cancel.load(Ordering::Relaxed)) {
        if cancel.load(Ordering::Relaxed) {
            return Err(CANCELLED.into());
        }
        return Err(clone_failed(destination, &why));
    }
    let check = to.check_handoff(plan, source, destination).map_err(err)?;
    if check.project_missing {
        return Err(clone_failed(destination, "The project is still not there."));
    }
    if let Some(refused) = check.items.iter().find(|i| i.status == CheckStatus::Refused) {
        return Err(refused.message.clone());
    }
    Ok(check.full_bundle)
}

/// A clone that failed ends the move before anything left the source.
pub fn clone_failed(destination: &str, why: &str) -> String {
    // Only the cause: the server's own advice repeats what the last sentence says.
    let cause = why.trim().split_inclusive(['.', '!', '?']).next().unwrap_or("").trim_end_matches(['.', '!', '?']);
    let cause = cause.replace("This machine", "It").replace("the machine", "it");
    let cause = if cause.is_empty() { String::new() } else { format!(" {cause}.") };
    format!("Could not clone the repository on {destination}.{cause} Clone it there, then try again.")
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

/// The pointer a move leaves names its machine this way: the machine's name, or this Mac's own.
fn label_of(s: &State, place: Option<&str>) -> String {
    match place {
        Some(machine) => s.machines.name(machine).to_owned(),
        None => this_mac_label(),
    }
}

/// The whole move between two servers: export into import, then complete on
/// the source. Any failure before the destination has it lifts the source's
/// lock, so the card or workstream is usable where it was. `source` names the
/// source as a pointer would.
pub fn move_card(
    from: &Client,
    to: &Client,
    subject: &HandoffSubject,
    request: &HandoffRequest,
    source: &str,
    cancel: &AtomicBool,
    mut step: impl FnMut(Step),
) -> Result<HandoffImported, Failure> {
    let relayed = relay_handoff(
        from,
        to,
        subject,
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
            let _ = from.cancel_handoff(subject, &request.handoff_id);
            if cancel.load(Ordering::Relaxed) {
                return Err(Failure::Failed(CANCELLED.into()));
            }
            return Err(Failure::Failed(err(e)));
        }
    };
    step(Step::HandingOver);
    match hand_over(from, subject, request) {
        Ok(()) => Ok(imported),
        Err(HandOver::Stale) => {
            // The copy made a moment ago is behind what it came from, which stays live.
            let removed = set_aside(to, subject, &imported, request, source);
            Err(Failure::Failed(stale_words(subject, &request.destination, removed)))
        }
        Err(HandOver::Failed(why)) => Err(Failure::Unfinished(imported, why)),
    }
}

enum HandOver {
    /// The source was used again while the destination set the card up.
    Stale,
    Failed(String),
}

/// Takes the destination's copy out of use: a card is deleted, a workstream turns into pointers back to `source`, which the server refuses once the copy was used.
fn set_aside(to: &Client, subject: &HandoffSubject, imported: &HandoffImported, request: &HandoffRequest, source: &str) -> bool {
    match subject {
        HandoffSubject::Card(_) => to.delete_feature(&imported.feature_id).is_ok(),
        HandoffSubject::Workstream { session, .. } => to.discard_workstream(session, &request.handoff_id, source).is_ok(),
    }
}

fn hand_over(from: &Client, subject: &HandoffSubject, request: &HandoffRequest) -> Result<(), HandOver> {
    let mut last = String::new();
    for attempt in 0..3 {
        if attempt > 0 {
            std::thread::sleep(std::time::Duration::from_secs(1));
        }
        match from.complete_handoff(subject, &request.handoff_id, &request.destination) {
            Ok(_) => return Ok(()),
            // Unknown: the source let this move go, so it kept the card.
            Err(e) if matches!(e.code(), Some("HANDOFF_STALE" | "HANDOFF_UNKNOWN")) => return Err(HandOver::Stale),
            Err(e) => last = err(e),
        }
    }
    Err(HandOver::Failed(last))
}

fn stale_words(subject: &HandoffSubject, destination: &str, removed: bool) -> String {
    match subject {
        HandoffSubject::Card(_) => {
            let copy = if removed { format!("The copy on {destination} was removed.") } else { format!("A copy is still on {destination}. Delete it there.") };
            format!("The card was used again where it was before the move finished, so it stays there. {copy}")
        }
        HandoffSubject::Workstream { .. } => {
            let copy = if removed {
                format!("The copy on {destination} was set aside, and only points here now.")
            } else {
                format!("The copy on {destination} was used too, so both machines have it now. Keep working on one of them.")
            };
            format!("The workstream was used again where it was before the move finished, so it stays there. {copy}")
        }
    }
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
    let source = label_of(s, m.from.as_deref());
    let (generation, subject, bus) = (m.generation, m.subject(), s.conn.bus.clone());
    let to_client = placement::client_for(s, to.as_deref());
    if let Some(m) = sheet(s) {
        m.phase = Phase::Moving(Step::HandingOver);
    }
    if !journal::drive(&request.handoff_id) {
        return;
    }
    std::thread::spawn(move || {
        let handed = hand_over(&from_client, &subject, &request);
        journal::release(&request.handoff_id);
        if !matches!(handed, Err(HandOver::Failed(_))) {
            journal::remove(&request.handoff_id);
        }
        match handed {
            Ok(()) => bus.send(Msg::Finished { generation, result: Ok(imported) }),
            Err(HandOver::Stale) => {
                // A card's copy is left: it may have been worked on since it landed. A workstream's is set aside only if it was not.
                let removed = matches!(subject, HandoffSubject::Workstream { .. }) && to_client.is_some_and(|c| set_aside(&c, &subject, &imported, &request, &source));
                bus.send(Msg::Finished { generation, result: Err(stale_words(&subject, &request.destination, removed)) })
            }
            Err(HandOver::Failed(why)) => bus.send(Msg::Unfinished { generation, imported, why }),
        }
    });
}

/// Stops the agent's turn, and the move goes ahead once it has stopped.
pub fn stop_and_move(s: &mut State) {
    let Some(m) = sheet(s) else { return };
    if !matches!(m.phase, Phase::Waiting { stopping: false }) {
        return;
    }
    m.phase = Phase::Waiting { stopping: true };
    // A workstream waits on the first card whose agent is mid turn: a thread's, else the chat's.
    let working = match &m.plan {
        Some(Ok(plan)) if plan.is_workstream() => plan.threads.iter().find(|t| t.working).map(|t| t.feature_id.clone()),
        _ => None,
    };
    let (generation, feature) = (m.generation, working.unwrap_or_else(|| m.feature.clone()));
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
    let (generation, subject, cancel, bus) = (m.generation, m.subject(), m.cancel.clone(), s.conn.bus.clone());
    let Some(client) = placement::client_for(s, m.from.as_deref()) else { return };
    std::thread::spawn(move || {
        while !cancel.load(Ordering::Relaxed) {
            std::thread::sleep(std::time::Duration::from_secs(2));
            if let Ok(plan) = client.handoff_plan(&subject)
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
    let msg = match msg {
        Msg::Resumed { pending, result } => return resumed(s, pending, result),
        other => other,
    };
    let Some(m) = s.moving.as_mut() else { return };
    let generation = match &msg {
        Msg::Plan { generation, .. }
        | Msg::Check { generation, .. }
        | Msg::Step { generation, .. }
        | Msg::Cloning { generation, .. }
        | Msg::Working { generation }
        | Msg::TurnEnded { generation }
        | Msg::Stopped { generation, .. }
        | Msg::Finished { generation, .. }
        | Msg::Unfinished { generation, .. } => *generation,
        Msg::Resumed { .. } => return,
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
        Msg::Cloning { words, .. } => m.cloning = Some(words),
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
            let (from, to, feature, workstream) = (m.from.clone(), m.to.clone().flatten(), imported.feature_id.clone(), m.workstream.is_some());
            let name = place_name(s, to.as_deref());
            s.moving = None;
            if workstream {
                follow_workstream(s, from.as_deref(), to.as_deref(), &feature);
            } else {
                follow(s, from.as_deref(), to.as_deref(), &feature);
            }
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
        Msg::Resumed { .. } => {}
    }
}

fn resumed(s: &mut State, p: Pending, result: Result<(), String>) {
    if s.moving.as_ref().is_some_and(|m| m.handoff_id == p.handoff_id) {
        s.moving = None;
    }
    match result {
        Ok(()) => {
            if p.workstream.is_some() {
                follow_workstream(s, p.from.as_deref(), p.to.as_deref(), &p.feature);
            } else {
                follow(s, p.from.as_deref(), p.to.as_deref(), &p.feature);
            }
            let name = place_name(s, p.to.as_deref());
            s.toast(format!("Finished moving \u{201c}{}\u{201d} to {name}.", p.title));
        }
        Err(why) => {
            crate::machines::refresh_sessions(s);
            s.toast(why);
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

/// The open workstream follows its chat to the new machine, and the list is read again on both.
fn follow_workstream(s: &mut State, from: Option<&str>, to: Option<&str>, feature: &str) {
    use crate::pages::project;
    let open_here = s.screen == Screen::Project
        && !s.chat.listing
        && s.chat.machine.as_deref() == from
        && project::shown(&s.chat).is_some_and(|c| c.feature_id == feature);
    if open_here {
        project::open_chat_on(s, to, feature);
    }
    project::refresh(s);
    crate::machines::refresh_sessions(s);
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
        workstream: plan.session_id.clone().filter(|_| plan.is_workstream()).map(|session| Workstream { project: "fixture-project".into(), session }),
        title: plan.title.clone(),
        from: from.map(str::to_owned),
        to: Some(to.map(str::to_owned)),
        picker_open: false,
        plan: Some(Ok(plan)),
        check: check.map(Ok),
        phase,
        handoff_id: "00000000-0000-4000-8000-000000000000".into(),
        cloning: None,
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
            let subject = HandoffSubject::Card(feature.clone());
            let plan = from.handoff_plan(&subject).unwrap();
            assert_eq!(plan.refusal, None);
            let check = to.check_handoff(&plan, "this Mac", label).unwrap();
            eprintln!("check: {:#?}", check.items);
            assert!(check.ok, "{check:?}");
            let request = HandoffRequest { handoff_id: new_handoff_id(), destination: label.into(), full_bundle: check.full_bundle.clone() };
            let steps = std::sync::Mutex::new(Vec::new());
            let imported = move_card(from, to, &subject, &request, "this Mac", &AtomicBool::new(false), |s| steps.lock().unwrap().push(s)).unwrap();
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

    /// The same servers and session: a move this app never saw finish is settled from the journal's entry.
    /// BENTO_HANDOFF_TEST_FRESH names a remote that does not have the project yet.
    #[test]
    fn a_session_moves_to_a_machine_that_clones_the_project_first() {
        let (Some(local), Some(remote), Ok(feature)) =
            (server("BENTO_HANDOFF_TEST_LOCAL", None), server("BENTO_HANDOFF_TEST_FRESH", Some("BENTO_HANDOFF_TEST_TOKEN")), std::env::var("BENTO_HANDOFF_TEST_FEATURE"))
        else {
            return;
        };
        let subject = HandoffSubject::Card(feature.clone());
        let plan = local.handoff_plan(&subject).unwrap();
        let check = remote.check_handoff(&plan, "this Mac", "devbox").unwrap();
        assert!(check.ok && check.project_missing, "{check:?}");
        let said = std::sync::Mutex::new(Vec::new());
        let full_bundle = clone_project(&local, &remote, &plan, "this Mac", "devbox", &AtomicBool::new(false), &|w| said.lock().unwrap().push(w)).unwrap();
        eprintln!("said: {:?}", said.into_inner().unwrap());
        let request = HandoffRequest { handoff_id: new_handoff_id(), destination: "devbox".into(), full_bundle };
        let imported = move_card(&local, &remote, &subject, &request, "this Mac", &AtomicBool::new(false), |_| {}).unwrap();
        assert!(!imported.already_here);
        assert_eq!(local.get_feature(&feature).unwrap().feature.moved_to.as_deref(), Some("devbox"));
        assert_eq!(remote.get_feature(&feature).unwrap().feature.moved_to, None);
    }

    #[test]
    fn a_clone_that_fails_names_the_machine_and_what_to_do() {
        let words = clone_failed("devbox", "This machine could not reach the repository's host. Check its network, then try again.");
        assert_eq!(words, "Could not clone the repository on devbox. It could not reach the repository's host. Clone it there, then try again.");
    }

    #[test]
    fn a_move_cut_off_is_settled_on_the_next_launch() {
        let (Some(local), Some(remote), Ok(feature)) =
            (server("BENTO_HANDOFF_TEST_LOCAL", None), server("BENTO_HANDOFF_TEST_REMOTE", Some("BENTO_HANDOFF_TEST_TOKEN")), std::env::var("BENTO_HANDOFF_TEST_FEATURE"))
        else {
            return;
        };
        let subject = HandoffSubject::Card(feature.clone());
        let pending = |handoff_id: &str| Pending {
            handoff_id: handoff_id.into(),
            feature: feature.clone(),
            workstream: None,
            title: "t".into(),
            from: None,
            to: Some("m".into()),
            source: "this Mac".into(),
            destination: "devbox".into(),
        };
        let start = |from: &Client, to: &Client, label: &str| {
            let plan = from.handoff_plan(&subject).unwrap();
            let check = to.check_handoff(&plan, "x", label).unwrap();
            assert!(check.ok, "{check:?}");
            HandoffRequest { handoff_id: new_handoff_id(), destination: label.into(), full_bundle: check.full_bundle }
        };

        // The app went away while the source was still saving: nothing arrived, so the source keeps the card, unlocked.
        let request = start(&local, &remote, "devbox");
        let cut = AtomicBool::new(true);
        assert!(relay_handoff(&local, &remote, &subject, &request, |_| {}, &cut).is_err());
        assert_eq!(settle(&local, &remote, &pending(&request.handoff_id)), Settled::Undone);
        assert!(local.handoff_plan(&subject).unwrap().refusal.is_none());

        // The app went away after the destination had it: the source is told, and only then points there.
        let request = start(&local, &remote, "devbox");
        relay_handoff(&local, &remote, &subject, &request, |_| {}, &AtomicBool::new(false)).unwrap();
        assert_eq!(settle(&local, &remote, &pending(&request.handoff_id)), Settled::Finished);
        assert_eq!(local.message_feature(&feature, "still here?", &[]).unwrap_err().code(), Some("CARD_MOVED"));
        assert_eq!(settle(&local, &remote, &pending(&request.handoff_id)), Settled::Finished, "settling twice changes nothing");

        let back = start(&remote, &local, "this Mac");
        move_card(&remote, &local, &subject, &back, "devbox", &AtomicBool::new(false), |_| {}).unwrap();
    }

    /// As above, with BENTO_HANDOFF_TEST_PROJECT and BENTO_HANDOFF_TEST_SESSION
    /// naming a workstream on the local server, with the same project (by its
    /// repositories) on the remote one. Moves it there and back.
    #[test]
    fn a_workstream_moves_to_a_real_machine_and_comes_back() {
        let (Some(local), Some(remote), Ok(project), Ok(session)) = (
            server("BENTO_HANDOFF_TEST_LOCAL", None),
            server("BENTO_HANDOFF_TEST_REMOTE", Some("BENTO_HANDOFF_TEST_TOKEN")),
            std::env::var("BENTO_HANDOFF_TEST_PROJECT"),
            std::env::var("BENTO_HANDOFF_TEST_SESSION"),
        ) else {
            return;
        };
        let go = |from: &Client, to: &Client, project: &str, label: &str| {
            let subject = HandoffSubject::Workstream { project: project.into(), session: session.clone() };
            let plan = from.handoff_plan(&subject).unwrap();
            assert!(plan.is_workstream());
            assert_eq!(plan.refusal, None);
            let check = to.check_handoff(&plan, "this Mac", label).unwrap();
            eprintln!("check: {:#?}", check.items);
            assert!(check.ok, "{check:?}");
            let request = HandoffRequest { handoff_id: new_handoff_id(), destination: label.into(), full_bundle: check.full_bundle.clone() };
            let steps = std::sync::Mutex::new(Vec::new());
            let imported = move_card(from, to, &subject, &request, "this Mac", &AtomicBool::new(false), |s| steps.lock().unwrap().push(s)).unwrap();
            eprintln!("steps: {:?}", steps.into_inner().unwrap());
            assert_eq!(imported.session_id.as_deref(), Some(session.as_str()));
            assert!(!imported.already_here);
            (plan, imported)
        };
        let (plan, there) = go(&local, &remote, &project, "devbox");
        assert!(!plan.threads.is_empty());
        let here = local.project_chat(&project).unwrap();
        let pointer = here.sessions.iter().find(|s| s.id == session).unwrap();
        assert_eq!(pointer.moved_to.as_deref(), Some("devbox"));
        let own = |chat: &bento_client::ProjectChat| chat.threads.iter().filter(|t| t.session_id.as_deref() == Some(session.as_str())).count();
        assert_eq!(own(&here), 0, "a moved workstream's threads leave the source's list");
        let refused = local.message_feature(&pointer.feature_id, "still here?", &[]).unwrap_err();
        assert_eq!(refused.code(), Some("CARD_MOVED"), "{refused}");
        let chat = remote.project_chat(&there.project_id).unwrap();
        assert!(chat.sessions.iter().any(|s| s.id == session && s.moved_to.is_none()));
        assert_eq!(own(&chat), plan.threads.len());
        let (_, back) = go(&remote, &local, &there.project_id, "this Mac");
        assert_eq!(back.project_id, project);
        let home = local.project_chat(&project).unwrap();
        assert_eq!(home.sessions.iter().find(|s| s.id == session).unwrap().moved_to, None);
        assert_eq!(own(&home), plan.threads.len());
    }
}
