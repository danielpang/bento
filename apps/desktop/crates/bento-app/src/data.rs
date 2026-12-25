//! Everything that talks to the server or the sidecar. Work runs on threads and comes back as
//! a `Msg` on the bus; `apply` folds it into state on the UI thread, from `poll`.

use std::path::PathBuf;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use bento_client::{
    AgentEvent, Board, BoardEvent, BoardUpdate, Client, Conversation, FeatureDetail, MessageRole,
    Project, RunStatus, RunUpdate, StreamHandle,
};
use rune::Waker;

use crate::model::{self, Entry};
use crate::pages::{self, analytics, artifacts, sessions, settings, swarms};
use crate::sidecar::{self, Sidecar};
use crate::state::{Block, Phase, ProjectRow, Screen, State, Transcript, WinId};

pub enum Msg {
    Sidecar(u64, sidecar::Event),
    Projects(Result<Vec<Project>, String>),
    ProjectCreated(Result<Project, String>),
    Board { project: String, result: Result<Board, String> },
    BoardStream { project: String, update: BoardUpdate },
    Detail { feature: String, read: u64, result: Result<(FeatureDetail, Conversation), String> },
    RunStream { run: String, update: RunUpdate },
    Acted { feature: String, result: Result<(), String> },
    Sent { feature: String, text: String, result: Result<bento_client::MessageResult, String> },
    /// A message a part of a view sent (`view::answer`), which the composer never held.
    Answered { feature: String, text: String, result: Result<bento_client::MessageResult, String> },
    Sessions(sessions::Msg),
    Reader(crate::reader::Msg),
    Project(crate::pages::project::Msg),
    Artifacts(artifacts::Msg),
    Swarms(swarms::Msg),
    Analytics(analytics::Msg),
    Settings(settings::Msg),
    Card(crate::screens::card::Msg),
    Review(crate::screens::drawer::Msg),
    Onboarding(crate::screens::onboarding::Msg),
    Feedback(crate::screens::feedback::Msg),
    Skill(crate::skills::Msg),
    Media(crate::media::Msg),
    UsageSummary { until: i64, result: Result<bento_client::UsageSummary, String> },
    Backdrop(crate::backdrop::Msg),
    BrowserUse(crate::browser_use::Msg),
    Browser(crate::browser::Msg),
    Restarted(u64),
}

impl Msg {
    /// About the server or the whole app rather than one window's page.
    fn app_wide(&self) -> bool {
        matches!(
            self,
            Msg::Sidecar(..)
                | Msg::Projects(_)
                | Msg::ProjectCreated(_)
                | Msg::Settings(_)
                | Msg::Onboarding(_)
                | Msg::Media(_)
                | Msg::Backdrop(_)
                | Msg::Browser(_)
                | Msg::Restarted(_)
                | Msg::UsageSummary { .. }
        )
    }
}

impl From<crate::pages::project::Msg> for Msg {
    fn from(m: crate::pages::project::Msg) -> Msg {
        Msg::Project(m)
    }
}

impl From<crate::media::Msg> for Msg {
    fn from(m: crate::media::Msg) -> Msg {
        Msg::Media(m)
    }
}

impl From<crate::backdrop::Msg> for Msg {
    fn from(m: crate::backdrop::Msg) -> Msg {
        Msg::Backdrop(m)
    }
}

impl From<crate::reader::Msg> for Msg {
    fn from(m: crate::reader::Msg) -> Msg {
        Msg::Reader(m)
    }
}

impl From<crate::browser::Msg> for Msg {
    fn from(m: crate::browser::Msg) -> Msg {
        Msg::Browser(m)
    }
}

impl From<crate::browser_use::Msg> for Msg {
    fn from(m: crate::browser_use::Msg) -> Msg {
        Msg::BrowserUse(m)
    }
}

impl From<sessions::Msg> for Msg {
    fn from(m: sessions::Msg) -> Msg {
        Msg::Sessions(m)
    }
}

impl From<artifacts::Msg> for Msg {
    fn from(m: artifacts::Msg) -> Msg {
        Msg::Artifacts(m)
    }
}

impl From<swarms::Msg> for Msg {
    fn from(m: swarms::Msg) -> Msg {
        Msg::Swarms(m)
    }
}

impl From<analytics::Msg> for Msg {
    fn from(m: analytics::Msg) -> Msg {
        Msg::Analytics(m)
    }
}

impl From<settings::Msg> for Msg {
    fn from(m: settings::Msg) -> Msg {
        Msg::Settings(m)
    }
}

impl From<crate::screens::drawer::Msg> for Msg {
    fn from(m: crate::screens::drawer::Msg) -> Msg {
        Msg::Review(m)
    }
}

/// Carries work's results back to the UI thread, each marked with the window it was done for.
pub struct Bus {
    tx: Sender<(WinId, Msg)>,
    waker: Arc<Mutex<Option<Waker>>>,
    /// The window whose desk is current, which an unpinned bus sends for.
    current: Arc<AtomicU32>,
    pinned: Option<WinId>,
}

/// A clone is pinned to the window current as it is made, so work started in one window
/// answers there even after another window takes over.
impl Clone for Bus {
    fn clone(&self) -> Bus {
        Bus {
            tx: self.tx.clone(),
            waker: self.waker.clone(),
            current: self.current.clone(),
            pinned: Some(self.window()),
        }
    }
}

impl Bus {
    fn window(&self) -> WinId {
        self.pinned.unwrap_or_else(|| self.current.load(Ordering::Relaxed))
    }

    pub fn send(&self, m: impl Into<Msg>) {
        let _ = self.tx.send((self.window(), m.into()));
        if let Some(w) = self.waker.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            w();
        }
    }

    fn spawn(&self, work: impl FnOnce() -> Msg + Send + 'static) {
        let bus = self.clone();
        std::thread::spawn(move || bus.send(work()));
    }
}

/// The streams one window holds open: they follow what that window shows.
#[derive(Default)]
pub struct Streams {
    board_stream: Option<StreamHandle>,
    run_stream: Option<(String, StreamHandle)>,
    page_streams: Vec<(Screen, String, StreamHandle)>,
    board_loading: bool,
    board_dirty: bool,
}

/// The connection: the bus, the client once the server is up, and the streams
/// and process it owns. Fixture scenes have one with no client.
pub struct Conn {
    pub bus: Bus,
    pub(crate) rx: Receiver<(WinId, Msg)>,
    pub client: Option<Client>,
    sidecar: Option<Sidecar>,
    sidecar_gen: u64,
    streams: HashMap<WinId, Streams>,
}

impl Default for Conn {
    fn default() -> Self {
        let (tx, rx) = channel();
        Conn {
            bus: Bus { tx, waker: Arc::new(Mutex::new(None)), current: Arc::new(AtomicU32::new(0)), pinned: None },
            rx,
            client: None,
            sidecar: None,
            sidecar_gen: 0,
            streams: HashMap::new(),
        }
    }
}

impl Conn {
    pub fn set_waker(&self, waker: Waker) {
        *self.bus.waker.lock().unwrap_or_else(|e| e.into_inner()) = Some(waker);
    }

    /// Follows the current desk (`State::enter`).
    pub fn set_window(&self, id: WinId) {
        self.bus.current.store(id, Ordering::Relaxed);
    }

    /// Closes a closed window's streams.
    pub fn forget_window(&mut self, id: WinId) {
        self.streams.remove(&id);
    }

    /// The current window's streams.
    fn here(&mut self) -> &mut Streams {
        self.streams.entry(self.bus.window()).or_default()
    }

    pub fn streaming_run(&self) -> Option<&str> {
        self.streams.get(&self.bus.window())?.run_stream.as_ref().map(|(id, _)| id.as_str())
    }

    /// Closes every window's streams.
    fn close_streams(&mut self) {
        self.streams.clear();
    }

    pub fn shutdown(&mut self) {
        self.close_streams();
        if let Some(mut s) = self.sidecar.take() {
            s.stop();
        }
    }
}

impl Conn {
    /// Runs `work` with a client on a worker thread and posts what it returns to `apply`.
    /// False, running nothing, while there is no server.
    pub fn spawn<M: Into<Msg> + Send + 'static>(&self, work: impl FnOnce(Client) -> M + Send + 'static) -> bool {
        let Some(c) = self.client.clone() else { return false };
        let bus = self.bus.clone();
        std::thread::spawn(move || bus.send(work(c)));
        true
    }

    pub fn base_url(&self) -> Option<&str> {
        self.client.as_ref().map(Client::base_url)
    }

    /// Keeps a page's stream open until the page leaves, the project changes, or the app quits.
    /// A stream already held under `key` is closed.
    pub fn hold(&mut self, page: Screen, key: impl Into<String>, stream: StreamHandle) {
        let key = key.into();
        self.release(page, Some(&key));
        self.here().page_streams.push((page, key, stream));
    }

    pub fn holds(&self, page: Screen, key: &str) -> bool {
        self.streams.get(&self.bus.window()).is_some_and(|h| h.page_streams.iter().any(|(p, k, _)| *p == page && k == key))
    }

    pub fn release(&mut self, page: Screen, key: Option<&str>) {
        self.here().page_streams.retain(|(p, k, _)| *p != page || key.is_some_and(|key| key != k));
    }
}

pub fn err(e: bento_client::Error) -> String {
    match e {
        bento_client::Error::Api { message, .. } => message,
        other => other.to_string(),
    }
}

pub fn data_dir() -> PathBuf {
    match std::env::var_os("BENTO_DATA_DIR").filter(|v| !v.is_empty()) {
        Some(d) => PathBuf::from(d),
        None => crate::shell_env::home().unwrap_or_default().join(".bento-native"),
    }
}

fn last_project_file() -> PathBuf {
    data_dir().join("mac-app").join("last-project")
}

fn remember_project(id: &str) {
    let path = last_project_file();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    let _ = std::fs::write(path, id);
}

fn last_project() -> Option<String> {
    std::fs::read_to_string(last_project_file()).ok().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
}

/// `on_ready` runs on every native window creation; the server starts once.
pub fn start_once(s: &mut State) {
    if s.conn.sidecar_gen == 0 && s.conn.client.is_none() {
        settings::load_appearance(s);
        boot(s);
    }
}

pub fn boot(s: &mut State) {
    s.phase = Phase::Booting("Starting Bento.".into());
    if let Ok(url) = std::env::var("BENTO_SERVER_URL")
        && !url.trim().is_empty()
    {
        connected(s, &url);
        return;
    }
    if let Some(mut old) = s.conn.sidecar.take() {
        old.stop();
    }
    let launch = match sidecar::resolve(|k| std::env::var(k).ok(), std::env::current_exe().ok().as_deref(), |p| p.exists()) {
        Ok(l) => l,
        Err(e) => {
            failed(s, e);
            return;
        }
    };
    s.conn.sidecar_gen += 1;
    let (bus, generation) = (s.conn.bus.clone(), s.conn.sidecar_gen);
    match Sidecar::start(&launch, &settings::sidecar_env(), move |e| bus.send(Msg::Sidecar(generation, e))) {
        Ok(sc) => s.conn.sidecar = Some(sc),
        Err(e) => failed(s, e),
    }
}

/// The server could not start or stopped: the window says why, and error tracking hears it.
fn failed(s: &mut State, message: String) {
    crate::errors::server_failed(&message);
    s.phase = Phase::Failed(message);
}

/// Stops a server that is still starting. Try again boots it afresh, once this one has stopped.
pub fn cancel_boot(s: &mut State) {
    s.conn.sidecar_gen += 1;
    if let Some(old) = s.conn.sidecar.take() {
        old.stop_in_background();
    }
    s.phase = Phase::Failed(sidecar::CANCELLED.into());
}

/// Stops the server off the UI thread, then boots it again with the saved
/// options. Every stream closes.
pub fn restart(s: &mut State, message: &str) {
    s.phase = Phase::Booting(message.to_owned());
    s.conn.client = None;
    s.conn.close_streams();
    s.each_window(|s| {
        s.project = None;
        s.loaded = false;
        s.lanes.clear();
        s.selected = None;
        s.transcript = Transcript::default();
    });
    // Events from the old process carry the old generation, so its exit is not a failure.
    s.conn.sidecar_gen += 1;
    let (old, bus, generation) = (s.conn.sidecar.take(), s.conn.bus.clone(), s.conn.sidecar_gen);
    std::thread::spawn(move || {
        if let Some(mut old) = old {
            old.stop();
        }
        bus.send(Msg::Restarted(generation));
    });
}

fn connected(s: &mut State, url: &str) {
    match Client::new(url) {
        Ok(c) => {
            s.conn.client = Some(c);
            load_projects(s);
            crate::browser::start(s);
            // The models every model picker lists; Settings, Agents reads the same list again.
            s.conn.spawn(|c| crate::pages::settings::Msg::Catalog(c.model_catalog().map_err(err)));
            // Each harness's own list belongs to the server that asked its
            // CLI, so it is cleared.
            s.settings.agents.listed.clear();
            for (cli, ..) in crate::pages::sessions::HARNESSES {
                let cli = (*cli).to_owned();
                s.conn.spawn(move |c| {
                    let listed = c.agent_models(&cli).map(|m| m.providers).map_err(err);
                    crate::pages::settings::Msg::AgentModels(cli, listed)
                });
            }
            crate::pages::settings::load_free_models(s);
            s.conn.spawn(|c| crate::pages::settings::Msg::Flags(c.flags().is_ok_and(|f| f.beta_testers)));
        }
        Err(e) => failed(s, err(e)),
    }
}

fn load_projects(s: &mut State) {
    let Some(c) = s.conn.client.clone() else { return };
    s.conn.bus.spawn(move || Msg::Projects(c.list_projects().map_err(err)));
}

pub fn select_project(s: &mut State, id: &str) {
    s.picking_project = false;
    if s.project.as_deref() == Some(id) {
        return;
    }
    s.project = Some(id.to_owned());
    s.lanes.clear();
    s.selected = None;
    s.transcript = Transcript::default();
    s.conn.here().run_stream = None;
    remember_project(id);
    let Some(c) = s.conn.client.clone() else { return };
    let (bus, project) = (s.conn.bus.clone(), id.to_owned());
    s.conn.here().board_stream = match c.stream_board(id, move |update| bus.send(Msg::BoardStream { project: project.clone(), update })) {
        Ok(h) => Some(h),
        Err(e) => {
            s.toast(err(e));
            None
        }
    };
    s.conn.here().board_loading = false;
    refetch_board(s);
    pages::project_changed(s);
}

/// Coalesces: a refetch asked for while one is in flight runs once, after it.
pub fn refetch_board(s: &mut State) {
    let (Some(c), Some(project)) = (s.conn.client.clone(), s.project.clone()) else { return };
    if s.conn.here().board_loading {
        s.conn.here().board_dirty = true;
        return;
    }
    s.conn.here().board_loading = true;
    s.conn.here().board_dirty = false;
    s.conn.bus.spawn(move || {
        let result = c.board(&project).map_err(err);
        Msg::Board { project, result }
    });
}

pub fn select_card(s: &mut State, id: &str) {
    s.selected = Some(id.to_owned());
    // The card's drawer shares its place with the browser and the reader.
    crate::browser::uncover(s);
    if s.transcript.feature != id {
        s.transcript = Transcript { feature: id.to_owned(), loading: true, ..Transcript::default() };
        s.conn.here().run_stream = None;
    }
    load_detail(s);
    crate::screens::card::select(s);
    crate::screens::drawer::selected(s);
}

fn load_detail(s: &mut State) {
    let (Some(c), Some(feature)) = (s.conn.client.clone(), s.selected.clone()) else { return };
    let read = s.transcript.ask();
    s.conn.bus.spawn(move || {
        let result = c.get_feature(&feature).and_then(|d| Ok((d, c.conversation(&feature)?))).map_err(err);
        Msg::Detail { feature, read, result }
    });
}

fn follow_run(s: &mut State, run_id: &str, agent: String, continues: bool) {
    if s.conn.streaming_run() == Some(run_id) {
        return;
    }
    let Some(c) = s.conn.client.clone() else { return };
    s.transcript.live = Some(Block { agent, status: RunStatus::Running, continues, entries: Vec::new() });
    s.transcript.draft.clear();
    let (bus, run) = (s.conn.bus.clone(), run_id.to_owned());
    match c.stream_run(run_id, 0, move |update| bus.send(Msg::RunStream { run: run.clone(), update })) {
        Ok(h) => s.conn.here().run_stream = Some((run_id.to_owned(), h)),
        Err(e) => s.toast(err(e)),
    }
}

#[derive(Clone, Debug)]
pub enum Action {
    Reopen,
    Stop { run: String },
}

pub fn act(s: &mut State, feature: &str, action: Action) {
    let Some(c) = s.conn.client.clone() else { return };
    s.busy = true;
    let feature = feature.to_owned();
    s.conn.bus.spawn(move || {
        let f = &feature;
        let result = match action {
            Action::Reopen => c.reopen_feature(f).map(drop),
            Action::Stop { run } => c.cancel_run(&run).map(drop),
        };
        Msg::Acted { feature, result: result.map_err(err) }
    });
}

/// The composer keeps the text until the server has it, so a refusal loses nothing.
pub fn send_message(s: &mut State) {
    let text = s.composer.text.trim().to_owned();
    let files = crate::attach::outgoing(s, crate::attach::Target::Card);
    let (Some(c), Some(feature)) = (s.conn.client.clone(), s.selected.clone()) else { return };
    if (text.is_empty() && files.is_empty()) || s.transcript.sending {
        return;
    }
    s.transcript.sending = true;
    s.conn.bus.spawn(move || {
        let result = c.message_feature(&feature, &text, &files, None).map_err(err);
        Msg::Sent { feature, text, result }
    });
}

/// Sends `words` to the open card as the person's message, leaving the composer as it is.
/// False when nothing was sent.
pub fn answer(s: &mut State, words: String) -> bool {
    let (Some(c), Some(feature)) = (s.conn.client.clone(), s.selected.clone()) else { return false };
    if s.transcript.sending {
        return false;
    }
    s.transcript.sending = true;
    s.conn.bus.spawn(move || {
        let result = c.message_feature(&feature, &words, &[], None).map_err(err);
        Msg::Answered { feature, text: words, result }
    });
    true
}

/// A folder can back several projects, each with its own coordinator, so a second one from the
/// same folder is told apart by a number.
pub fn unique_project_name<'a>(folder: &str, taken: impl Iterator<Item = &'a str> + Clone) -> String {
    (1..).map(|n| if n == 1 { folder.to_owned() } else { format!("{folder} {n}") }).find(|name| !taken.clone().any(|t| t == name)).unwrap_or_default()
}

/// Drains the bus. True when anything changed.
pub fn drain(s: &mut State) -> bool {
    let mut changed = false;
    let back = s.window();
    while let Ok((window, m)) = s.conn.rx.try_recv() {
        // A closed window's answers are dropped, except what the whole app waits on.
        if s.enter(window) || m.app_wide() {
            apply(s, m);
        }
        changed = true;
    }
    s.enter(back);
    changed
}

pub(crate) fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Sidecar(generation, _) if generation != s.conn.sidecar_gen => {}
        Msg::Sidecar(_, e) => match e {
            sidecar::Event::Progress(p) => {
                if matches!(s.phase, Phase::Booting(_)) {
                    s.phase = Phase::Booting(p);
                }
            }
            sidecar::Event::Ready(url) => connected(s, &url),
            sidecar::Event::Error(e) => failed(s, e),
            sidecar::Event::Exited(_) => {
                let code = s.conn.sidecar.as_mut().and_then(|c| c.exit_code()).flatten();
                if !matches!(s.phase, Phase::Failed(_)) {
                    let message = match code {
                        Some(c) => format!("The local server stopped (exit code {c})."),
                        None => "The local server stopped.".into(),
                    };
                    failed(s, message);
                }
                s.conn.client = None;
                s.conn.close_streams();
            }
        },
        Msg::Projects(Err(e)) => failed(s, e),
        Msg::Projects(Ok(projects)) => {
            s.projects = projects.iter().map(|p| ProjectRow { id: p.id.clone(), name: p.name.clone() }).collect();
            s.phase = Phase::Ready;
            let pick = last_project().filter(|id| s.projects.iter().any(|p| &p.id == id)).or_else(|| s.projects.first().map(|p| p.id.clone()));
            s.each_window(|s| {
                let kept = s.project.clone().filter(|id| s.projects.iter().any(|p| &p.id == id));
                if let Some(id) = kept.or_else(|| pick.clone()) {
                    s.project = None;
                    select_project(s, &id);
                }
            });
            crate::screens::onboarding::load_flag(s);
            crate::telemetry::summarize_if_due(s);
        }
        Msg::ProjectCreated(result) => {
            s.creating_project = false;
            let asked = crate::screens::new_project::created(s, &result);
            match result {
                Ok(p) => {
                    s.projects.push(ProjectRow { id: p.id.clone(), name: p.name.clone() });
                    s.chat.listing = false;
                    select_project(s, &p.id);
                    // A new project starts at its brief.
                    crate::pages::show(s, Screen::Project);
                }
                Err(e) if !asked => s.toast(e),
                Err(_) => {}
            }
        }
        Msg::Board { project, .. } if s.project.as_deref() != Some(&project) => {}
        Msg::Board { result, .. } => {
            s.conn.here().board_loading = false;
            match result {
                Ok(board) => {
                    s.lanes = model::lanes(&board);
                    s.loaded = true;
                    // A run that started on the open card is followed as soon as the board says so.
                    let selected = s.selected.clone().and_then(|id| s.card(&id).cloned());
                    if let Some(card) = selected {
                        let active = card.run_status.is_some_and(RunStatus::is_active);
                        if active && card.run_id.as_deref() != s.conn.streaming_run() {
                            load_detail(s);
                        }
                    } else if s.selected.is_some() {
                        s.selected = None;
                    }
                }
                Err(e) => s.toast(e),
            }
            if s.conn.here().board_dirty {
                refetch_board(s);
            }
        }
        Msg::BoardStream { project, .. } if s.project.as_deref() != Some(&project) => {}
        Msg::BoardStream { update, .. } => match update {
            BoardUpdate::Event(BoardEvent::RunOutput { feature_id, text: Some(text), .. }) => {
                if let Some(c) = s.lanes.iter_mut().flat_map(|l| l.cards.iter_mut()).find(|c| c.id == feature_id) {
                    c.note = text;
                }
            }
            BoardUpdate::Event(_) | BoardUpdate::Reconnected => {
                s.board_tick += 1;
                refetch_board(s);
            }
            BoardUpdate::Ended(e) => s.toast(err(e)),
        },
        Msg::Detail { feature, read, .. } if s.selected.as_deref() != Some(&feature) || !s.transcript.current(read) => {}
        Msg::Detail { result: Err(e), .. } => {
            s.transcript.loading = false;
            s.toast(e);
        }
        Msg::Detail { result: Ok((detail, conversation)), .. } => {
            let t = &mut s.transcript;
            t.loading = false;
            t.blocks = conversation
                .blocks
                .iter()
                .map(|b| Block { agent: b.agent_name.clone(), status: b.status, continues: b.continues, entries: entries_at(&b.events, &b.recorded_at) })
                .collect();
            t.pending = conversation.pending.iter().map(|p| p.text.clone()).collect();
            t.sent.clear();
            t.answering = None;
            let newest = active_run(&detail, &conversation);
            match newest {
                Some(run) => {
                    let agent = s.card.profile(&run.agent_profile_id).map(|p| p.name.clone()).unwrap_or_default();
                    let (id, continues) = (run.id.clone(), run.continues);
                    follow_run(s, &id, agent, continues);
                }
                None => {
                    s.transcript.live = None;
                    s.conn.here().run_stream = None;
                }
            }
            crate::screens::drawer::loaded(s, detail, &conversation);
        }
        Msg::RunStream { run, .. } if s.conn.streaming_run() != Some(&run) => {}
        Msg::RunStream { update, .. } => {
            let t = &mut s.transcript;
            match update {
                RunUpdate::Event { event, recorded_at, .. } => {
                    if matches!(&event, AgentEvent::Message { role: MessageRole::Assistant, .. } | AgentEvent::Result { .. }) {
                        t.draft.clear();
                    }
                    if let Some(live) = t.live.as_mut() {
                        model::push_recorded(&mut live.entries, &event, recorded_at.as_deref());
                    }
                    // A held run saves files after each turn, so the drawer's list grows before the run ends.
                    if matches!(event, AgentEvent::Media { .. }) {
                        crate::screens::drawer::refresh(s);
                    }
                }
                RunUpdate::Delta(d) if d.channel == "text" => model::splice_draft(&mut t.draft, d.offset, &d.text),
                RunUpdate::Done { .. } => {
                    s.conn.here().run_stream = None;
                    load_detail(s);
                    refetch_board(s);
                }
                RunUpdate::Ended(e) => {
                    s.conn.here().run_stream = None;
                    s.toast(err(e));
                }
                _ => {}
            }
        }
        Msg::Sent { feature, text, result } if s.selected.as_deref() != Some(&feature) || s.transcript.feature != feature => {
            // The composer is the desk's, not the card's: what one card took must not wait in it for the next.
            if result.is_ok() && s.composer.text.trim() == text {
                s.composer.clear();
                crate::attach::clear(s, crate::attach::Target::Card);
            }
        }
        Msg::Sent { text, result, .. } => {
            s.transcript.sending = false;
            match result {
                Ok(sent) => {
                    s.transcript.follow_after_send = true;
                    if s.composer.text.trim() == text {
                        s.composer.clear();
                    }
                    let shown = crate::attach::sent_line(s, crate::attach::Target::Card, text);
                    crate::attach::clear(s, crate::attach::Target::Card);
                    // A live delivery comes back through the run's stream.
                    if sent.live != Some(true) {
                        s.transcript.sent.push(shown);
                    }
                    load_detail(s);
                    refetch_board(s);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Answered { feature, .. } if s.selected.as_deref() != Some(&feature) || s.transcript.feature != feature => {}
        Msg::Answered { text, result, .. } => {
            s.transcript.sending = false;
            match result {
                Ok(sent) => {
                    s.transcript.follow_after_send = true;
                    // A live delivery echoes back through the stream, and stays the answer
                    // until a read shows it.
                    if sent.live != Some(true) {
                        s.transcript.answering = None;
                        s.transcript.sent.push(text);
                    }
                    load_detail(s);
                    refetch_board(s);
                }
                Err(e) => {
                    s.transcript.answering = None;
                    s.toast(e);
                }
            }
        }
        Msg::Acted { feature, result } => {
            s.busy = false;
            match result {
                Ok(()) => {
                    refetch_board(s);
                    if s.selected.as_deref() == Some(&feature) {
                        load_detail(s);
                    }
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Restarted(generation) => {
            if generation == s.conn.sidecar_gen {
                boot(s);
            }
        }
        Msg::Card(m) => crate::screens::card::apply(s, m),
        Msg::Review(m) => crate::screens::drawer::apply(s, m),
        Msg::Media(m) => crate::media::apply(s, m),
        Msg::Reader(m) => crate::reader::apply(s, m),
        Msg::UsageSummary { until, result } => crate::telemetry::summarized(until, result),
        Msg::Browser(m) => crate::browser::apply(s, m),
        Msg::BrowserUse(m) => crate::browser_use::apply(s, m),
        Msg::Backdrop(m) => crate::backdrop::apply(s, m),
        Msg::Onboarding(m) => crate::screens::onboarding::apply(s, m),
        Msg::Skill(m) => crate::skills::apply(s, m),
        Msg::Feedback(m) => crate::screens::feedback::apply(s, m),
        m @ (Msg::Sessions(_) | Msg::Project(_) | Msg::Artifacts(_) | Msg::Swarms(_) | Msg::Analytics(_) | Msg::Settings(_)) => pages::apply(s, m),
    }
}

/// The card's run to stream. A run that ended between the card read and the
/// conversation read is in the conversation already, and streaming it would draw it twice.
pub fn active_run<'a>(detail: &'a FeatureDetail, conversation: &Conversation) -> Option<&'a bento_client::AgentRun> {
    detail.runs.first().filter(|r| r.status.is_active() && !conversation.blocks.iter().any(|b| b.run_id == r.id))
}

pub fn entries(events: &[AgentEvent]) -> Vec<Entry> {
    entries_at(events, &[])
}

/// [`entries`] with when each event was recorded, at the same index.
pub fn entries_at(events: &[AgentEvent], recorded_at: &[Option<String>]) -> Vec<Entry> {
    let mut out = Vec::new();
    for (i, e) in events.iter().enumerate() {
        model::push_recorded(&mut out, e, recorded_at.get(i).and_then(Option::as_deref));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::TcpListener;
    use std::time::Duration;

    fn detail(runs: serde_json::Value) -> FeatureDetail {
        serde_json::from_value(serde_json::json!({"id": "f", "projectId": "p", "title": "Card", "status": "active", "runs": runs})).unwrap()
    }

    fn conversation(v: serde_json::Value) -> Conversation {
        serde_json::from_value(v).unwrap()
    }

    fn on_card(s: &mut State) {
        s.selected = Some("f".into());
        s.transcript = Transcript { feature: "f".into(), ..Transcript::default() };
    }

    /// Answers every request with one status and body, as the server would.
    fn server(status: u16, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = v.trim().parse().unwrap_or(0);
                    }
                }
                let _ = reader.take(length).read_to_end(&mut Vec::new());
                let _ = write!(stream, "HTTP/1.1 {status} X\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
            }
        });
        url
    }

    fn sent(s: &mut State) -> Msg {
        loop {
            match s.conn.rx.recv_timeout(Duration::from_secs(5)).expect("the send came back").1 {
                m @ (Msg::Sent { .. } | Msg::Answered { .. }) => return m,
                _ => {}
            }
        }
    }

    /// The open card's conversation ending with the agent asking `question`.
    fn asked(s: &mut State, question: &str) {
        on_card(s);
        s.transcript.blocks = vec![Block { agent: "Claude".into(), status: RunStatus::Succeeded, continues: false, entries: vec![Entry::Agent(question.into(), None)] }];
    }

    fn turn_of(s: &State) -> crate::view::Turn {
        let Some(Entry::Agent(text, _)) = s.transcript.blocks.iter().flat_map(|b| &b.entries).rev().find(|e| matches!(e, Entry::Agent(..))) else { panic!("no agent line") };
        crate::view::Home::Card.turn(text, s)
    }

    #[test]
    fn a_choice_is_sent_as_the_persons_message_and_leaves_what_they_were_typing() {
        use crate::view::{Home, answer};
        let mut s = State::new();
        s.conn.client = Some(Client::new(&server(200, r#"{"queued":true}"#)).unwrap());
        asked(&mut s, "Which one?");
        assert!(turn_of(&s).open() && turn_of(&s).quiet);
        s.composer = rune::TextEdit::new("half a thought");
        answer(&mut s, Home::Card, "Make it a setting".into());
        assert!(turn_of(&s).chose("Make it a setting") && !turn_of(&s).open(), "the choice is marked while it is on its way");
        answer(&mut s, Home::Card, "Keep it a constant".into());
        assert!(turn_of(&s).chose("Make it a setting"), "a second press while the first is on its way does nothing");
        let m = sent(&mut s);
        apply(&mut s, m);
        assert_eq!(s.transcript.waiting(), ["Make it a setting"]);
        assert_eq!(s.composer.text, "half a thought");
        assert!(turn_of(&s).chose("Make it a setting") && !turn_of(&s).chose("Keep it a constant"));
    }

    #[test]
    fn a_choice_the_server_refused_can_be_pressed_again() {
        use crate::view::{Home, answer};
        let mut s = State::new();
        s.conn.client = Some(Client::new(&server(409, r#"{"error":"This card is archived."}"#)).unwrap());
        asked(&mut s, "Which one?");
        answer(&mut s, Home::Card, "Make it a setting".into());
        let m = sent(&mut s);
        apply(&mut s, m);
        assert!(turn_of(&s).open());
        assert!(s.transcript.waiting().is_empty());
        assert!(!s.transcript.sending);
        answer(&mut s, Home::Elsewhere, "Make it a setting".into());
        assert!(turn_of(&s).open(), "nobody answers from a swarm's drawer");
    }

    #[test]
    fn what_a_choice_shows_comes_from_the_conversation() {
        let mut s = State::new();
        asked(&mut s, "Which one?");
        let said = |text: &str| Entry::User(text.into(), None);
        let lines = &mut s.transcript.blocks[0].entries;
        lines.push(said("Make it a setting"));
        lines.push(Entry::Agent("Which one?".into(), None));
        // The same words twice are two messages: the first was answered, the second was not.
        let Entry::Agent(first, _) = &s.transcript.blocks[0].entries[0] else { unreachable!() };
        let first = crate::view::Home::Card.turn(first, &s);
        assert!(first.chose("Make it a setting") && !first.open());
        assert!(turn_of(&s).open() && turn_of(&s).quiet);
        // The agent going on is not an answer, and the message is no longer the one to answer.
        s.transcript.blocks[0].entries.truncate(1);
        s.transcript.blocks[0].entries.push(Entry::Agent("Never mind, I chose.".into(), None));
        let Entry::Agent(first, _) = &s.transcript.blocks[0].entries[0] else { unreachable!() };
        let first = crate::view::Home::Card.turn(first, &s);
        assert_eq!((first.open(), first.answered), (false, None));
        // A message the run took with another is found inside the joined line.
        s.transcript.blocks[0].entries.truncate(1);
        s.transcript.blocks[0].entries.push(said("Make it a setting\nand rename it"));
        assert!(turn_of(&s).chose("Make it a setting") && !turn_of(&s).chose("Make it"));
        // Tool calls after the message mean the agent is at work.
        s.transcript.blocks[0].entries.truncate(1);
        s.transcript.blocks[0].entries.push(Entry::Tools(Vec::new()));
        assert!(turn_of(&s).open() && !turn_of(&s).quiet);
        // A message drawn from somewhere else stands nowhere.
        assert_eq!(crate::view::Home::Card.turn("Which one?", &s), crate::view::Turn::default());
    }

    #[test]
    fn a_message_delivered_live_is_drawn_once() {
        let mut s = State::new();
        s.conn.client = Some(Client::new(&server(200, r#"{"queued":false,"live":true,"delivery":"queue"}"#)).unwrap());
        on_card(&mut s);
        s.composer = rune::TextEdit::new("change of plan");
        send_message(&mut s);
        assert!(s.transcript.waiting().is_empty(), "nothing is drawn before the server has it");
        assert!(!s.transcript.follow_after_send);
        let m = sent(&mut s);
        apply(&mut s, m);
        assert!(s.transcript.follow_after_send);
        assert!(s.transcript.waiting().is_empty(), "the live run's stream draws it");
        assert!(s.composer.text.is_empty());
    }

    #[test]
    fn a_refused_message_stays_in_the_composer_and_is_not_drawn_as_sent() {
        let mut s = State::new();
        s.conn.client = Some(Client::new(&server(409, r#"{"error":"feature is done; reopen it first"}"#)).unwrap());
        on_card(&mut s);
        s.composer = rune::TextEdit::new("one more thing");
        send_message(&mut s);
        let m = sent(&mut s);
        apply(&mut s, m);
        assert_eq!(s.composer.text, "one more thing");
        assert!(!s.transcript.follow_after_send);
        assert!(s.transcript.waiting().is_empty());
        assert!(!s.transcript.sending);
    }

    #[test]
    fn a_conversation_read_overtaken_by_a_newer_one_is_dropped() {
        let mut s = State::new();
        on_card(&mut s);
        let older = s.transcript.ask();
        let newer = s.transcript.ask();
        let after = conversation(serde_json::json!({"blocks": [], "pending": []}));
        apply(&mut s, Msg::Detail { feature: "f".into(), read: newer, result: Ok((detail(serde_json::json!([])), after)) });
        let before = conversation(serde_json::json!({"blocks": [], "pending": [{"id": "m", "text": "fix the header", "status": "queued"}]}));
        apply(&mut s, Msg::Detail { feature: "f".into(), read: older, result: Ok((detail(serde_json::json!([])), before)) });
        assert!(s.transcript.waiting().is_empty(), "the older read still had the message waiting");
    }

    #[test]
    fn a_run_that_ended_between_the_two_reads_is_not_streamed_again() {
        let running = detail(serde_json::json!([{"id": "r1", "featureId": "f", "agentProfileId": "a", "status": "running"}]));
        let ended = conversation(serde_json::json!({"blocks": [{"runId": "r1", "agentName": "Engineer", "status": "succeeded", "events": []}], "pending": []}));
        assert!(active_run(&running, &ended).is_none());
        let still = conversation(serde_json::json!({"blocks": [], "pending": []}));
        assert_eq!(active_run(&running, &still).map(|r| r.id.as_str()), Some("r1"));
    }

    #[test]
    fn an_answer_goes_to_the_window_that_asked() {
        let mut s = State::new();
        s.phase = Phase::Ready;
        s.project = Some("p1".into());
        s.selected = Some("f1".into());
        let bus = s.conn.bus.clone();
        let second = s.add_window(crate::state::Desk::new());
        s.selected = Some("f1".into());
        s.transcript.sending = true;
        s.transcript.feature = "f1".into();
        s.enter(0);
        s.transcript.sending = true;
        s.transcript.feature = "f1".into();
        bus.send(Msg::Sent { feature: "f1".into(), text: "hi".into(), result: Err("refused".into()) });
        s.enter(second);
        drain(&mut s);
        assert_eq!(s.window(), second, "draining leaves the current window current");
        assert!(s.transcript.sending, "the other window's send is untouched");
        assert!(s.toasts.is_empty());
        s.enter(0);
        assert!(!s.transcript.sending);
        assert_eq!(s.toasts.len(), 1);
    }

    #[test]
    fn a_closed_windows_answers_are_dropped() {
        let mut s = State::new();
        let second = s.add_window(crate::state::Desk::new());
        let bus = s.conn.bus.clone();
        s.remove_window(second);
        bus.send(Msg::Acted { feature: "f1".into(), result: Err("gone".into()) });
        drain(&mut s);
        assert!(s.toasts.is_empty());
    }

    #[test]
    fn a_second_project_from_one_folder_gets_a_number() {
        let taken = ["bento", "bento 2", "other"];
        assert_eq!(super::unique_project_name("site", taken.iter().copied()), "site");
        assert_eq!(super::unique_project_name("bento", taken.iter().copied()), "bento 3");
    }
}
