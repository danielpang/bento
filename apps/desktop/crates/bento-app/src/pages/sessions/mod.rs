//! The Sessions page: every agent conversation in the open project, and a
//! composer that starts an agent with no stage.

/// The conversation state of the page showing. The Project page keeps one of
/// its own in this page's shape, so every action here serves both.
macro_rules! page {
    ($s:expr) => {
        *(if $s.screen == crate::state::Screen::Project { &mut $s.chat.page } else { &mut $s.sessions })
    };
}
pub(crate) use page;

mod scenes;
pub(crate) mod view;

use std::hash::{DefaultHasher, Hash, Hasher};
use std::time::{Duration, Instant};

use bento_client::{
    AgentEvent, AgentProfile, Conversation, FeatureChanges, FeatureDetail, InterruptResult, MessageResult, MessageRole, NewSession,
    ProjectSession, Published, RunStatus, RunUpdate, SessionList, StartedSession, TurnState,
};
use rune::{Key, KeyEvent, TextEdit, Tx};
use rune_kit::diff::DiffState;

use crate::data::{self, err};
use crate::screens::card::Questions;
use crate::screens::card::stop::{RunFacts, Turn, stop_does};
use crate::model;
use crate::screens::drawer;
use crate::state::{Block, Screen, State, Transcript};

pub use scenes::SCENES;
pub use view::{inspector, not_installed, toolbar, view};

/// The coding agents a person can pick, as the console lists them (the fake agent left out).
pub const HARNESSES: &[(&str, &str, &str)] = &[
    ("claude-code", "Claude Code", "claude-sonnet-5"),
    ("codex", "Codex CLI", "gpt-5-codex"),
    ("cursor", "Cursor CLI", "claude-sonnet-5"),
    ("opencode", "opencode", "anthropic/claude-sonnet-5"),
    ("pi", "pi", "anthropic/claude-sonnet-5"),
    ("pool", "Poolside (pool)", "poolside/laguna-s-2.1"),
    ("dsh", "DeepSeek Harness", "deepseek-v4-pro"),
    ("antigravity", "Antigravity CLI", "gemini-3.1-pro-high"),
    ("muse", "Muse Code", "muse-spark-1.3"),
    ("fx", "fx", "moonshotai/kimi-k3"),
];


pub enum List {
    Loading,
    Failed(String),
    Ready(Vec<ProjectSession>),
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Pane {
    Conversation,
    Changes,
}

pub use crate::screens::card::stop::StopDoes;

pub struct Open {
    pub feature: String,
    pub detail: Option<FeatureDetail>,
    pub profiles: Vec<AgentProfile>,
    pub error: Option<String>,
    pub deleted: bool,
    pub transcript: Transcript,
    pub streaming: Option<String>,
    pub turn: Turn,
    pub questions: Questions,
    /// Skills its agent suggested, not reviewed yet.
    pub suggested: Vec<bento_client::SkillProposal>,
    pub tokens: u64,
    pub live_tokens: u64,
    pub composer: TextEdit,
    pub busy: bool,
    pub problem: Option<String>,
    pub changes: Option<FeatureChanges>,
    /// What the conversation's runs saved, newest first. None until read.
    pub artifacts: Option<Vec<bento_client::RunArtifact>>,
    pub pane: Pane,
    /// None until read, or when the read failed.
    pub can_publish: Option<bool>,
    pub publishing: bool,
    pull_states: Vec<bento_client::PullRequestState>,
    pulls_read_at: Option<Instant>,
    /// What the last publish said, when it did not simply work; true for a failure.
    pub notes: Vec<(String, bool)>,
    /// The `/agent-<name>` suggestions over the composer.
    pub agents: crate::agent_command::Menu,
}

impl Open {
    pub(crate) fn new(feature: &str) -> Open {
        Open {
            feature: feature.to_owned(),
            detail: None,
            profiles: Vec::new(),
            error: None,
            deleted: false,
            transcript: Transcript { feature: feature.to_owned(), loading: true, ..Transcript::default() },
            streaming: None,
            turn: Turn::default(),
            questions: Questions::default(),
            suggested: Vec::new(),
            tokens: 0,
            live_tokens: 0,
            composer: TextEdit::new(""),
            busy: false,
            problem: None,
            changes: None,
            artifacts: None,
            pane: Pane::Conversation,
            can_publish: None,
            publishing: false,
            pull_states: Vec::new(),
            pulls_read_at: None,
            notes: Vec::new(),
            agents: Default::default(),
        }
    }

    fn pr_merged(&self, url: &str) -> bool {
        self.pr_is(url, "merged")
    }

    fn pr_is(&self, url: &str, state: &str) -> bool {
        self.pull_states.iter().any(|pr| pr.url == url && pr.state == state)
    }

    /// Publishing pushes to a pull request the branch has, rather than opening one: GitHub
    /// takes no new commits into a closed one.
    fn updates_pr(&self) -> bool {
        self.detail.as_ref().is_some_and(|d| d.pull_requests.iter().any(|pr| !self.pr_is(&pr.url, "closed")))
    }

    pub fn latest_run(&self) -> Option<&bento_client::AgentRun> {
        self.detail.as_ref().and_then(|d| d.runs.first())
    }

    pub fn run_active(&self) -> bool {
        self.latest_run().is_some_and(|r| r.status.is_active())
    }

    /// The agent finished its turn and is held open for the next message: it is not working.
    pub fn held(&self) -> bool {
        self.latest_run().is_some_and(|r| r.status.is_active() && r.live_session == Some(true)) && self.turn.waiting()
    }

    pub fn agent(&self, profile_id: &str) -> Option<&AgentProfile> {
        self.profiles.iter().find(|p| p.id == profile_id)
    }

    pub fn latest_agent(&self) -> Option<&AgentProfile> {
        self.latest_run().and_then(|r| self.agent(&r.agent_profile_id))
    }

    /// How the latest agent's tool treats a mid-task message: "steer", "queue", or between runs.
    pub fn live_kind(&self) -> Option<&'static str> {
        let cli = self.latest_agent()?.cli.as_str();
        let live = |cli: &str| match cli {
            "pi" | "codex" => Some("steer"),
            "claude-code" | "opencode" => Some("queue"),
            _ => None,
        };
        match self.latest_run().and_then(|r| r.live_session) {
            Some(false) => None,
            Some(true) => live(cli),
            None if matches!(cli, "codex" | "opencode") => None,
            None => live(cli),
        }
    }

    /// Whether the agent is doing something now; one waiting for the next message is not.
    pub fn agent_working(&self) -> bool {
        self.run_active() && !(self.stop_does() == StopDoes::None && self.turn.interrupt_sent.is_none())
    }

    /// Every conversation offers Create PR, as every card does; the button says why when it cannot.
    pub fn offers_publish(&self) -> bool {
        self.detail.is_some()
    }

    /// Why Create PR cannot be pressed, in the card's words; None when it can.
    pub fn publish_refusal(&self) -> Option<&'static str> {
        let d = self.detail.as_ref()?;
        if d.feature.branch_name.is_none() {
            Some("Run an agent on this card first.")
        } else if self.can_publish == Some(false) {
            Some("Needs a GitHub connection. Save a GitHub token under Settings, GitHub.")
        } else if self.agent_working() {
            Some(crate::screens::card::pulls::AGENT_WORKING)
        } else {
            None
        }
    }

    pub fn stop_does(&self) -> StopDoes {
        let run = self.latest_run().map(|r| RunFacts {
            active: r.status.is_active(),
            live_session: r.live_session,
            role: r.role.as_deref(),
            cli: self.latest_agent().map(|a| a.cli.as_str()),
        });
        stop_does(run, &self.turn)
    }

    pub fn has_diff(&self) -> bool {
        self.changes.as_ref().is_some_and(drawer::changes::has_diff)
    }
}

pub struct Compose {
    pub prompt: TextEdit,
    pub cli: &'static str,
    pub model: TextEdit,
    /// A person or the project's settings chose the harness, so an installed one never replaces it.
    pub picked: bool,
    pub harness_open: bool,
    pub models: rune_kit::ComboboxState,
    /// The browser its agents may use, if any.
    pub browser: Option<bento_client::BrowserChoice>,
    pub busy: bool,
    pub error: Option<String>,
    /// The `/agent-<name>` suggestions over the message.
    pub agents: crate::agent_command::Menu,
}

impl Compose {
    /// Starts on the harness and model the newest session ran on, as the console does.
    pub(crate) fn new(recent: Option<(&str, &str)>) -> Compose {
        let cli = recent.and_then(|(cli, _)| HARNESSES.iter().find(|h| h.0 == cli)).map_or(HARNESSES[0].0, |h| h.0);
        let mut prompt = TextEdit::new("");
        prompt.focused = true;
        Compose { prompt, cli, model: TextEdit::new(starting_model(cli, recent)), picked: false, harness_open: false, models: Default::default(), browser: None, busy: false, error: None, agents: Default::default() }
    }

    fn start_on(&mut self, cli: &'static str, model: &str) {
        self.cli = cli;
        self.model = TextEdit::new(model);
    }

    pub fn label(&self) -> &'static str {
        HARNESSES.iter().find(|h| h.0 == self.cli).map_or(self.cli, |h| h.1)
    }

    pub fn ready(&self) -> bool {
        !self.busy && !self.prompt.text.trim().is_empty() && !self.model.text.trim().is_empty()
    }
}

/// Where a composer with no session to follow starts: OpenCode Zen's free model,
/// while nothing else is set up to run on.
pub(crate) fn free_start(s: &State) -> Option<(&'static str, String)> {
    let free = crate::pages::settings::free_models(s)?;
    let h = HARNESSES.iter().find(|h| h.0 == free.cli)?;
    Some((h.0, free.model.clone()))
}

/// The harness and model a new session starts on: the newest session's, then the free
/// model, then the usual first choice. One known not to be installed is passed over
/// while another choice is left.
fn start_on(s: &State) -> (&'static str, String) {
    let recent = s.sessions.sessions().iter().filter_map(|x| {
        let cli = x.latest_run.agent_cli.as_deref()?;
        Some((HARNESSES.iter().find(|h| h.0 == cli)?.0, x.latest_run.agent_model.clone()?))
    });
    let usual = HARNESSES.iter().map(|h| (h.0, h.2.to_owned()));
    let mut choices = recent.chain(free_start(s)).chain(usual).peekable();
    let first = choices.peek().cloned().expect("HARNESSES is not empty");
    choices.find(|(cli, _)| !crate::pages::settings::agent_form::tool_missing(s, cli)).unwrap_or(first)
}

/// Moves open composers off a default harness this machine turned out not to have.
pub(crate) fn prefer_installed(s: &mut State) {
    let (cli, model) = start_on(s);
    let missing = |s: &State, c: Option<&Compose>| c.is_some_and(|c| !c.picked && !c.busy && crate::pages::settings::agent_form::tool_missing(s, c.cli));
    if missing(s, s.sessions.compose.as_ref()) && let Some(c) = s.sessions.compose.as_mut() {
        c.start_on(cli, &model);
    }
    if missing(s, s.chat.page.compose.as_ref()) && let Some(c) = s.chat.page.compose.as_mut() {
        c.start_on(cli, &model);
    }
}

pub(crate) fn starting_model(cli: &str, recent: Option<(&str, &str)>) -> String {
    match recent {
        Some((c, model)) if c == cli => model.to_owned(),
        _ => HARNESSES.iter().find(|h| h.0 == cli).map_or("", |h| h.2).to_owned(),
    }
}

/// The Archived view: archived conversations, filtered by title.
pub struct Archive {
    pub query: TextEdit,
    pub list: List,
    /// The newest search asked for, so an older answer is dropped.
    asked: u64,
}

pub struct PageState {
    pub project: Option<String>,
    pub list: List,
    /// Some while the list shows archived conversations instead.
    pub archive: Option<Archive>,
    /// Archived conversations, for the footer; None until the list has loaded.
    pub archived_count: Option<u64>,
    list_loading: bool,
    list_dirty: bool,
    /// What the board last said about every card's run, so a change refreshes the list.
    board_seen: u64,
    pub open: Option<Open>,
    pub compose: Option<Compose>,
    pub diff: DiffState,
}

impl Default for PageState {
    fn default() -> Self {
        PageState {
            project: None,
            list: List::Loading,
            archive: None,
            archived_count: None,
            list_loading: false,
            list_dirty: false,
            board_seen: 0,
            open: None,
            compose: None,
            diff: drawer::changes::wrapped(DiffState::default()),
        }
    }
}

impl PageState {
    /// No conversations yet: the composer is the whole screen.
    pub fn alone(&self) -> bool {
        matches!(&self.list, List::Ready(rows) if rows.is_empty()) && self.open.is_none()
    }

    pub fn sessions(&self) -> &[ProjectSession] {
        match &self.list {
            List::Ready(v) => v,
            _ => &[],
        }
    }
}

pub enum Msg {
    Listed { project: String, result: Result<SessionList, String> },
    Detail { feature: String, read: u64, result: Result<(FeatureDetail, Conversation, Vec<AgentProfile>), bento_client::Error> },
    Changes { feature: String, result: Result<FeatureChanges, String> },
    Artifacts { feature: String, result: Result<Vec<bento_client::RunArtifact>, String> },
    Run { run: String, update: RunUpdate },
    /// A message a part of a view sent (`view::answer`), which the composer never held.
    Answered { feature: String, text: String, result: Result<bento_client::MessageResult, String> },
    /// `typed` is the composer's text as sent, `text` the message once a `/agent-<name>` is taken off.
    Sent { feature: String, typed: String, text: String, result: Result<MessageResult, String> },
    /// `/agent-<name>` in a workstream started a thread on that agent.
    ThreadStarted { feature: String, typed: String, agent: String, result: Result<StartedSession, String> },
    Stopped { feature: String, result: Result<Option<InterruptResult>, String> },
    /// The second field names the agent a new workstream's first message started a thread on.
    Started(Result<StartedSession, String>, Option<String>),
    CanPublish(Option<bool>),
    PullStates { screen: Screen, feature: String, read_at: Instant, states: Option<Vec<bento_client::PullRequestState>> },
    Published { feature: String, result: Result<Published, String> },
    ArchiveListed { project: String, asked: u64, result: Result<Vec<ProjectSession>, String> },
    Archived { feature: String, archived: bool, result: Result<(), String> },
}

/// What the open conversation shows once the server answered a message. False when it was
/// refused.
fn took(s: &mut State, feature: &str, shown: String, result: Result<bento_client::MessageResult, String>) -> bool {
    let Some(o) = page!(s).open.as_mut() else { return true };
    o.busy = false;
    match result {
        Ok(sent) => {
            o.transcript.follow_after_send = true;
            // A live delivery echoes back through the stream; anything else shows now.
            if sent.live != Some(true) {
                o.transcript.sent.push(shown);
            }
            load_detail(s, feature);
            refresh_list(s);
            true
        }
        Err(e) => {
            o.problem = Some(e);
            false
        }
    }
}

/// The server answered a message a part of a view sent. The person may have left for the
/// other page meanwhile, and the conversation there must not stay busy.
fn answered(s: &mut State, feature: &str, text: String, result: Result<bento_client::MessageResult, String>) {
    let live = result.as_ref().is_ok_and(|sent| sent.live == Some(true));
    let settle = |page: &mut PageState| {
        if let Some(o) = page.open.as_mut().filter(|o| o.feature == feature) {
            o.busy = false;
            // A live delivery stays the answer until the stream or a read shows it.
            if !live {
                o.transcript.answering = None;
            }
        }
    };
    settle(&mut s.sessions);
    settle(&mut s.chat.page);
    if page!(s).open.as_ref().is_some_and(|o| o.feature == feature) {
        took(s, feature, text, result);
    }
}

/// The page whose conversation is showing.
pub fn showing(s: &State) -> &PageState {
    if s.screen == Screen::Project { &s.chat.page } else { &s.sessions }
}

/// The new conversation's form, while it is open.
pub fn compose_of(s: &mut State) -> Option<&mut Compose> {
    page!(s).compose.as_mut()
}

/// The open conversation, when it is `feature`.
pub fn open_of<'a>(s: &'a mut State, feature: &str) -> Option<&'a mut Open> {
    page!(s).open.as_mut().filter(|o| o.feature == feature)
}

fn home(s: &State) -> Screen {
    if s.screen == Screen::Project { Screen::Project } else { Screen::Sessions }
}

pub fn enter(s: &mut State) {
    let project = s.project.clone();
    let p = &mut page!(s);
    if p.project != project {
        *p = PageState { project, ..PageState::default() };
    }
    page!(s).board_seen = board_signature(s);
    refresh_list(s);
    if let Some(feature) = page!(s).open.as_ref().map(|o| o.feature.clone()) {
        if let Some(o) = page!(s).open.as_mut() {
            o.streaming = None;
        }
        // Its old stream would otherwise race the new one's replay with the same lines.
        s.conn.release(home(s), Some("run"));
        load_detail(s, &feature);
    }
}

pub fn leave(s: &mut State) {
    if let Some(o) = page!(s).open.as_mut() {
        o.streaming = None;
    }
}

/// Coalesces: a refresh asked for while one is in flight runs once, after it.
fn refresh_list(s: &mut State) {
    if s.screen == Screen::Project {
        return crate::pages::project::refresh(s);
    }
    let Some(project) = s.project.clone() else { return };
    let p = &mut page!(s);
    if p.list_loading {
        p.list_dirty = true;
        return;
    }
    p.list_loading = true;
    p.list_dirty = false;
    let spawned = s.conn.spawn(move |c| Msg::Listed { result: c.list_sessions(&project).map_err(err), project });
    if !spawned {
        page!(s).list_loading = false;
    }
}

/// Shows the Archived view, or goes back to the conversations.
pub fn toggle_archive(s: &mut State) {
    if page!(s).archive.take().is_some() {
        return;
    }
    let mut query = TextEdit::new("");
    query.focused = true;
    page!(s).archive = Some(Archive { query, list: List::Loading, asked: 0 });
    load_archive(s);
}

pub fn load_archive(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    let Some(a) = page!(s).archive.as_mut() else { return };
    a.asked += 1;
    let (asked, query) = (a.asked, a.query.text.trim().to_owned());
    s.conn.spawn(move |c| Msg::ArchiveListed { result: c.list_archived_sessions(&project, &query).map_err(err), project, asked });
}

/// Archives or restores a conversation. Its row leaves the list it was in at once; the
/// server's answer refreshes both.
pub fn set_archived(s: &mut State, feature: &str, archived: bool) {
    let p = &mut page!(s);
    let from = if archived { Some(&mut p.list) } else { p.archive.as_mut().map(|a| &mut a.list) };
    if let Some(List::Ready(rows)) = from {
        rows.retain(|r| r.feature_id != feature);
    }
    if let Some(n) = p.archived_count.as_mut() {
        *n = if archived { *n + 1 } else { n.saturating_sub(1) };
    }
    if archived && p.open.as_ref().is_some_and(|o| o.feature == feature) {
        close(s);
    }
    let f = feature.to_owned();
    s.conn.spawn(move |c| {
        let result = if archived { c.archive_session(&f) } else { c.unarchive_session(&f) };
        Msg::Archived { result: result.map(|_| ()).map_err(err), feature: f, archived }
    });
}

pub(crate) fn load_detail(s: &mut State, feature: &str) {
    let Some(read) = page!(s).open.as_mut().filter(|o| o.feature == feature).map(|o| o.transcript.ask()) else { return };
    let feature = feature.to_owned();
    s.conn.spawn(move |c| {
        let result = c.get_feature(&feature).and_then(|d| Ok((d, c.conversation(&feature)?, c.profiles()?)));
        Msg::Detail { feature, read, result }
    });
}

fn load_changes(s: &mut State, feature: &str) {
    let f = feature.to_owned();
    s.conn.spawn(move |c| Msg::Changes { result: c.feature_changes(&f).map_err(err), feature: f });
    load_artifacts(s, feature);
}

fn load_artifacts(s: &mut State, feature: &str) {
    let feature = feature.to_owned();
    s.conn.spawn(move |c| Msg::Artifacts { result: c.feature_artifacts(&feature).map_err(err), feature });
}

pub fn open_session(s: &mut State, feature: &str) {
    page!(s).compose = None;
    if page!(s).open.as_ref().is_some_and(|o| o.feature == feature) {
        return;
    }
    s.conn.release(home(s), Some("run"));
    // What the reader shows came from the conversation being left.
    s.reader.close();
    // The details show for each conversation opened; hiding them lasts while it stays open.
    if s.screen == Screen::Project {
        s.chat.side.list.set_open(true);
    } else {
        s.session_inspector.set_open(true);
    }
    page!(s).open = Some(Open::new(feature));
    crate::agent_command::load(s);
    page!(s).diff = drawer::changes::wrapped(DiffState::default());
    load_detail(s, feature);
    load_changes(s, feature);
    s.conn.spawn(|c| Msg::CanPublish(c.github_status().ok().map(|g| g.can_publish)));
}

pub fn publish(s: &mut State) {
    let Some(o) = page!(s).open.as_mut() else { return };
    if o.publishing || o.publish_refusal().is_some() {
        return;
    }
    o.publishing = true;
    o.notes.clear();
    let feature = o.feature.clone();
    if s.conn.spawn(move |c| Msg::Published { result: c.publish_feature(&feature).map_err(err), feature }) {
        s.toast("Creating the pull request. It will show up here shortly.");
    } else if let Some(o) = page!(s).open.as_mut() {
        o.publishing = false;
    }
}

pub fn close(s: &mut State) {
    s.conn.release(home(s), Some("run"));
    page!(s).open = None;
    page!(s).compose = None;
}

pub fn compose(s: &mut State) {
    let (cli, model) = start_on(s);
    s.conn.release(home(s), Some("run"));
    page!(s).open = None;
    page!(s).compose = Some(Compose::new(Some((cli, &model))));
    crate::agent_command::load(s);
    crate::pages::settings::agents::load_tools(s);
}

pub fn pick_harness(s: &mut State, label: &str) {
    let Some(c) = page!(s).compose.as_mut() else { return };
    c.harness_open = false;
    if let Some(h) = HARNESSES.iter().find(|h| h.1 == label) {
        c.cli = h.0;
        c.picked = true;
        let recent = page!(s).sessions().first().map(|x| (x.latest_run.agent_cli.clone(), x.latest_run.agent_model.clone()));
        let recent = recent.as_ref().and_then(|(c, m)| Some((c.as_deref()?, m.as_deref()?)));
        let model = match free_start(s) {
            Some((cli, model)) if cli == h.0 && recent.is_none_or(|(c, _)| c != h.0) => model,
            _ => starting_model(h.0, recent),
        };
        if let Some(c) = page!(s).compose.as_mut() {
            c.model = TextEdit::new(model);
        }
        crate::pages::settings::agents::load_tools(s);
    }
}

pub fn start(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    let missing = showing(s).compose.as_ref().is_some_and(|c| {
        let named = (s.screen != Screen::Project).then(|| crate::agent_command::agent_in(&c.prompt.text, crate::agent_command::profiles(s))).flatten();
        let cli = named.map_or(c.cli, |p| p.cli.as_str());
        crate::pages::settings::agent_form::tool_missing(s, cli)
    });
    if !page!(s).compose.as_ref().is_some_and(|c| c.ready()) || missing {
        return;
    }
    let typed = showing(s).compose.as_ref().map(|c| c.prompt.text.trim().to_owned()).unwrap_or_default();
    let has_files = crate::attach::has_files(s, crate::attach::Target::Compose);
    let profiles = crate::agent_command::profiles(s);
    if let Some(problem) = crate::agent_command::refusal(&typed, profiles, has_files) {
        page!(s).compose.as_mut().expect("the composer is open").error = Some(problem);
        return;
    }
    let named = match crate::agent_command::named(&typed, profiles) {
        crate::agent_command::Named::Agent(p, rest) => Some((p.id.clone(), p.cli.clone(), p.model.clone(), rest.to_owned(), p.name.clone())),
        _ => None,
    };
    let chat = s.screen == Screen::Project;
    let agent = named.as_ref().map(|n| n.4.clone()).filter(|_| chat);
    let attachments = crate::attach::outgoing(s, crate::attach::Target::Compose);
    let Some(c) = page!(s).compose.as_mut() else { return };
    let mut input = NewSession { cli: c.cli.to_owned(), model: c.model.text.trim().to_owned(), prompt: typed.clone(), title: None, attachments, agent_profile_id: None, browser: c.browser };
    // In a workstream the pickers choose the coordinator, and the named agent takes the message as a thread.
    if let Some((id, cli, model, rest, _)) = named {
        input = if chat { NewSession { agent_profile_id: Some(id), ..input } } else { NewSession { cli, model, prompt: rest, agent_profile_id: Some(id), ..input } };
    }
    c.busy = true;
    c.error = None;
    let event = if chat { "workstream_started" } else { "session_started" };
    let mut props = crate::telemetry::agent(&input.cli, &input.model);
    props["agent_command"] = input.agent_profile_id.is_some().into();
    props["files"] = input.attachments.len().into();
    let started = s.conn.spawn(move |client| {
        let result = if chat {
            let NewSession { prompt, cli, model, attachments, agent_profile_id, browser, .. } = input;
            client.start_project_chat(&project, &bento_client::NewChat { prompt, cli, model, attachments, agent_profile_id, browser })
        } else {
            client.start_session(&project, &input)
        };
        if result.is_ok() {
            crate::telemetry::capture(event, props);
        }
        Msg::Started(result.map_err(err), agent)
    });
    if !started
        && let Some(c) = page!(s).compose.as_mut()
    {
        c.busy = false;
    }
}

pub fn send(s: &mut State) {
    let has_files = crate::attach::has_files(s, crate::attach::Target::Session);
    let Some(o) = showing(s).open.as_ref() else { return };
    let typed = o.composer.text.trim().to_owned();
    if (typed.is_empty() && !has_files) || o.busy {
        return;
    }
    let profiles = crate::agent_command::profiles(s);
    if let Some(problem) = crate::agent_command::refusal(&typed, profiles, has_files) {
        page!(s).open.as_mut().expect("a session is open").problem = Some(problem);
        return;
    }
    let (agent, text) = match crate::agent_command::named(&typed, profiles) {
        crate::agent_command::Named::Agent(p, rest) => (Some((p.id.clone(), p.name.clone())), rest.to_owned()),
        _ => (None, typed.clone()),
    };
    let named_agent = agent.as_ref().and_then(|(id, _)| profiles.iter().find(|p| &p.id == id)).map(|p| crate::telemetry::agent(&p.cli, &p.model));
    let thread = agent.is_some() && s.screen == Screen::Project;
    let session = crate::pages::project::shown(&s.chat).map(|c| c.id.clone());
    let project = s.project.clone();
    let files = crate::attach::outgoing(s, crate::attach::Target::Session);
    let Some(o) = page!(s).open.as_mut() else { return };
    o.busy = true;
    o.problem = None;
    let feature = o.feature.clone();
    let spawned = match (agent, thread, session, project) {
        (Some((id, name)), true, Some(session), Some(project)) => s.conn.spawn(move |c| {
            let input = bento_client::NewChatThread { session, agent_profile_id: id, prompt: text, attachments: files };
            let result = c.start_chat_thread(&project, &input).map_err(err);
            if result.is_ok() {
                crate::telemetry::capture("thread_started", named_agent.unwrap_or_default());
            }
            Msg::ThreadStarted { result, feature, typed, agent: name }
        }),
        (Some(_), true, ..) => {
            page!(s).open.as_mut().expect("a session is open").problem = Some("This workstream is still starting. Send it again in a moment.".into());
            false
        }
        (agent, ..) => s.conn.spawn(move |c| Msg::Sent {
            result: c.message_feature(&feature, &text, &files, agent.as_ref().map(|a| a.0.as_str())).map_err(err),
            feature,
            typed,
            text,
        }),
    };
    if !spawned && let Some(o) = page!(s).open.as_mut() {
        o.busy = false;
    }
}

/// Sends `words` as the person's message, leaving the composer as it is. False when nothing
/// was sent.
pub fn answer(s: &mut State, words: String) -> bool {
    let Some(o) = page!(s).open.as_mut().filter(|o| !o.busy) else { return false };
    o.busy = true;
    o.problem = None;
    let feature = o.feature.clone();
    let sent = s.conn.spawn(move |c| Msg::Answered { result: c.message_feature(&feature, &words, &[], None).map_err(err), feature, text: words });
    if !sent && let Some(o) = page!(s).open.as_mut() {
        o.busy = false;
    }
    sent
}

pub fn stop(s: &mut State, now: f64) {
    let Some(o) = page!(s).open.as_mut() else { return };
    let Some(run) = o.latest_run().filter(|r| r.status.is_active()).map(|r| r.id.clone()) else { return };
    let does = o.stop_does();
    if does == StopDoes::None || o.busy {
        return;
    }
    o.busy = true;
    o.problem = None;
    if does == StopDoes::Interrupt {
        o.turn.interrupt_sent = Some(now);
    }
    let feature = o.feature.clone();
    s.conn.spawn(move |c| {
        let result = match does {
            StopDoes::Interrupt => c.interrupt_run(&run).map(Some),
            _ => c.cancel_run(&run).map(|_| None),
        };
        Msg::Stopped { feature, result: result.map_err(err) }
    });
}

fn follow(s: &mut State, run: &str, agent: String, continues: bool) {
    let home = home(s);
    let held = s.conn.holds(home, "run");
    let Some(client) = s.conn.client.clone() else { return };
    let Some(o) = page!(s).open.as_mut() else { return };
    if o.streaming.as_deref() == Some(run) && held {
        return;
    }
    o.transcript.live = Some(Block { agent, status: RunStatus::Running, continues, entries: Vec::new() });
    o.transcript.draft.clear();
    o.turn = Turn::default();
    o.live_tokens = 0;
    o.streaming = Some(run.to_owned());
    let (bus, id) = (s.conn.bus.clone(), run.to_owned());
    match client.stream_run(run, 0, move |update| bus.send(Msg::Run { run: id.clone(), update })) {
        Ok(h) => s.conn.hold(home, "run", h),
        Err(e) => {
            if let Some(o) = page!(s).open.as_mut() {
                o.streaming = None;
            }
            s.toast(err(e));
        }
    }
}

fn tokens_of(e: &AgentEvent) -> u64 {
    match e {
        AgentEvent::Result { input_tokens, output_tokens, .. } => input_tokens.unwrap_or(0) + output_tokens.unwrap_or(0),
        _ => 0,
    }
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        // Only the Sessions page asks for the list, and its answer can arrive while another page shows.
        Msg::Listed { project, .. } if s.project.as_deref() != Some(&project) => s.sessions.list_loading = false,
        Msg::Listed { result, .. } => {
            let p = &mut s.sessions;
            p.list_loading = false;
            match result {
                Ok(listed) => {
                    p.list = List::Ready(listed.sessions);
                    p.archived_count = Some(listed.archived_count);
                    if p.alone() && p.compose.is_none() {
                        let (cli, model) = start_on(s);
                        s.sessions.compose = Some(Compose::new(Some((cli, &model))));
                        crate::agent_command::load(s);
                        crate::pages::settings::agents::load_tools(s);
                    }
                }
                // A stale list beats an empty one; only a first load becomes an error.
                Err(e) => match p.list {
                    List::Ready(_) => s.toast(e),
                    _ => p.list = List::Failed(e),
                },
            }
            // Entering the page asks again, so a refresh nobody would see can wait for that.
            if s.sessions.list_dirty && s.screen == Screen::Sessions {
                refresh_list(s);
            }
        }
        Msg::Detail { feature, read, .. } if page!(s).open.as_ref().is_none_or(|o| o.feature != feature || !o.transcript.current(read)) => {}
        Msg::Detail { result: Err(e), .. } => {
            let Some(o) = page!(s).open.as_mut() else { return };
            o.transcript.loading = false;
            if e.is_not_found() {
                o.deleted = true;
            } else if o.detail.is_none() {
                o.error = Some(err(e));
            } else {
                s.toast(err(e));
            }
        }
        Msg::Detail { result: Ok((detail, conversation, profiles)), .. } => {
            let Some(o) = page!(s).open.as_mut() else { return };
            o.error = None;
            let t = &mut o.transcript;
            t.loading = false;
            t.blocks = conversation
                .blocks
                .iter()
                .map(|b| Block { agent: b.agent_name.clone(), status: b.status, continues: b.continues, entries: data::entries_at(&b.events, &b.recorded_at) })
                .collect();
            o.tokens = conversation.blocks.iter().flat_map(|b| &b.events).map(tokens_of).sum();
            t.pending = conversation.pending.iter().map(|p| p.text.clone()).collect();
            t.sent.clear();
            t.answering = None;
            o.profiles = profiles;
            let newest = data::active_run(&detail, &conversation).map(|r| (r.id.clone(), r.agent_profile_id.clone(), r.continues));
            o.detail = Some(detail);
            let (feature, asking) = (o.feature.clone(), newest.as_ref().map(|(run, ..)| run.clone()));
            crate::screens::card::follow_session(s, &feature, asking.as_deref());
            crate::skills::load_suggested(s, &feature);
            let Some(o) = page!(s).open.as_mut() else { return };
            match newest {
                Some((run, profile, continues)) => {
                    let agent = o.agent(&profile).map(|a| a.name.clone()).unwrap_or_default();
                    follow(s, &run, agent, continues);
                }
                None => {
                    o.transcript.live = None;
                    o.streaming = None;
                    o.turn.interrupt_sent = None;
                    s.conn.release(home(s), Some("run"));
                }
            }
        }
        Msg::Changes { feature, .. } if page!(s).open.as_ref().is_none_or(|o| o.feature != feature) => {}
        Msg::Changes { result, .. } => {
            let p = &mut page!(s);
            let Some(o) = p.open.as_mut() else { return };
            match result {
                Ok(changes) => {
                    drawer::changes::show(&mut p.diff, &changes);
                    o.changes = Some(changes);
                    if !o.has_diff() {
                        o.pane = Pane::Conversation;
                    }
                }
                // Absent changes degrade the inspector, not the conversation.
                Err(_) => o.changes = None,
            }
        }
        Msg::Artifacts { feature, .. } if page!(s).open.as_ref().is_none_or(|o| o.feature != feature) => {}
        Msg::Artifacts { result, .. } => {
            let Some(o) = page!(s).open.as_mut() else { return };
            // A failed refresh keeps the list on screen.
            if let Ok(list) = result {
                o.artifacts = Some(list);
            }
        }
        Msg::Run { run, .. } if page!(s).open.as_ref().is_none_or(|o| o.streaming.as_deref() != Some(&run)) => {}
        Msg::Run { update, .. } => {
            let Some(o) = page!(s).open.as_mut() else { return };
            match update {
                RunUpdate::Event { event, recorded_at, .. } => {
                    if matches!(&event, AgentEvent::Message { role: MessageRole::Assistant, .. } | AgentEvent::Result { .. }) {
                        o.transcript.draft.clear();
                    }
                    o.turn.on_event(&event);
                    o.live_tokens += tokens_of(&event);
                    if let Some(live) = o.transcript.live.as_mut() {
                        model::push_recorded(&mut live.entries, &event, recorded_at.as_deref());
                    }
                    let feature = o.feature.clone();
                    if matches!(event, AgentEvent::Media { .. }) {
                        load_artifacts(s, &feature);
                    }
                    crate::skills::on_event(s, &feature, &event);
                    crate::screens::card::session_event(s, &event);
                }
                RunUpdate::Delta(d) if d.channel == "text" => model::splice_draft(&mut o.transcript.draft, d.offset, &d.text),
                RunUpdate::Turn(turn) => {
                    o.turn.on_turn(turn);
                    // A held agent's run does not end with its turn, so what the turn committed is read here.
                    if turn == TurnState::Waiting {
                        let feature = o.feature.clone();
                        load_changes(s, &feature);
                    }
                }
                RunUpdate::Done { .. } => {
                    o.streaming = None;
                    let feature = o.feature.clone();
                    s.conn.release(home(s), Some("run"));
                    load_detail(s, &feature);
                    load_changes(s, &feature);
                    refresh_list(s);
                }
                RunUpdate::Ended(e) => {
                    o.streaming = None;
                    s.toast(err(e));
                }
                _ => {}
            }
        }
        Msg::ThreadStarted { feature, .. } if page!(s).open.as_ref().is_none_or(|o| o.feature != feature) => {}
        Msg::ThreadStarted { typed, agent, result, .. } => {
            let Some(o) = page!(s).open.as_mut() else { return };
            o.busy = false;
            match result {
                Ok(started) => {
                    if o.composer.text.trim() == typed {
                        o.composer.clear();
                    }
                    crate::attach::clear(s, crate::attach::Target::Session);
                    s.toast(format!("Started a thread on {agent}."));
                    crate::pages::project::refresh(s);
                    crate::data::refetch_board(s);
                    crate::pages::project::open_thread(s, &started.feature_id);
                }
                Err(e) => o.problem = Some(e),
            }
        }
        Msg::Sent { feature, .. } if page!(s).open.as_ref().is_none_or(|o| o.feature != feature) => {}
        Msg::Sent { feature, typed, text, result } => {
            let shown = result.is_ok().then(|| crate::attach::sent_line(s, crate::attach::Target::Session, text.clone()));
            if shown.is_some() {
                crate::attach::clear(s, crate::attach::Target::Session);
                if let Some(o) = page!(s).open.as_mut().filter(|o| o.composer.text.trim() == typed) {
                    o.composer.clear();
                }
            }
            took(s, &feature, shown.unwrap_or(text), result);
        }
        Msg::Answered { feature, text, result } => answered(s, &feature, text, result),
        Msg::PullStates { screen, feature, read_at, states } => {
            let page = if screen == Screen::Project { &mut s.chat.page } else { &mut s.sessions };
            if let Some(o) = page.open.as_mut().filter(|o| o.feature == feature && o.pulls_read_at == Some(read_at)) && let Some(states) = states {
                o.pull_states = states;
            }
        }
        Msg::CanPublish(can) => {
            if let Some(o) = page!(s).open.as_mut() {
                o.can_publish = can;
            }
        }
        Msg::Published { feature, result } => {
            let open = page!(s).open.as_mut().filter(|o| o.feature == feature);
            let p = match result {
                Ok(p) => p,
                Err(e) => {
                    if let Some(o) = open {
                        o.publishing = false;
                    }
                    s.toast(e);
                    return;
                }
            };
            if let Some(note) = crate::screens::card::pulls::publish_toast(&p) {
                s.toast(note);
            }
            if let Some(o) = page!(s).open.as_mut().filter(|o| o.feature == feature) {
                o.publishing = false;
                o.notes = crate::screens::card::pulls::publish_notes(&p);
                // Merge rather than replace: a repository with no new commits is not in this answer.
                if let Some(d) = o.detail.as_mut() {
                    for pr in &p.published {
                        d.pull_requests.retain(|x| x.url != pr.url);
                        d.pull_requests.push(bento_client::PullRequest { name: pr.name.clone(), number: pr.pr_number, url: pr.url.clone() });
                    }
                }
                load_detail(s, &feature);
            }
            data::refetch_board(s);
        }
        Msg::Stopped { feature, .. } if page!(s).open.as_ref().is_none_or(|o| o.feature != feature) => {}
        Msg::Stopped { feature, result } => {
            let Some(o) = page!(s).open.as_mut() else { return };
            o.busy = false;
            match result {
                Ok(Some(r)) if !r.interrupted => o.turn.interrupt_sent = None,
                Ok(Some(_)) => {}
                Ok(None) => {
                    load_detail(s, &feature);
                    refresh_list(s);
                }
                Err(e) => {
                    o.turn.interrupt_sent = None;
                    o.problem = Some(e);
                }
            }
        }
        Msg::ArchiveListed { project, asked, result } => {
            if s.project.as_deref() != Some(&project) {
                return;
            }
            let Some(a) = s.sessions.archive.as_mut().filter(|a| a.asked == asked) else { return };
            match result {
                Ok(rows) => a.list = List::Ready(rows),
                Err(e) => match a.list {
                    List::Ready(_) => s.toast(e),
                    _ => a.list = List::Failed(e),
                },
            }
        }
        Msg::Archived { feature, archived, result } => {
            if let Err(e) = result {
                s.toast(e);
            } else if !archived && let Some(o) = page!(s).open.as_ref().filter(|o| o.feature == feature) {
                let feature = o.feature.clone();
                load_detail(s, &feature);
            }
            refresh_list(s);
            load_archive(s);
        }
        Msg::Started(result, agent) => {
            if result.is_ok() {
                crate::attach::clear(s, crate::attach::Target::Compose);
            }
            let Some(c) = page!(s).compose.as_mut() else { return };
            match result {
                Ok(started) => {
                    page!(s).compose = None;
                    refresh_list(s);
                    open_session(s, &started.feature_id);
                    if s.screen == Screen::Project {
                        crate::pages::project::started(s, &started.feature_id);
                        match (started.thread, agent) {
                            (Some(bento_client::StartedThread { feature_id: Some(thread), .. }), Some(agent)) => {
                                s.toast(format!("Started a thread on {agent}."));
                                crate::data::refetch_board(s);
                                crate::pages::project::open_thread(s, &thread);
                            }
                            (Some(bento_client::StartedThread { error: Some(e), .. }), _) => s.toast(e),
                            _ => {}
                        }
                    }
                }
                Err(e) => {
                    c.busy = false;
                    c.error = Some(e);
                }
            }
        }
    }
}

/// Every card's newest run, as the board last fetched it. A change here is
/// the signal to refresh the list without a second stream.
fn board_signature(s: &State) -> u64 {
    let mut h = DefaultHasher::new();
    for c in s.lanes.iter().flat_map(|l| &l.cards) {
        (&c.id, &c.title, &c.run_id, c.run_status.map(|r| r as u8)).hash(&mut h);
    }
    h.finish()
}

pub fn poll(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    if !matches!(s.screen, Screen::Sessions | Screen::Project) {
        return false;
    }
    let mut changed = false;
    if let Some(o) = page!(s).open.as_mut() {
        let (settled, next) = o.turn.settle(t);
        changed |= settled;
        if let Some(next) = next {
            tx.wake_after(std::time::Duration::from_secs_f64(next));
        }
    }
    poll_pull_states(s, tx);
    let seen = board_signature(s);
    if seen != page!(s).board_seen {
        page!(s).board_seen = seen;
        refresh_list(s);
        // The open card's run moved on the board: a new run, or one this page is not following.
        if let Some(o) = showing(s).open.as_ref()
            && let Some(card) = s.card(&o.feature)
        {
            let following = o.streaming.is_some() && card.run_id == o.streaming;
            let known = card.run_id.as_deref() == o.latest_run().map(|r| r.id.as_str()) && card.run_status == o.latest_run().map(|r| r.status);
            if !following && !known {
                let feature = o.feature.clone();
                load_detail(s, &feature);
                load_changes(s, &feature);
            }
        }
        changed = true;
    }
    changed
}

fn poll_pull_states(s: &mut State, tx: &mut Tx) {
    let Some(o) = showing(s).open.as_ref().filter(|o| !o.deleted) else { return };
    let Some(d) = &o.detail else { return };
    if d.pull_requests.iter().all(|pr| o.pr_merged(&pr.url)) && d.pull_request_history.iter().all(|pr| o.pr_merged(&pr.url)) {
        return;
    }
    let read_at = Instant::now();
    let every = Duration::from_secs(30);
    if let Some(wait) = o.pulls_read_at.and_then(|at| every.checked_sub(at.elapsed())).filter(|wait| !wait.is_zero()) {
        tx.wake_after(wait);
        return;
    }
    let screen = s.screen;
    let feature = o.feature.clone();
    if s.conn.spawn(move |c| Msg::PullStates { screen, states: c.pull_request_status(&feature).ok(), feature, read_at }) {
        if let Some(o) = page!(s).open.as_mut() {
            o.pulls_read_at = Some(read_at);
        }
        tx.wake_after(every);
    }
}

pub fn on_key(s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if ev.key == Key::Escape {
        if let Some(c) = &showing(s).compose {
            if c.harness_open || c.busy || !c.prompt.text.trim().is_empty() || showing(s).alone() {
                return false;
            }
            page!(s).compose = None;
            return true;
        }
        if showing(s).open.is_some() {
            close(s);
            return true;
        }
        if s.screen == Screen::Sessions && page!(s).archive.take().is_some() {
            return true;
        }
        return false;
    }
    if showing(s).open.as_ref().is_some_and(|o| o.pane == Pane::Changes) {
        return page!(s).diff.key(ev, tx);
    }
    false
}

/// "Code Reviewer" wears CR, the way a chat list draws its contacts.
pub fn initials(name: &str) -> String {
    let s: String = name.split_whitespace().filter_map(|w| w.chars().next()).take(2).collect::<String>().to_uppercase();
    if s.is_empty() { "A".into() } else { s }
}

pub fn run_words(status: RunStatus) -> &'static str {
    match status {
        RunStatus::Queued => "waiting to start",
        RunStatus::Starting => "starting",
        RunStatus::Running => "working",
        RunStatus::Succeeded => "finished",
        RunStatus::Failed => "failed",
        RunStatus::Cancelled => "stopped",
        RunStatus::Unknown => "",
    }
}

/// Seconds since the epoch for an ISO 8601 UTC stamp such as `2026-11-27T10:00:00.000Z`.
pub fn unix_of(iso: &str) -> Option<i64> {
    let (date, time) = iso.split_once('T')?;
    let mut d = date.split('-').map(|p| p.parse::<i64>());
    let (y, m, day) = (d.next()?.ok()?, d.next()?.ok()?, d.next()?.ok()?);
    let mut t = time.trim_end_matches('Z').split(':');
    let (h, min) = (t.next()?.parse::<i64>().ok()?, t.next()?.parse::<i64>().ok()?);
    let sec = t.next().and_then(|s| s.split('.').next()?.parse::<i64>().ok()).unwrap_or(0);
    // Days from civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some((era * 146_097 + doe - 719_468) * 86_400 + h * 3600 + min * 60 + sec)
}

pub fn now_unix() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

/// "now", "4m", "2h", "yesterday", "3d", then the date.
pub fn ago(iso: &str, now: i64) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let Some(at) = unix_of(iso) else { return String::new() };
    let d = (now - at).max(0);
    match d {
        0..60 => "now".into(),
        60..3600 => format!("{}m", d / 60),
        3600..86_400 => format!("{}h", d / 3600),
        86_400..172_800 => "yesterday".into(),
        172_800..604_800 => format!("{}d", d / 86_400),
        _ => {
            let (_, rest) = iso.split_once('-').unwrap_or_default();
            let mut p = rest.split(['-', 'T']);
            let m = p.next().and_then(|m| m.parse::<usize>().ok()).unwrap_or(1).clamp(1, 12);
            let day = p.next().and_then(|d| d.parse::<u32>().ok()).unwrap_or(1);
            format!("{} {day}", MONTHS[m - 1])
        }
    }
}

/// 64.6K, 1.2M.
pub fn token_count(n: u64) -> String {
    match n {
        0..1000 => n.to_string(),
        1000..1_000_000 => format!("{:.1}K", n as f64 / 1000.0),
        _ => format!("{:.1}M", n as f64 / 1_000_000.0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn run(status: &str, live: Option<bool>, role: Option<&str>) -> bento_client::AgentRun {
        serde_json::from_value(json!({"id": "r", "featureId": "f", "agentProfileId": "a", "status": status, "liveSession": live, "role": role})).unwrap()
    }

    fn open(cli: &str, r: bento_client::AgentRun) -> Open {
        let mut o = Open::new("f");
        o.profiles = serde_json::from_value(json!([{"id": "a", "name": "Agent", "cli": cli, "model": "m"}])).unwrap();
        let mut d: FeatureDetail = serde_json::from_value(json!({"id": "f", "projectId": "p", "title": "t", "status": "active"})).unwrap();
        d.runs = vec![r];
        o.detail = Some(d);
        o
    }

    #[test]
    fn stop_interrupts_a_working_live_agent_rests_while_it_waits_and_ends_the_rest() {
        let mut o = open("claude-code", run("running", Some(true), Some("stage")));
        assert_eq!(o.stop_does(), StopDoes::Interrupt);
        o.turn.from_events = false;
        assert_eq!(o.stop_does(), StopDoes::None);
        o.turn.on_turn(TurnState::Working);
        assert_eq!(o.stop_does(), StopDoes::Interrupt);
        o.turn.interrupt_sent = Some(1.0);
        assert_eq!(o.stop_does(), StopDoes::None);
        assert_eq!(open("fake", run("running", Some(true), None)).stop_does(), StopDoes::End);
        assert_eq!(open("claude-code", run("running", Some(false), None)).stop_does(), StopDoes::End);
        assert_eq!(open("claude-code", run("running", Some(true), Some("judge"))).stop_does(), StopDoes::End);
        assert_eq!(open("claude-code", run("succeeded", Some(true), None)).stop_does(), StopDoes::None);
    }

    #[test]
    fn live_kind_follows_the_runs_record() {
        assert_eq!(open("codex", run("running", None, None)).live_kind(), None);
        assert_eq!(open("codex", run("running", Some(true), None)).live_kind(), Some("steer"));
        assert_eq!(open("claude-code", run("running", None, None)).live_kind(), Some("queue"));
        assert_eq!(open("claude-code", run("running", Some(false), None)).live_kind(), None);
        assert_eq!(open("fake", run("running", Some(true), None)).live_kind(), None);
    }

    #[test]
    fn times_read_as_a_chat_list_does() {
        let at = unix_of("2026-11-27T10:00:00.000Z").unwrap();
        assert_eq!(at, 1_795_773_600);
        assert_eq!(ago("2026-11-27T10:00:00.000Z", at + 30), "now");
        assert_eq!(ago("2026-11-27T10:00:00.000Z", at + 240), "4m");
        assert_eq!(ago("2026-11-27T10:00:00.000Z", at + 7200), "2h");
        assert_eq!(ago("2026-11-27T10:00:00.000Z", at + 90_000), "yesterday");
        assert_eq!(ago("2026-11-27T10:00:00.000Z", at + 3 * 86_400), "3d");
        assert_eq!(ago("2026-07-29T23:42:00Z", at), "Jul 29");
        assert_eq!(token_count(64_612), "64.6K");
        assert_eq!(token_count(512), "512");
        assert_eq!(initials("Software Engineer"), "SE");
        assert_eq!(initials(""), "A");
    }

    #[test]
    fn the_composer_starts_where_the_newest_session_did() {
        let c = Compose::new(Some(("codex", "gpt-5.5")));
        assert_eq!((c.cli, c.model.text.as_str()), ("codex", "gpt-5.5"));
        let c = Compose::new(Some(("fake", "fake-1")));
        assert_eq!((c.cli, c.model.text.as_str()), ("claude-code", "claude-sonnet-5"));
        assert!(!c.ready());
    }

    #[test]
    fn a_turn_that_ends_with_the_agent_held_reads_the_changes_again() {
        let mut s = State::new();
        s.screen = Screen::Sessions;
        s.conn.client = Some(bento_client::Client::new("http://127.0.0.1:1").unwrap());
        let mut o = open("claude-code", run("running", Some(true), Some("stage")));
        o.streaming = Some("r".into());
        s.sessions.open = Some(o);
        apply(&mut s, Msg::Run { run: "r".into(), update: RunUpdate::Turn(TurnState::Waiting) });
        let asked = (0..2).any(|_| {
            let (_, m) = s.conn.rx.recv_timeout(Duration::from_secs(5)).expect("the page asked the server");
            matches!(m, data::Msg::Sessions(Msg::Changes { .. }))
        });
        assert!(asked);
    }

    #[test]
    fn a_list_that_answers_while_another_page_shows_is_still_the_sessions_pages() {
        let mut s = State::new();
        s.project = Some("p".into());
        s.screen = Screen::Project;
        s.sessions.list_loading = true;
        apply(&mut s, Msg::Listed { project: "p".into(), result: Ok(SessionList::default()) });
        assert!(!s.sessions.list_loading, "the next visit can ask again");
        assert!(matches!(s.sessions.list, List::Ready(_)));
        assert!(matches!(s.chat.page.list, List::Loading), "a workstream has no list of its own");
        assert!(s.chat.page.compose.is_none());
    }

    #[test]
    fn a_new_session_never_defaults_to_a_missing_harness() {
        let tools = |missing: &[&str]| {
            let list: Vec<_> = HARNESSES.iter().map(|h| json!({"cli": h.0, "label": h.1, "installed": !missing.contains(&h.0)})).collect();
            serde_json::from_value::<Vec<bento_client::AgentTool>>(json!(list)).unwrap()
        };
        let session = |cli: &str, model: &str| {
            json!({"featureId": "f", "title": "t", "runCount": 1, "latestRun": {"id": "r", "status": "succeeded", "agentProfileId": "a", "agentCli": cli, "agentModel": model}})
        };
        let mut s = State::new();
        s.screen = Screen::Sessions;
        s.sessions.list = List::Ready(serde_json::from_value(json!([session("pi", "anthropic/claude-sonnet-5"), session("codex", "gpt-5.5")])).unwrap());
        compose(&mut s);
        let on = |s: &State| { let c = s.sessions.compose.as_ref().unwrap(); (c.cli, c.model.text.clone()) };
        assert_eq!(on(&s).0, "pi", "nothing said it is missing yet");

        s.settings.agents.tools = crate::pages::settings::Load::Ready(tools(&["pi"]));
        prefer_installed(&mut s);
        assert_eq!(on(&s), ("codex", "gpt-5.5".into()), "the newest session on an installed harness");

        pick_harness(&mut s, "pi");
        prefer_installed(&mut s);
        assert_eq!(on(&s).0, "pi", "a person's own pick stays");

        s.settings.agents.tools = crate::pages::settings::Load::Ready(tools(&["pi", "codex", "claude-code"]));
        compose(&mut s);
        assert_eq!(on(&s).0, "cursor", "no session's harness is here, so the first that is");
    }

    #[test]
    fn with_nothing_set_up_a_new_session_starts_on_the_free_model() {
        let mut s = State::new();
        assert_eq!(free_start(&s), None);
        s.settings.free_models = Some(bento_client::FreeModels { active: true, cli: "opencode".into(), model: "opencode/big-pickle".into() });
        assert_eq!(free_start(&s), Some(("opencode", "opencode/big-pickle".to_owned())));
        s.settings.free_models.as_mut().unwrap().active = false;
        assert_eq!(free_start(&s), None);
    }

    #[test]
    fn a_closed_pull_request_is_not_offered_an_update() {
        let updates = |name: &str| {
            let mut s = State::new();
            let (_, scene) = scenes::SCENES.iter().find(|(n, _)| *n == name).expect("the scene");
            scene(&mut s);
            s.sessions.open.as_ref().expect("an open session").updates_pr()
        };
        assert!(!updates("sessions/publish"), "nothing published yet");
        assert!(updates("sessions/published"), "unread counts as open");
        assert!(!updates("sessions/closed-pull-request"));
        assert!(updates("sessions/mixed-pull-requests"));
    }
}
