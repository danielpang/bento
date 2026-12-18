//! Where new work runs once there is more than one machine: which machine has
//! the open project (matched by its repositories' keys, never by name or id),
//! putting the project on a machine that lacks it (clone, create, copy the
//! pipeline), and the machine a new session starts on. Every id read from a
//! machine is that machine's, so whatever acts on it asks `client_for` first.

use std::collections::{BTreeSet, HashMap};
use std::path::PathBuf;

use bento_client::{AgentProfile, Board, BoardUpdate, Client, CloneStatus, NewRepository, RepositoryIdentity, StreamHandle};

use crate::data::{self, Msg as AppMsg, err};
use crate::machines::Status;
use crate::state::State;

/// One project on one server, with what names its repositories everywhere.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Catalogued {
    pub id: String,
    pub name: String,
    pub repositories: Vec<RepositoryIdentity>,
}

impl Catalogued {
    /// The keys of every repository, or None when one has no remote: such a project matches nothing.
    pub fn keys(&self) -> Option<BTreeSet<&str>> {
        if self.repositories.is_empty() {
            return None;
        }
        self.repositories.iter().map(|r| r.key.as_deref()).collect()
    }

    /// The first repository with no remote, which keeps the project off other machines.
    pub fn unplaceable(&self) -> Option<&str> {
        if self.repositories.is_empty() {
            return Some("");
        }
        self.repositories.iter().find(|r| r.key.is_none() || r.remote.is_none()).map(|r| r.name.as_str())
    }
}

/// A server's projects with their repositories' keys.
pub fn catalogue(c: &Client) -> Result<Vec<Catalogued>, String> {
    let projects = c.list_projects().map_err(err)?;
    let mut ids: HashMap<String, Vec<RepositoryIdentity>> = c.project_identities().map_err(err)?.into_iter().map(|p| (p.project_id, p.repositories)).collect();
    Ok(projects.into_iter().map(|p| Catalogued { repositories: ids.remove(&p.id).unwrap_or_default(), id: p.id, name: p.name }).collect())
}

/// This Mac's projects to the machine's, by the same set of repositories. A
/// project of the same name wins a tie, and each is matched at most once, so
/// two projects made from one folder do not both claim one remote project.
pub fn match_projects(local: &[Catalogued], remote: &[Catalogued]) -> HashMap<String, String> {
    let mut out = HashMap::new();
    let mut taken = BTreeSet::new();
    for same_name in [true, false] {
        for l in local {
            let Some(keys) = l.keys() else { continue };
            if out.contains_key(&l.id) {
                continue;
            }
            let found = remote.iter().find(|r| !taken.contains(&r.id) && (!same_name || r.name == l.name) && r.keys().is_some_and(|k| k == keys));
            if let Some(r) = found {
                taken.insert(r.id.clone());
                out.insert(l.id.clone(), r.id.clone());
            }
        }
    }
    out
}

/// The machine's project that is this Mac's `project`.
pub fn counterpart<'a>(s: &'a State, machine: &str, project: &str) -> Option<&'a Catalogued> {
    let remote = s.machines.catalog.get(machine)?;
    let id = match_projects(&s.machines.local, remote).remove(project)?;
    remote.iter().find(|r| r.id == id)
}

/// This Mac's project that is the machine's `remote_project`.
pub fn local_counterpart(s: &State, machine: &str, remote_project: &str) -> Option<String> {
    let remote = s.machines.catalog.get(machine)?;
    match_projects(&s.machines.local, remote).into_iter().find(|(_, r)| r == remote_project).map(|(l, _)| l)
}

/// The machines with this Mac's project on them, connected or not, in the order they were added.
pub fn placed(s: &State, project: &str) -> Vec<(String, String)> {
    s.machines.list.iter().filter_map(|m| counterpart(s, &m.id, project).map(|r| (m.id.clone(), r.id.clone()))).collect()
}

/// The server a machine's ids belong to; None is this Mac's.
pub fn client_for(s: &State, machine: Option<&str>) -> Option<Client> {
    match machine {
        Some(m) => s.machines.client(m),
        None => s.conn.client.clone(),
    }
}

/// Machines are in play: beta is on and at least one was added.
pub fn active(s: &State) -> bool {
    s.settings.beta && s.machines.started && !s.machines.list.is_empty()
}

/// Why new work on this Mac's `project` cannot start on `machine` with the
/// harness `cli`, in words for the picker; None when it can.
pub fn refusal(s: &State, machine: &str, project: Option<&str>, cli: Option<&str>) -> Option<String> {
    let name = s.machines.name(machine);
    let status = s.machines.status_of(machine);
    if *status != Status::Connected {
        return Some(status.sentence());
    }
    if let (Some(cli), Some(info)) = (cli, s.machines.info.get(machine))
        && let Some(agent) = info.agents.iter().find(|a| a.cli == cli)
    {
        if agent.installed == Some(false) {
            return Some(format!("{} is not installed on {name}.", agent.label));
        }
        if !agent.signed_in {
            return Some(format!("{} is not signed in on {name}. Sign in there, then try again.", agent.label));
        }
    }
    let project = project?;
    if counterpart(s, machine, project).is_some() {
        return None;
    }
    let local = s.machines.local.iter().find(|p| p.id == project)?;
    match local.unplaceable() {
        Some("") => Some("This project has no repository to clone there.".into()),
        Some(repo) => Some(format!("{repo} has no git remote, so it cannot go to {name} yet.")),
        None => None,
    }
}

fn choice_file() -> PathBuf {
    data::data_dir().join("mac-app").join("machine-choice.json")
}

pub fn load_choice() -> HashMap<String, String> {
    std::fs::read_to_string(choice_file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

/// The machine new work on the open project starts on, when it is still in the list. None is this Mac.
pub fn chosen(s: &State) -> Option<String> {
    if !active(s) {
        return None;
    }
    let project = s.project.as_deref()?;
    s.machines.choice.get(project).filter(|m| s.machines.list.iter().any(|x| &x.id == *m)).cloned()
}

/// Remembered per project, across launches.
pub fn choose(s: &mut State, machine: Option<&str>) {
    let Some(project) = s.project.clone() else { return };
    match machine {
        Some(m) => s.machines.choice.insert(project, m.to_owned()),
        None => s.machines.choice.remove(&project),
    };
    s.machines.picker_open = false;
    let path = choice_file();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(text) = serde_json::to_string_pretty(&s.machines.choice) {
        let _ = std::fs::write(path, text);
    }
}

/// Where new work on the open project goes, with harness `cli`.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Target {
    /// A server that has the project: None is this Mac. The project id is that server's.
    On { machine: Option<String>, project: String },
    /// The chosen machine lacks the project, and it can be put there.
    Provision(String),
    Refused(String),
}

pub fn target(s: &State, cli: Option<&str>) -> Option<Target> {
    let project = s.project.clone()?;
    let Some(machine) = chosen(s) else { return Some(Target::On { machine: None, project }) };
    if let Some(why) = refusal(s, &machine, Some(&project), cli) {
        return Some(Target::Refused(why));
    }
    Some(match counterpart(s, &machine, &project) {
        Some(r) => Target::On { machine: Some(machine), project: r.id.clone() },
        None => Target::Provision(machine),
    })
}

/// What a waiting composer does once its project is on the machine.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum After {
    /// The Sessions page's or the Workstreams page's composer.
    Start,
    /// The board's New card.
    Card,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Cloning { repo: String, phase: Option<String>, percent: Option<u32> },
    Creating,
    Copying,
    Done(String),
    Failed(String),
}

#[derive(Clone, Debug)]
pub struct Provision {
    pub step: Step,
    pub after: After,
}

/// The line a composer shows while its project is being put on a machine.
pub fn step_words(step: &Step, machine: &str) -> String {
    match step {
        Step::Cloning { repo, phase: Some(phase), percent: Some(p) } => format!("Cloning {repo} on {machine}: {} {p}%", phase.to_lowercase()),
        Step::Cloning { repo, .. } => format!("Cloning {repo} on {machine}"),
        Step::Creating => format!("Creating the project on {machine}"),
        Step::Copying => format!("Copying the pipeline and agents to {machine}"),
        Step::Done(_) => format!("Ready on {machine}"),
        Step::Failed(why) => format!("Could not set up the project on {machine}. {why}"),
    }
}

/// The open project's provision on the chosen machine, if one is under way or failed.
pub fn provision_shown(s: &State) -> Option<(String, &Provision)> {
    let machine = chosen(s)?;
    let p = s.machines.provisions.get(&(machine.clone(), s.project.clone()?))?;
    Some((s.machines.name(&machine).to_owned(), p))
}

pub enum Msg {
    Local(Result<Vec<Catalogued>, String>),
    Step { machine: String, project: String, step: Step },
    Board { machine: String, project: String, result: Result<(Board, Vec<AgentProfile>), String> },
    BoardStream { machine: String, update: BoardUpdate },
}

impl From<Msg> for AppMsg {
    fn from(m: Msg) -> AppMsg {
        AppMsg::Placement(m)
    }
}

pub fn refresh_local(s: &mut State) {
    if !s.machines.started {
        return;
    }
    s.conn.spawn(|c| Msg::Local(catalogue(&c)));
}

pub const STOPPED: &str = "Cancelled.";

/// Puts this Mac's open project on `machine`: clones each repository there,
/// creates the project with the same repository names, and copies the
/// pipeline and its agents (never keys or sign ins). False when it cannot start.
pub fn provision(s: &mut State, machine: &str, after: After) -> bool {
    let Some(project) = s.project.clone() else { return false };
    let key = (machine.to_owned(), project.clone());
    if s.machines.provisions.get(&key).is_some_and(|p| !matches!(p.step, Step::Failed(_) | Step::Done(_))) {
        return true;
    }
    let (Some(local), Some(remote)) = (s.conn.client.clone(), s.machines.client(machine)) else { return false };
    let Some(mine) = s.machines.local.iter().find(|p| p.id == project).cloned() else { return false };
    if mine.unplaceable().is_some() {
        return false;
    }
    let first = Step::Cloning { repo: mine.repositories[0].name.clone(), phase: None, percent: None };
    s.machines.provisions.insert(key, Provision { step: first, after });
    let (bus, machine) = (s.conn.bus.clone(), machine.to_owned());
    std::thread::spawn(move || {
        let send = |step: Step| bus.send(Msg::Step { machine: machine.clone(), project: project.clone(), step });
        send(match put_on(&local, &remote, &mine, &send, &|| false) {
            Ok(id) => Step::Done(id),
            Err(why) => Step::Failed(why),
        });
    });
    true
}

/// `stop` is asked between polls of a clone; the machine finishes a clone it started either way.
pub fn put_on(local: &Client, remote: &Client, mine: &Catalogued, send: &impl Fn(Step), stop: &dyn Fn() -> bool) -> Result<String, String> {
    // A project made there since the last check is used, not made twice.
    let there = catalogue(remote)?;
    if let Some(id) = match_projects(std::slice::from_ref(mine), &there).remove(&mine.id) {
        return Ok(id);
    }
    let mut repositories = Vec::new();
    for r in &mine.repositories {
        let url = r.remote.as_deref().ok_or_else(|| format!("{} has no git remote.", r.name))?;
        send(Step::Cloning { repo: r.name.clone(), phase: None, percent: None });
        let mut job = remote.start_clone(url, Some(&r.name)).map_err(err)?;
        while job.status == CloneStatus::Cloning {
            std::thread::sleep(std::time::Duration::from_millis(600));
            if stop() {
                return Err(STOPPED.into());
            }
            job = remote.clone_status(&job.id).map_err(err)?;
            send(Step::Cloning { repo: r.name.clone(), phase: job.phase.clone(), percent: job.percent });
        }
        if job.status == CloneStatus::Failed {
            return Err(job.error.unwrap_or_else(|| "Git did not say why.".into()));
        }
        let path = job.path.ok_or("The clone finished without a folder.")?;
        repositories.push(NewRepository { local_path: path, name: r.name.clone(), default_branch: r.default_branch.clone() });
    }
    send(Step::Creating);
    let created = remote.create_project_from(&mine.name, &repositories).map_err(err)?;
    send(Step::Copying);
    let pipeline = local.export_pipeline(&mine.id).map_err(err)?;
    remote
        .import_pipeline(&created.id, &pipeline)
        .map_err(|e| format!("The project is there, but its pipeline could not be copied: {}", err(e).trim_end_matches('.')))?;
    Ok(created.id)
}

pub struct RemoteBoard {
    /// This Mac's project the board is merged into, and the machine's own project id.
    pub local: String,
    pub project: String,
    /// The machine's own lanes, its cards marked with the machine: what a card's actions read.
    pub lanes: Vec<crate::model::Lane>,
}

/// Reads the open project's board on every connected machine that has it,
/// and follows each one's stream. A machine without it is dropped from the board.
pub fn refresh_boards(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    if !active(s) {
        s.machines.boards.clear();
        s.machines.board_streams.clear();
        return;
    }
    s.machines.boards.retain(|_, b| b.local == project);
    s.machines.board_streams.retain(|(_, l, _), _| *l == project);
    for (machine, remote) in placed(s, &project) {
        let Some(client) = s.machines.client(&machine) else { continue };
        let stream_key = (machine.clone(), project.clone(), remote.clone());
        if !s.machines.board_streams.contains_key(&stream_key) {
            let (bus, owned) = (s.conn.bus.clone(), machine.clone());
            if let Ok(h) = client.stream_board(&remote, move |update| bus.send(Msg::BoardStream { machine: owned.clone(), update })) {
                s.machines.board_streams.insert(stream_key, h);
            }
        }
        let (local, m) = (project.clone(), machine.clone());
        s.conn.spawn_on(Some(client), move |c| {
            let result = c.board(&remote).and_then(|b| Ok((b, c.profiles()?))).map_err(err);
            Msg::Board { machine: m, project: local, result }
        });
    }
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Local(Ok(list)) => s.machines.local = list,
        Msg::Local(Err(_)) => {}
        Msg::Step { machine, project, step } => {
            let key = (machine.clone(), project.clone());
            let Some(p) = s.machines.provisions.get_mut(&key) else { return };
            p.step = step.clone();
            let after = p.after;
            match step {
                Step::Done(remote) => {
                    s.machines.provisions.remove(&key);
                    if let Some(mine) = s.machines.local.iter().find(|p| p.id == project).cloned() {
                        let list = s.machines.catalog.entry(machine.clone()).or_default();
                        if !list.iter().any(|r| r.id == remote) {
                            list.push(Catalogued { id: remote, ..mine });
                        }
                    }
                    if s.project.as_deref() == Some(&project) && chosen(s).as_deref() == Some(&machine) {
                        match after {
                            After::Start => crate::pages::sessions::start(s),
                            After::Card => crate::screens::new_card::submit(s),
                        }
                    }
                    refresh_boards(s);
                }
                Step::Failed(_) if s.project.as_deref() == Some(&project) => {
                    crate::pages::sessions::provision_failed(s);
                    crate::screens::new_card::provision_failed(s);
                }
                _ => {}
            }
        }
        Msg::Board { machine, project, result } => {
            if s.project.as_deref() != Some(&project) {
                return;
            }
            let Ok((board, profiles)) = result else { return };
            let Some(remote) = counterpart(s, &machine, &project).map(|r| r.id.clone()) else { return };
            let mut lanes = crate::model::lanes(&board, &profiles);
            for c in lanes.iter_mut().flat_map(|l| l.cards.iter_mut()) {
                c.machine = Some(machine.clone());
            }
            s.machines.boards.insert(machine, RemoteBoard { local: project, project: remote, lanes });
            data::rebuild_lanes(s);
        }
        Msg::BoardStream { machine, update } => match update {
            BoardUpdate::Event(bento_client::BoardEvent::RunOutput { feature_id, text: Some(text), .. }) => {
                if let Some(c) = s.lanes.iter_mut().flat_map(|l| l.cards.iter_mut()).find(|c| c.id == feature_id && c.machine.as_deref() == Some(&machine)) {
                    c.note = text;
                }
            }
            BoardUpdate::Event(_) | BoardUpdate::Reconnected => {
                s.board_tick += 1;
                refresh_board_of(s, &machine);
            }
            BoardUpdate::Ended(_) => {
                s.machines.board_streams.retain(|(m, ..), _| *m != machine);
            }
        },
    }
}

fn refresh_board_of(s: &mut State, machine: &str) {
    let Some(b) = s.machines.boards.get(machine) else { return };
    let (local, remote, m) = (b.local.clone(), b.project.clone(), machine.to_owned());
    s.conn.spawn_on(s.machines.client(machine), move |c| {
        let result = c.board(&remote).and_then(|b| Ok((b, c.profiles()?))).map_err(err);
        Msg::Board { machine: m, project: local, result }
    });
}

/// Streams of remote boards, by machine, this Mac's project and the machine's project.
pub type BoardStreams = HashMap<(String, String, String), StreamHandle>;

/// For fixture scenes: this Mac's "bento" is on devbox as "bento", gpu-box has no
/// copy, and `machine` (if any) is the one picked for it.
pub fn sample(s: &mut State, machine: Option<&str>) {
    let repo = |id: &str| RepositoryIdentity {
        id: id.into(),
        name: "bento".into(),
        key: Some("github.com/acme/bento".into()),
        remote: Some("git@github.com:acme/bento.git".into()),
        default_branch: Some("main".into()),
    };
    s.machines.local = vec![Catalogued { id: "bento".into(), name: "bento".into(), repositories: vec![repo("r1")] }];
    s.machines.catalog.insert("devbox".into(), vec![Catalogued { id: "devbox-bento".into(), name: "bento".into(), repositories: vec![repo("r9")] }]);
    s.machines.catalog.insert("gpu".into(), Vec::new());
    if let Some(m) = machine {
        s.machines.choice.insert("bento".into(), m.into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo(name: &str, key: Option<&str>) -> RepositoryIdentity {
        RepositoryIdentity { id: format!("r-{name}"), name: name.into(), key: key.map(str::to_owned), remote: key.map(|k| format!("git@{k}.git")), default_branch: Some("main".into()) }
    }

    fn project(id: &str, name: &str, repos: Vec<RepositoryIdentity>) -> Catalogued {
        Catalogued { id: id.into(), name: name.into(), repositories: repos }
    }

    #[test]
    fn a_project_matches_by_its_repositories_not_its_name() {
        let app = || repo("app", Some("github.com/acme/app"));
        let local = vec![project("l1", "bento", vec![app()]), project("l2", "bento 2", vec![app()]), project("l3", "scratch", vec![repo("x", None)])];
        let remote = vec![
            project("r0", "fork", vec![repo("app", Some("github.com/someone/app"))]),
            project("r1", "app on devbox", vec![app()]),
            project("r2", "scratch", vec![repo("x", None)]),
        ];
        let m = match_projects(&local, &remote);
        assert_eq!(m.get("l1").map(String::as_str), Some("r1"), "the same repository under another name");
        assert_eq!(m.get("l2"), None, "one remote project is matched once");
        assert_eq!(m.get("l3"), None, "a repository with no remote matches nothing");
        assert!(!m.values().any(|r| r == "r0"), "a fork is not its upstream");
    }

    #[test]
    fn a_tie_goes_to_the_same_name_and_every_repository_must_agree() {
        let a = || repo("app", Some("github.com/acme/app"));
        let b = || repo("web", Some("github.com/acme/web"));
        let local = vec![project("l1", "first", vec![a()]), project("l2", "second", vec![a()]), project("l3", "both", vec![a(), b()])];
        let remote = vec![project("r1", "second", vec![a()]), project("r2", "first", vec![a()]), project("r3", "both", vec![b()])];
        let m = match_projects(&local, &remote);
        assert_eq!(m.get("l1").map(String::as_str), Some("r2"));
        assert_eq!(m.get("l2").map(String::as_str), Some("r1"));
        assert_eq!(m.get("l3"), None, "a project with only one of the two repositories is another project");
    }

    #[test]
    fn a_step_reads_as_one_line() {
        let s = Step::Cloning { repo: "app".into(), phase: Some("Receiving objects".into()), percent: Some(45) };
        assert_eq!(step_words(&s, "devbox"), "Cloning app on devbox: receiving objects 45%");
        assert_eq!(step_words(&Step::Cloning { repo: "app".into(), phase: None, percent: None }, "devbox"), "Cloning app on devbox");
        assert!(step_words(&Step::Failed("Permission denied (publickey).".into()), "devbox").ends_with("Permission denied (publickey)."));
    }

    /// Against two real servers: BENTO_PLACEMENT_TEST_LOCAL (this Mac's, with
    /// project BENTO_PLACEMENT_TEST_PROJECT), and BENTO_PLACEMENT_TEST_REMOTE
    /// with BENTO_PLACEMENT_TEST_TOKEN (`bento serve --remote`).
    #[test]
    fn a_project_goes_to_a_real_machine_and_a_session_starts_there() {
        let (Ok(local), Ok(remote), Ok(token), Ok(project)) = (
            std::env::var("BENTO_PLACEMENT_TEST_LOCAL"),
            std::env::var("BENTO_PLACEMENT_TEST_REMOTE"),
            std::env::var("BENTO_PLACEMENT_TEST_TOKEN"),
            std::env::var("BENTO_PLACEMENT_TEST_PROJECT"),
        ) else {
            return;
        };
        let local = Client::new(&local).unwrap();
        let remote = Client::new(&remote).unwrap().with_token(token);
        let mine = catalogue(&local).unwrap().into_iter().find(|p| p.id == project).expect("the local project");
        assert!(mine.unplaceable().is_none(), "{mine:?}");
        let steps = std::sync::Mutex::new(Vec::new());
        let id = put_on(&local, &remote, &mine, &|step| steps.lock().unwrap().push(step), &|| false).unwrap();
        let steps = steps.into_inner().unwrap();
        eprintln!("steps: {steps:?}");
        assert!(steps.iter().any(|s| matches!(s, Step::Cloning { .. })));
        assert!(steps.contains(&Step::Copying));
        let there = catalogue(&remote).unwrap();
        assert_eq!(match_projects(std::slice::from_ref(&mine), &there).get(&mine.id), Some(&id));
        assert_eq!(put_on(&local, &remote, &mine, &|_| {}, &|| false).unwrap(), id, "a second put finds the first");
        let ours = local.export_pipeline(&mine.id).unwrap();
        let theirs = remote.export_pipeline(&id).unwrap();
        eprintln!("local pipeline:\n{ours}\nremote pipeline:\n{theirs}");
        let input = bento_client::NewSession { cli: "fake".into(), model: "fake".into(), prompt: "say hello".into(), title: Some("Placement test".into()), attachments: Vec::new() };
        let started = remote.start_session(&id, &input).unwrap();
        let listed = remote.list_sessions(&id).unwrap();
        assert!(listed.sessions.iter().any(|r| r.feature_id == started.feature_id));
        assert!(local.list_sessions(&mine.id).unwrap().sessions.iter().all(|r| r.feature_id != started.feature_id), "the session is not on this Mac");
        eprintln!("started {} on the machine's project {id}", started.feature_id);
    }
}
