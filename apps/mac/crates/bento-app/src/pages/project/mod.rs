//! The Workstreams page: the project's workstreams (chats with a coordinator
//! each), and the threads they run. A workstream's conversation is the
//! Sessions page's, held here in a state of its own.

pub mod news;
pub mod workstreams;
pub(crate) mod scenes;
mod view;

use bento_client::{AgentChoice, ChatLink, ChatSession, ChatSettings, Merged, PROJECT_FILE_MAX_BYTES, ProjectChat, ProjectPull};
use rune::{FileDialogOptions, Key, KeyEvent, TextEdit, Tx};

use crate::data::err;
use crate::pages::sessions::{self, Compose, HARNESSES, starting_model};
use crate::state::{Screen, State};

pub use scenes::SCENES;
pub use view::{all_workstreams, started_thread, thread_questions, toolbar, view};

/// The most threads the settings offer at once; the server allows more.
pub const THREADS_AT_ONCE: [&str; 11] = ["1", "2", "3", "4", "5", "6", "8", "10", "12", "15", "20"];
pub const SAME_AGENT: &str = "Same as the coordinator";

/// One agent choice in the settings: a harness and a model.
pub struct Pick {
    pub cli: &'static str,
    pub model: TextEdit,
    pub open: bool,
    pub models: rune_kit::ComboboxState,
}

impl Pick {
    fn new(cli: Option<&str>, model: Option<&str>) -> Pick {
        let h = cli.and_then(|c| HARNESSES.iter().find(|h| h.0 == c)).unwrap_or(&HARNESSES[0]);
        Pick { cli: h.0, model: TextEdit::new(model.filter(|_| cli == Some(h.0)).unwrap_or(h.2)), open: false, models: Default::default() }
    }

    pub fn label(&self) -> &'static str {
        HARNESSES.iter().find(|h| h.0 == self.cli).map_or(self.cli, |h| h.1)
    }

    fn pick(&mut self, label: &str) {
        self.open = false;
        if let Some(h) = HARNESSES.iter().find(|h| h.1 == label).filter(|h| h.0 != self.cli) {
            self.cli = h.0;
            self.model = TextEdit::new(starting_model(h.0, None));
        }
    }

    fn choice(&self) -> AgentChoice {
        AgentChoice { cli: self.cli.to_owned(), model: self.model.text.trim().to_owned() }
    }
}

/// How the server opens the chat's line for a thread it started (`THREAD_STARTED_PREFIX`).
pub const THREAD_STARTED: &str = "Started a thread: ";

pub struct Form {
    /// Only what a new project is asked for: its goal, links and files.
    pub brief: bool,
    pub goal: TextEdit,
    pub links: Vec<ChatLink>,
    /// The link being typed.
    pub link: TextEdit,
    pub coordinator: Pick,
    /// None: threads run on the coordinator's agent.
    pub thread: Option<Pick>,
    pub thread_open: bool,
    pub memory: TextEdit,
    /// The memory as the form opened on it, so a save over the coordinator's newer copy is refused.
    pub memory_base: String,
    pub max_threads: u32,
    pub max_open: bool,
    pub instructions: TextEdit,
    pub busy: bool,
    pub error: Option<String>,
}

impl Form {
    pub(crate) fn new(chat: &ProjectChat) -> Form {
        let agent = |a: &Option<bento_client::ChatAgent>| a.as_ref().map(|a| Pick::new(Some(&a.cli), Some(&a.model)));
        Form {
            brief: false,
            goal: TextEdit::new(chat.goal.as_deref().unwrap_or("")),
            links: chat.links.clone(),
            link: TextEdit::new(""),
            coordinator: agent(&chat.coordinator_agent).unwrap_or_else(|| Pick::new(None, None)),
            thread: agent(&chat.thread_agent),
            thread_open: false,
            memory: TextEdit::new(chat.memory.as_deref().unwrap_or("")),
            memory_base: chat.memory.as_deref().unwrap_or("").trim().to_owned(),
            max_threads: chat.max_threads,
            max_open: false,
            instructions: TextEdit::new(chat.instructions.as_deref().unwrap_or("")),
            busy: false,
            error: None,
        }
    }

    pub fn ready(&self) -> bool {
        let named = |p: &Pick| !p.model.text.trim().is_empty();
        !self.busy && named(&self.coordinator) && self.thread.as_ref().is_none_or(named)
    }
}

#[derive(Clone, Copy)]
pub struct SidePanes {
    pub list: rune_kit::PaneState,
    pub thread: rune_kit::PaneState,
}

impl Default for SidePanes {
    fn default() -> Self {
        let pane = |w| rune_kit::PaneState::new(w).range(view::SIDE_MIN, view::SIDE_MAX);
        SidePanes { list: pane(view::SIDE_W), thread: pane(view::THREAD_W) }
    }
}

/// The thread open in the side panel in place of the list, unless the settings cover it.
pub fn side_thread(s: &State) -> Option<&str> {
    thread_open(s).filter(|id| s.chat.form.is_none() && s.card(id).is_some())
}

/// The side panel the page shows now.
pub fn side_pane(s: &State) -> rune_kit::PaneState {
    if side_thread(s).is_some() { s.chat.side.thread } else { s.chat.side.list }
}

/// The side panel the page shows now, which a drag on its edge resizes.
pub fn side_pane_mut(s: &mut State) -> &mut rune_kit::PaneState {
    if side_thread(s).is_some() { &mut s.chat.side.thread } else { &mut s.chat.side.list }
}

#[derive(Default)]
pub struct PageState {
    pub project: Option<String>,
    /// The open chat's conversation, and the composer for a new chat's first message.
    pub page: sessions::PageState,
    /// The chat shown, by its conversation; None shows the newest.
    pub current: Option<String>,
    /// A new chat is being written, in place of any chat.
    pub new_chat: bool,
    pub chats_open: bool,
    pub chat: Option<ProjectChat>,
    pub error: Option<String>,
    /// The server has no chat routes for this person: beta features are off.
    pub hidden: bool,
    loading: bool,
    dirty: bool,
    pub form: Option<Form>,
    /// Files are saved as they are added or removed, apart from the settings.
    pub files_busy: bool,
    /// Files are being dragged over the page.
    pub drop_over: bool,
    pub link_busy: bool,
    /// The thread shown in place of the thread list.
    pub drawer: Option<String>,
    /// The side panel's widths, sized apart because a thread's conversation reads wider than the list.
    pub side: SidePanes,
    /// The coordinator's model, picked under the chat's composer.
    pub coordinator_models: rune_kit::ComboboxState,
    pub switching: bool,
    /// Closed threads are listed, not only counted.
    pub closed_open: bool,
    /// The question of the first thread that is asking.
    pub asked: crate::screens::card::Questions,
    /// The side panel lists pull requests, not threads.
    pub pulls_open: bool,
    /// None until read.
    pub pulls: Option<Vec<ProjectPull>>,
    pulls_loading: bool,
    pulls_at: f64,
    /// The pull request whose merge was pressed once, and the card being merged.
    pub pull_confirm: Option<String>,
    pub pull_merging: Option<String>,
    pub pulls_merged_all: bool,
    pub pulls_closed_open: bool,
    board_seen: u64,
    /// The brief was offered once for this project.
    briefed: bool,
    /// The project's workstreams show in place of one. Outlives a change of project.
    pub listing: bool,
    /// The machine the shown chat lives on; None for this Mac. Every read and action goes there.
    pub machine: Option<String>,
    /// The same project's chats on other machines, for the list, in the order the machines were added.
    pub remote: Vec<(String, ProjectChat)>,
}

pub enum Msg {
    Loaded { project: String, result: Result<ProjectChat, bento_client::Error> },
    Saved { project: String, result: Result<ProjectChat, String> },
    Files { project: String, result: Result<ProjectChat, String> },
    Linked { project: String, result: Result<ProjectChat, String> },
    Switched { project: String, model: String, result: Result<ProjectChat, String> },
    Pulls { project: String, result: Result<Vec<ProjectPull>, String> },
    PullMerged { result: Result<Merged, String> },
    Remote { project: String, machine: String, result: Result<ProjectChat, String> },
}

/// The shown chat's server and that server's id for the open project. None
/// while the machine cannot be asked or no longer has the project.
pub fn place(s: &State) -> Option<(bento_client::Client, String)> {
    let project = s.project.clone()?;
    match s.chat.machine.as_deref() {
        None => Some((s.conn.client.clone()?, project)),
        Some(m) => Some((s.machines.client(m)?, crate::placement::counterpart(s, m, &project)?.id.clone())),
    }
}

/// `Conn::spawn` on the shown chat's server, with that server's project id.
fn spawn_here<M: Into<crate::data::Msg> + Send + 'static>(s: &State, work: impl FnOnce(bento_client::Client, String) -> M + Send + 'static) -> bool {
    let Some((client, project)) = place(s) else { return false };
    s.conn.spawn_on(Some(client), move |c| work(c, project))
}

/// The page's state is one project's: another project starts it over.
fn follow_project(s: &mut State) {
    if s.chat.project != s.project {
        s.chat = PageState { project: s.project.clone(), side: s.chat.side, listing: s.chat.listing, ..PageState::default() };
        s.chat.page.project = s.project.clone();
    }
    if s.chat.machine.as_ref().is_some_and(|m| s.machines.client(m).is_none() && !s.machines.list.iter().any(|x| &x.id == m)) {
        s.chat.machine = None;
        s.chat.chat = None;
        s.chat.page.project = s.project.clone();
    }
}

pub fn enter(s: &mut State) {
    follow_project(s);
    s.chat.board_seen = s.board_tick;
    refresh(s);
    load_pulls(s);
    crate::pages::settings::agents::load_tools(s);
    if let Some(o) = s.chat.page.open.as_mut() {
        o.streaming = None;
        let feature = o.feature.clone();
        s.conn.release(Screen::Project, Some("run"));
        sessions::load_detail(s, &feature);
    }
}

pub fn leave(s: &mut State) {
    close_thread(s);
    if let Some(o) = s.chat.page.open.as_mut() {
        o.streaming = None;
    }
}

/// Coalesces: a refresh asked for while one is in flight runs once, after it.
pub fn refresh(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    if s.chat.loading {
        s.chat.dirty = true;
        return;
    }
    s.chat.loading = true;
    s.chat.dirty = false;
    if !spawn_here(s, move |c, there| Msg::Loaded { result: c.project_chat(&there), project }) {
        s.chat.loading = false;
    }
    refresh_remote(s);
}

/// Reads the project's chats on every machine that has it, for the list.
fn refresh_remote(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    if !crate::placement::active(s) {
        s.chat.remote.clear();
        return;
    }
    let mut placed = crate::placement::placed(s, &project);
    s.chat.remote.retain(|(m, _)| m.is_empty() || placed.iter().any(|(p, _)| p == m));
    placed.retain(|(m, _)| s.chat.machine.as_deref() != Some(m.as_str()));
    if s.chat.machine.is_some() {
        // This Mac's chats, listed under the key "", while a machine's is shown.
        let local = project.clone();
        s.conn.spawn(move |c| Msg::Remote { result: c.project_chat(&local).map_err(err), project: local, machine: String::new() });
    }
    for (machine, there) in placed {
        let local = project.clone();
        s.conn.spawn_on(s.machines.client(&machine), move |c| Msg::Remote { result: c.project_chat(&there).map_err(err), project: local, machine });
    }
}

/// Every chat in the list: this Mac's, then each machine's, with the machine they live on.
pub fn listed(s: &State) -> Vec<(Option<&str>, &ChatSession, &[bento_client::ChatThread])> {
    let mut all: Vec<(Option<&str>, &ProjectChat)> = Vec::new();
    if let Some(c) = s.chat.chat.as_ref() {
        all.push((s.chat.machine.as_deref(), c));
    }
    for (m, c) in &s.chat.remote {
        all.push(((!m.is_empty()).then_some(m.as_str()), c));
    }
    let order = |m: Option<&str>| m.map_or(0, |m| 1 + s.machines.list.iter().position(|x| x.id == m).unwrap_or(usize::MAX - 1));
    all.sort_by_key(|(m, _)| order(*m));
    let rows: Vec<_> = all.into_iter().flat_map(|(m, c)| c.sessions.iter().map(move |x| (m, x, c.threads.as_slice()))).collect();
    // A moved workstream's pointer is listed only while the copy it points at is not: one row per workstream.
    let live: std::collections::HashSet<&str> = rows.iter().filter(|(_, x, _)| x.moved_to.is_none()).map(|(_, x, _)| x.id.as_str()).collect();
    rows.into_iter().filter(|(_, x, _)| x.moved_to.is_none() || !live.contains(x.id.as_str())).collect()
}

/// The open project's id on `machine`, which may differ from this Mac's.
pub fn project_on(s: &State, machine: Option<&str>) -> Option<String> {
    let project = s.project.clone()?;
    match machine {
        None => Some(project),
        Some(m) => Some(crate::placement::counterpart(s, m, &project)?.id.clone()),
    }
}

/// Opens the move sheet for one of the project's workstreams, on the machine it is on.
pub fn move_workstream(s: &mut State, machine: Option<&str>, x: &ChatSession) {
    let Some(project) = project_on(s, machine) else { return };
    crate::handoff::open_workstream(s, machine, &project, &x.id, &x.feature_id, &x.title);
}

/// While the list shows, GitHub is asked again this often.
const PULLS_EVERY_S: f64 = 30.0;

/// Reads the project's pull requests. The server asks GitHub about the open ones as it answers.
pub fn load_pulls(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    if s.chat.pulls_loading || s.chat.hidden {
        return;
    }
    s.chat.pulls_loading = spawn_here(s, move |c, there| Msg::Pulls { result: c.project_pulls(&there).map_err(err), project });
}

pub fn show_pulls(s: &mut State, on: bool) {
    s.chat.pulls_open = on;
    s.chat.pull_confirm = None;
    if on {
        load_pulls(s);
    }
}

/// From a pull request to its thread.
pub fn show_thread(s: &mut State, id: &str) {
    show_pulls(s, false);
    if thread_open(s) != Some(id) {
        open_thread(s, id);
    }
}

/// A pull request GitHub can merge now, with nobody still changing it.
pub fn mergeable(p: &ProjectPull) -> bool {
    p.state == "open" && !p.working && p.mergeable.as_deref() != Some("conflicted") && p.checks.as_deref() != Some("failed")
}

/// The first press asks, the second merges the card's pull requests.
pub fn merge_pull(s: &mut State, id: &str) {
    if s.chat.pull_merging.is_some() {
        return;
    }
    if s.chat.pull_confirm.as_deref() != Some(id) {
        s.chat.pull_confirm = Some(id.to_owned());
        return;
    }
    s.chat.pull_confirm = None;
    let Some(feature) = s.chat.pulls.as_ref().and_then(|l| l.iter().find(|p| p.id == id)).map(|p| p.feature_id.clone()) else { return };
    s.chat.pull_merging = Some(feature.clone());
    if !spawn_here(s, move |c, _| Msg::PullMerged { result: c.merge_feature(&feature).map_err(err) }) {
        s.chat.pull_merging = None;
    }
}

/// The chat shown: the one picked, else the newest. None while a new chat is written.
pub fn shown(p: &PageState) -> Option<&ChatSession> {
    let chat = p.chat.as_ref().filter(|_| !p.new_chat)?;
    p.current.as_deref().and_then(|id| chat.sessions.iter().find(|x| x.feature_id == id)).or(chat.sessions.first())
}

/// A thread the shown chat started, or one a person started outside any chat.
pub fn in_shown_chat(p: &PageState, x: &bento_client::ChatThread) -> bool {
    x.session_id.is_none() || shown(p).is_some_and(|c| x.session_id.as_deref() == Some(c.id.as_str()))
}

/// A first message made a chat's conversation, on `machine`.
pub fn started(s: &mut State, machine: Option<&str>, feature: &str) {
    move_to(s, machine);
    s.chat.listing = false;
    s.chat.current = Some(feature.to_owned());
    s.chat.new_chat = false;
    sessions::open_on(s, machine, feature);
    refresh(s);
}

/// Shows another server's chats: what was read from this one is dropped.
fn move_to(s: &mut State, machine: Option<&str>) {
    if s.chat.machine.as_deref() == machine {
        return;
    }
    let old = s.chat.machine.take();
    let mine = s.chat.chat.take();
    if let Some(chat) = mine {
        s.chat.remote.retain(|(m, _)| Some(m.as_str()) != old.as_deref().or(Some("")));
        s.chat.remote.insert(0, (old.unwrap_or_default(), chat));
    }
    s.chat.machine = machine.map(str::to_owned);
    s.chat.chat = s.chat.remote.iter().find(|(m, _)| Some(m.as_str()) == machine.or(Some(""))).map(|(_, c)| c.clone());
    s.chat.remote.retain(|(m, _)| Some(m.as_str()) != machine.or(Some("")));
    s.chat.pulls = None;
    s.chat.form = None;
    close_thread(s);
}

/// Opens a chat on the machine it lives on: its conversation, threads, settings and pull requests all go there.
pub fn open_chat_on(s: &mut State, machine: Option<&str>, feature: &str) {
    let moved = s.chat.machine.as_deref() != machine;
    move_to(s, machine);
    s.chat.listing = false;
    s.chat.chats_open = false;
    s.chat.new_chat = false;
    s.chat.current = Some(feature.to_owned());
    close_thread(s);
    sessions::open_on(s, machine, feature);
    if moved {
        refresh(s);
        load_pulls(s);
    }
}

/// A composer for another chat's first message, on the agent the project starts chats on.
pub fn new_chat(s: &mut State) {
    s.chat.chats_open = false;
    let Some(chat) = s.chat.chat.as_ref() else { return };
    let compose = first_message(chat);
    if let Some(o) = s.chat.page.open.as_mut() {
        o.streaming = None;
    }
    s.chat.page.open = None;
    s.chat.page.compose = Some(compose);
    s.chat.new_chat = true;
    s.chat.listing = false;
    close_thread(s);
}

/// Opens a thread in place of the thread list, or goes back to the list when it is the one open.
pub fn open_thread(s: &mut State, id: &str) {
    if thread_open(s) == Some(id) {
        return close_thread(s);
    }
    s.chat.form = None;
    s.chat.drawer = Some(id.to_owned());
    let machine = s.chat.machine.clone();
    crate::data::select_card_on(s, machine.as_deref(), id);
}

pub fn close_thread(s: &mut State) {
    if let Some(id) = s.chat.drawer.take()
        && s.selected.as_deref() == Some(id.as_str())
    {
        s.selected = None;
    }
}

/// The thread the drawer shows, once its card is the selected one.
pub fn thread_open(s: &State) -> Option<&str> {
    s.chat.drawer.as_deref().filter(|id| s.selected.as_deref() == Some(*id))
}

/// Opens the settings as the brief of a project nobody has described yet.
fn offer_brief(s: &mut State) {
    let Some(chat) = s.chat.chat.as_ref() else { return };
    let described = !chat.sessions.is_empty() || chat.goal.is_some() || !chat.links.is_empty() || !chat.files.is_empty();
    if s.chat.briefed || described || s.chat.form.is_some() {
        return;
    }
    s.chat.briefed = true;
    s.chat.form = Some(Form { brief: true, ..Form::new(chat) });
}

/// A message that is nothing but a link: the address, when the project does not have it yet.
pub fn offered_link(s: &State) -> Option<ChatLink> {
    let p = &s.chat;
    let text = p.page.open.as_ref().map(|o| o.composer.text.as_str()).or(p.page.compose.as_ref().map(|c| c.prompt.text.as_str()))?.trim();
    if !(text.starts_with("https://") || text.starts_with("http://")) {
        return None;
    }
    let link = link_from(text)?;
    (!p.chat.as_ref()?.links.iter().any(|l| l.url == link.url)).then_some(link)
}

pub fn keep_link(s: &mut State) {
    let (Some(project), Some(link)) = (s.project.clone(), offered_link(s)) else { return };
    if s.chat.link_busy {
        return;
    }
    let mut links = s.chat.chat.as_ref().map(|c| c.links.clone()).unwrap_or_default();
    links.push(link);
    s.chat.link_busy = true;
    if !spawn_here(s, move |c, there| Msg::Linked { result: c.save_project_links(&there, &links).map_err(err), project }) {
        s.chat.link_busy = false;
    }
}

pub fn toggle_form(s: &mut State) {
    s.chat.form = match (&s.chat.form, &s.chat.chat) {
        (None, Some(chat)) => Some(Form::new(chat)),
        _ => None,
    };
}

pub fn form_mut(s: &mut State) -> &mut Form {
    s.chat.form.as_mut().expect("the chat's settings are open")
}

pub fn pick_coordinator(s: &mut State, label: &str) {
    form_mut(s).coordinator.pick(label);
}

pub fn pick_thread(s: &mut State, label: &str) {
    let f = form_mut(s);
    f.thread_open = false;
    if label == SAME_AGENT {
        f.thread = None;
        return;
    }
    let pick = f.thread.get_or_insert_with(|| Pick::new(None, None));
    pick.pick(label);
}

/// A link as typed, with https:// assumed. None when it is not an address.
pub fn link_from(text: &str) -> Option<ChatLink> {
    let text = text.trim();
    if text.is_empty() || text.contains(char::is_whitespace) {
        return None;
    }
    let url = if text.starts_with("http://") || text.starts_with("https://") { text.to_owned() } else { format!("https://{text}") };
    let host = url.split_once("://")?.1.split('/').next()?;
    (host.contains('.') || host.starts_with("localhost")).then(|| ChatLink { title: String::new(), url })
}

pub fn add_link(s: &mut State) {
    let f = form_mut(s);
    match link_from(&f.link.text) {
        Some(link) if f.links.iter().any(|l| l.url == link.url) => f.link = TextEdit::new(""),
        Some(link) => {
            f.links.push(link);
            f.link = TextEdit::new("");
            f.error = None;
        }
        None if f.link.text.trim().is_empty() => {}
        None => f.error = Some("That is not a link. Paste an address like https://example.com/spec.".to_owned()),
    }
}

pub fn remove_link(s: &mut State, url: &str) {
    form_mut(s).links.retain(|l| l.url != url);
}

fn mime_of(path: &std::path::Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("pdf") => "application/pdf",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("svg") => "image/svg+xml",
        Some("md" | "markdown") => "text/markdown",
        Some("txt" | "log") => "text/plain",
        Some("json") => "application/json",
        Some("csv") => "text/csv",
        Some("html" | "htm") => "text/html",
        _ => "application/octet-stream",
    }
}

pub fn choose_files(s: &mut State, tx: &mut Tx) {
    if s.chat.files_busy {
        return;
    }
    let options = FileDialogOptions { title: "Add files to this project".into(), ..Default::default() };
    tx.open_files(options, |s: &mut State, result, _| match result {
        Ok(Some(paths)) => upload(s, paths),
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

/// Uploads one after another, and stops at the first that fails.
pub fn upload(s: &mut State, paths: Vec<std::path::PathBuf>) {
    let Some(project) = s.project.clone() else { return };
    if s.chat.files_busy || s.chat.chat.is_none() || paths.is_empty() {
        return;
    }
    s.chat.files_busy = true;
    if let Some(f) = s.chat.form.as_mut() {
        f.error = None;
    }
    if !spawn_here(s, move |c, there| {
        let mut last = Err("No file was chosen.".to_owned());
        for path in paths {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            last = std::fs::read(&path)
                .map_err(|e| format!("Could not read {name}: {e}"))
                .and_then(|bytes| if bytes.len() > PROJECT_FILE_MAX_BYTES { Err(format!("{name} is larger than 5 MB.")) } else { Ok(bytes) })
                .and_then(|bytes| c.upload_project_file(&there, &name, mime_of(&path), &bytes).map_err(err));
            if last.is_err() {
                break;
            }
        }
        Msg::Files { result: last, project }
    }) {
        s.chat.files_busy = false;
    }
}

pub fn remove_file(s: &mut State, id: &str) {
    let Some(project) = s.project.clone() else { return };
    if s.chat.files_busy {
        return;
    }
    s.chat.files_busy = true;
    if let Some(f) = s.chat.form.as_mut() {
        f.error = None;
    }
    let id = id.to_owned();
    if !spawn_here(s, move |c, there| Msg::Files { result: c.delete_project_file(&there, &id).map_err(err), project }) {
        s.chat.files_busy = false;
    }
}

/// Moves the coordinator to another model of its harness. Its next message starts a fresh session.
pub fn switch_model(s: &mut State, model: &str) {
    let Some(project) = s.project.clone() else { return };
    let Some(chat) = s.chat.chat.as_ref() else { return };
    let Some(session) = shown(&s.chat) else { return };
    let Some(agent) = session.agent.as_ref().filter(|a| a.model != model.trim() && !model.trim().is_empty()) else { return };
    if s.chat.switching {
        return;
    }
    let settings = ChatSettings {
        coordinator: Some(AgentChoice { cli: agent.cli.clone(), model: model.trim().to_owned() }),
        session: Some(session.id.clone()),
        thread: chat.thread_agent.as_ref().map(|a| AgentChoice { cli: a.cli.clone(), model: a.model.clone() }),
        instructions: chat.instructions.clone(),
        max_threads: chat.max_threads,
        goal: chat.goal.clone(),
        links: chat.links.clone(),
        memory: None,
        memory_base: None,
    };
    let model = model.trim().to_owned();
    s.chat.switching = spawn_here(s, move |c, there| Msg::Switched { result: c.save_project_chat(&there, &settings).map_err(err), project, model });
}

pub fn save(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    if s.chat.form.as_ref().is_some_and(|f| !f.link.text.trim().is_empty()) {
        add_link(s);
        if form_mut(s).error.is_some() {
            return;
        }
    }
    // Before any chat the composer's choice is the coordinator.
    let started = s.chat.chat.as_ref().is_some_and(|c| !c.sessions.is_empty());
    let Some(f) = s.chat.form.as_mut().filter(|f| f.ready()) else { return };
    let instructions = f.instructions.text.trim();
    let memory = f.memory.text.trim();
    let memory_edited = memory != f.memory_base;
    let settings = ChatSettings {
        coordinator: started.then(|| f.coordinator.choice()),
        session: None,
        thread: f.thread.as_ref().map(Pick::choice),
        instructions: (!instructions.is_empty()).then(|| instructions.to_owned()),
        max_threads: f.max_threads,
        goal: Some(f.goal.text.trim().to_owned()).filter(|g| !g.is_empty()),
        links: f.links.clone(),
        memory: memory_edited.then(|| (!memory.is_empty()).then(|| memory.to_owned())),
        memory_base: memory_edited.then(|| (!f.memory_base.is_empty()).then(|| f.memory_base.clone())),
    };
    f.busy = true;
    f.error = None;
    if !spawn_here(s, move |c, there| Msg::Saved { result: c.save_project_chat(&there, &settings).map_err(err), project })
        && let Some(f) = s.chat.form.as_mut()
    {
        f.busy = false;
    }
}

/// The composer for the chat's first message, on the agent the settings name.
fn first_message(chat: &ProjectChat) -> Compose {
    Compose::new(chat.coordinator_agent.as_ref().map(|a| (a.cli.as_str(), a.model.as_str())))
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Loaded { project, .. } | Msg::Saved { project, .. } if s.project.as_deref() != Some(&project) => s.chat.loading = false,
        Msg::Files { project, .. } if s.project.as_deref() != Some(&project) => {}
        Msg::Linked { project, .. } if s.project.as_deref() != Some(&project) => {}
        Msg::Switched { project, .. } if s.project.as_deref() != Some(&project) => s.chat.switching = false,
        Msg::Switched { model, result, .. } => {
            s.chat.switching = false;
            match result {
                Ok(chat) => {
                    s.chat.chat = Some(chat);
                    s.toast(format!("The coordinator answers on {model} from your next message."));
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Pulls { project, .. } if s.project.as_deref() != Some(&project) => s.chat.pulls_loading = false,
        Msg::Pulls { result, .. } => {
            s.chat.pulls_loading = false;
            match result {
                Ok(list) => {
                    if s.chat.pull_confirm.as_ref().is_some_and(|id| !list.iter().any(|p| &p.id == id && mergeable(p))) {
                        s.chat.pull_confirm = None;
                    }
                    s.chat.pulls = Some(list);
                }
                // A stale list beats none; only a first load says so.
                Err(e) if s.chat.pulls.is_none() && s.chat.pulls_open => s.toast(e),
                Err(_) => {}
            }
        }
        Msg::Remote { project, .. } if s.project.as_deref() != Some(&project) => {}
        Msg::Remote { machine, result, .. } => {
            if let Ok(chat) = result
                && s.chat.machine.as_deref().unwrap_or("") != machine
            {
                match s.chat.remote.iter_mut().find(|(m, _)| *m == machine) {
                    Some(slot) => slot.1 = chat,
                    None => {
                        s.chat.remote.push((machine, chat));
                        let order = |m: &str| if m.is_empty() { 0 } else { 1 + s.machines.list.iter().position(|x| x.id == m).unwrap_or(usize::MAX - 1) };
                        let mut list = std::mem::take(&mut s.chat.remote);
                        list.sort_by_key(|(m, _)| order(m));
                        s.chat.remote = list;
                    }
                }
            }
        }
        Msg::PullMerged { result } => {
            s.chat.pull_merging = None;
            let failed = match &result {
                Ok(m) => m.results.iter().find(|r| !r.merged).map(|r| format!("Pull request #{} was not merged. {}", r.number, r.reason.as_deref().unwrap_or("GitHub refused it."))),
                Err(e) => Some(e.clone()),
            };
            s.toast(failed.unwrap_or_else(|| "Merged.".to_owned()));
            load_pulls(s);
            refresh(s);
        }
        Msg::Linked { result, .. } => {
            s.chat.link_busy = false;
            match (result, s.chat.chat.as_mut()) {
                (Ok(fresh), Some(chat)) => {
                    if let Some(f) = s.chat.form.as_mut() {
                        f.links.extend(fresh.links.iter().filter(|l| !chat.links.contains(l)).cloned());
                    }
                    chat.links = fresh.links;
                    s.toast("Added the link to the project. Agents can open it from now on.");
                }
                (Err(e), _) => s.toast(e),
                _ => {}
            }
        }
        Msg::Files { result, .. } => {
            s.chat.files_busy = false;
            match (result, s.chat.chat.as_mut()) {
                (Ok(fresh), Some(chat)) => chat.files = fresh.files,
                (Err(e), _) => match s.chat.form.as_mut() {
                    Some(f) => f.error = Some(e),
                    None => s.toast(e),
                },
                _ => {}
            }
            refresh(s);
        }
        Msg::Loaded { result, .. } => {
            s.chat.loading = false;
            match result {
                Ok(chat) => {
                    s.chat.error = None;
                    s.chat.hidden = false;
                    loaded(s, chat);
                }
                Err(e) if e.is_not_found() => s.chat.hidden = true,
                // A stale chat beats an empty one; only a first load becomes an error.
                Err(e) if s.chat.chat.is_some() => s.toast(err(e)),
                Err(e) => s.chat.error = Some(err(e)),
            }
            if s.chat.dirty {
                refresh(s);
            }
        }
        Msg::Saved { result, .. } => match result {
            Ok(chat) => {
                s.chat.form = None;
                s.chat.chat = Some(chat);
                s.toast("Saved the project's settings.");
            }
            Err(e) => {
                if let Some(f) = s.chat.form.as_mut() {
                    f.busy = false;
                    f.error = Some(e);
                }
            }
        },
    }
}

fn loaded(s: &mut State, chat: ProjectChat) {
    let fresh = s.chat.chat.is_none();
    if let Some(before) = s.chat.chat.as_ref() {
        let quiet = s.screen == Screen::Project && news::app_focused();
        news::tell(s.project.as_deref().unwrap_or_default(), &news::between(&before.threads, &chat.threads), quiet);
    }
    if s.chat.drawer.as_ref().is_some_and(|id| !chat.threads.iter().any(|x| &x.id == id)) {
        close_thread(s);
    }
    let asking = chat.threads.iter().find(|x| x.asking).and_then(|x| Some((x.id.clone(), x.run_id.clone()?)));
    s.chat.chat = Some(chat);
    if s.chat.current.as_ref().is_some_and(|id| !s.chat.chat.as_ref().is_some_and(|c| c.sessions.iter().any(|x| &x.feature_id == id))) {
        s.chat.current = None;
    }
    let (feature, run) = shown(&s.chat).map_or((None, None), |x| (Some(x.feature_id.clone()), x.run.clone()));
    crate::screens::card::follow_thread(s, asking.as_ref().map(|(f, r)| (f.as_str(), r.as_str())));
    // The conversation is this page's only while it shows; entering loads it again.
    if s.screen != Screen::Project {
        return;
    }
    let Some(feature) = feature else {
        if s.chat.page.compose.is_none() || fresh {
            let compose = s.chat.chat.as_ref().map(first_message);
            s.chat.page.compose = compose;
        }
        offer_brief(s);
        return;
    };
    let machine = s.chat.machine.clone();
    let Some(o) = s.chat.page.open.as_ref().filter(|o| o.feature == feature && o.machine == machine) else {
        return sessions::open_on(s, machine.as_deref(), &feature);
    };
    // The coordinator is woken by its threads, so a run can start with nobody here asking.
    let Some(run) = run else { return };
    let following = o.streaming.as_deref() == Some(run.id.as_str());
    let known = o.latest_run().is_some_and(|r| r.id == run.id && r.status == run.status);
    if !following && !known {
        sessions::load_detail(s, &feature);
    }
}

/// The threads are followed from every screen, so one that needs the person can say so.
pub fn poll(s: &mut State, t: f64, _tx: &mut Tx) -> bool {
    let watching = s.screen == Screen::Project || (s.settings.beta && !s.chat.hidden);
    if !watching || s.project.is_none() {
        return false;
    }
    let listing = s.screen == Screen::Project && s.chat.pulls_open && s.chat.project == s.project;
    if listing && t - s.chat.pulls_at >= PULLS_EVERY_S {
        s.chat.pulls_at = t;
        load_pulls(s);
    }
    if s.chat.board_seen == s.board_tick {
        return false;
    }
    if s.screen != Screen::Project {
        follow_project(s);
    }
    s.chat.board_seen = s.board_tick;
    refresh(s);
    // The tab's count follows the threads: a turn's end is when a pull request opens.
    if s.chat.pulls.is_some() || s.screen == Screen::Project {
        load_pulls(s);
    }
    true
}

/// Threads of the open project that wait on the person, for the Dock.
pub fn waiting_on_person(s: &State) -> u32 {
    let threads = s.chat.chat.as_ref().filter(|_| s.chat.project == s.project).map(|c| c.threads.as_slice()).unwrap_or_default();
    threads.iter().filter(|x| x.state == bento_client::ThreadState::NeedsYou).count() as u32
}

pub fn on_key(s: &mut State, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if ev.key == Key::Escape && s.chat.form.as_ref().is_some_and(|f| !f.busy) {
        s.chat.form = None;
        return true;
    }
    if ev.key == Key::Escape && s.chat.form.is_none() && s.chat.drawer.is_some() {
        close_thread(s);
        return true;
    }
    false
}

pub fn inspector(s: &State, _cx: &mut rune::Cx<State>, t: &crate::theme::Tokens, k: &rune_kit::Kit, layer: &mut Vec<rune::El>) -> Option<rune::El> {
    view::side(s, t, k, layer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn chat(v: serde_json::Value) -> ProjectChat {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn the_settings_open_on_what_is_saved() {
        let f = Form::new(&chat(json!({"maxThreads": 5, "instructions": "Small threads.",
            "coordinatorAgent": {"name": "n", "cli": "codex", "model": "gpt-6"}})));
        assert_eq!((f.coordinator.cli, f.coordinator.model.text.as_str()), ("codex", "gpt-6"));
        assert!(f.thread.is_none() && f.ready());
        assert_eq!((f.max_threads, f.instructions.text.as_str()), (5, "Small threads."));
        // An agent this app does not offer falls back to the first harness and its model.
        let f = Form::new(&chat(json!({"maxThreads": 3, "coordinatorAgent": {"name": "n", "cli": "fake", "model": "fake-1"}})));
        assert_eq!((f.coordinator.cli, f.coordinator.model.text.as_str()), (HARNESSES[0].0, HARNESSES[0].2));
    }

    #[test]
    fn a_typed_link_gets_a_scheme_and_must_be_an_address() {
        assert_eq!(link_from(" example.com/spec ").unwrap().url, "https://example.com/spec");
        assert_eq!(link_from("http://localhost:3000/docs").unwrap().url, "http://localhost:3000/docs");
        assert!(link_from("the spec").is_none() && link_from("spec").is_none() && link_from("").is_none());
    }

    #[test]
    fn spend_reads_as_a_floor_when_an_agent_reports_no_cost() {
        let usage = |v| serde_json::from_value::<bento_client::ChatUsage>(v).unwrap();
        assert_eq!(view::usage_line(&usage(json!({}))), None);
        assert_eq!(view::usage_line(&usage(json!({"agentSeconds": 45}))).unwrap(), "45s of agent time");
        assert_eq!(view::usage_line(&usage(json!({"costUsd": 6.184, "agentSeconds": 11_520}))).unwrap(), "$6.18 · 3h 12m of agent time");
        assert_eq!(view::usage_line(&usage(json!({"costUsd": 0.5, "agentSeconds": 600, "runsWithoutCost": 2}))).unwrap(), "$0.50 or more · 10m of agent time");
    }

    #[test]
    fn the_settings_open_on_the_saved_memory() {
        let saved = chat(json!({"maxThreads": 3, "memory": "- A note."}));
        let f = Form::new(&saved);
        assert_eq!(f.memory.text, "- A note.");
    }

    #[test]
    fn picking_another_harness_takes_its_model() {
        let mut p = Pick::new(Some("claude-code"), Some("claude-fable-5-2"));
        p.pick("Claude Code");
        assert_eq!(p.model.text, "claude-fable-5-2");
        p.pick("Codex CLI");
        assert_eq!((p.cli, p.model.text.as_str()), ("codex", "gpt-5-codex"));
    }
}
