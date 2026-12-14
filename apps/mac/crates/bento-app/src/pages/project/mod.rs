//! The Project page: the project's chat with its coordinator, and the
//! threads the coordinator runs. The chat itself is the Sessions page's
//! conversation, held here in a state of its own.

mod scenes;
mod view;

use bento_client::{AgentChoice, ChatLink, ChatSettings, PROJECT_FILE_MAX_BYTES, ProjectChat};
use rune::{FileDialogOptions, Key, KeyEvent, TextEdit, Tx};

use crate::data::err;
use crate::pages::sessions::{self, Compose, HARNESSES, starting_model};
use crate::state::{Screen, State};

pub use scenes::SCENES;
pub use view::{thread_questions, toolbar, view};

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

pub struct Form {
    pub goal: TextEdit,
    pub links: Vec<ChatLink>,
    /// The link being typed.
    pub link: TextEdit,
    /// Files are saved as they are added or removed, apart from the rest.
    pub files_busy: bool,
    pub coordinator: Pick,
    /// None: threads run on the coordinator's agent.
    pub thread: Option<Pick>,
    pub thread_open: bool,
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
            goal: TextEdit::new(chat.goal.as_deref().unwrap_or("")),
            links: chat.links.clone(),
            link: TextEdit::new(""),
            files_busy: false,
            coordinator: agent(&chat.coordinator_agent).unwrap_or_else(|| Pick::new(None, None)),
            thread: agent(&chat.thread_agent),
            thread_open: false,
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

/// The thread whose row is open, and the message being written to it.
pub struct Peek {
    pub thread: String,
    pub reply: TextEdit,
    pub busy: bool,
    pub error: Option<String>,
}

#[derive(Default)]
pub struct PageState {
    pub project: Option<String>,
    /// The chat's conversation, and the composer for its first message.
    pub page: sessions::PageState,
    pub chat: Option<ProjectChat>,
    pub error: Option<String>,
    /// The server has no chat routes for this person: beta features are off.
    pub hidden: bool,
    loading: bool,
    dirty: bool,
    pub form: Option<Form>,
    pub peek: Option<Peek>,
    /// Closed threads are listed, not only counted.
    pub closed_open: bool,
    /// The question of the first thread that is asking.
    pub asked: crate::screens::card::Questions,
    board_seen: u64,
}

pub enum Msg {
    Loaded { project: String, result: Result<ProjectChat, bento_client::Error> },
    Saved { project: String, result: Result<ProjectChat, String> },
    Files { project: String, result: Result<ProjectChat, String> },
    Told { thread: String, result: Result<(), String> },
    Stopped { thread: String, result: Result<(), String> },
}

pub fn enter(s: &mut State) {
    if s.chat.project != s.project {
        s.chat = PageState { project: s.project.clone(), ..PageState::default() };
        s.chat.page.project = s.project.clone();
    }
    s.chat.board_seen = s.board_tick;
    refresh(s);
    crate::pages::settings::agents::load_tools(s);
    if let Some(o) = s.chat.page.open.as_mut() {
        o.streaming = None;
        let feature = o.feature.clone();
        sessions::load_detail(s, &feature);
    }
}

pub fn leave(s: &mut State) {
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
    if !s.conn.spawn(move |c| Msg::Loaded { result: c.project_chat(&project), project }) {
        s.chat.loading = false;
    }
}

/// The first message made the chat's conversation.
pub fn started(s: &mut State, feature: &str) {
    if let Some(chat) = s.chat.chat.as_mut() {
        chat.feature_id = Some(feature.to_owned());
    }
    refresh(s);
}

pub fn open_thread(s: &mut State, id: &str) {
    crate::pages::show(s, Screen::Sessions);
    sessions::open_session(s, id);
}

pub fn peek(s: &mut State, id: &str) {
    s.chat.peek = match &s.chat.peek {
        Some(p) if p.thread == id => None,
        _ => Some(Peek { thread: id.to_owned(), reply: TextEdit::new(""), busy: false, error: None }),
    };
}

pub fn peek_mut(s: &mut State) -> &mut Peek {
    s.chat.peek.as_mut().expect("a thread's row is open")
}

/// Sends the open row's message to its thread.
pub fn tell(s: &mut State) {
    let Some(p) = s.chat.peek.as_mut() else { return };
    let text = p.reply.text.trim().to_owned();
    if text.is_empty() || p.busy {
        return;
    }
    p.busy = true;
    p.error = None;
    let thread = p.thread.clone();
    if !s.conn.spawn(move |c| Msg::Told { result: c.message_feature(&thread, &text).map(|_| ()).map_err(err), thread })
        && let Some(p) = s.chat.peek.as_mut()
    {
        p.busy = false;
    }
}

/// Stops a working thread's turn, or its run where the agent cannot be interrupted.
pub fn stop_thread(s: &mut State, id: &str) {
    let Some(run) = s.chat.chat.as_ref().and_then(|c| c.threads.iter().find(|x| x.id == id)).and_then(|x| x.run_id.clone()) else { return };
    let Some(p) = s.chat.peek.as_mut().filter(|p| p.thread == id && !p.busy) else { return };
    p.busy = true;
    p.error = None;
    let thread = id.to_owned();
    if !s.conn.spawn(move |c| {
        let result = c.interrupt_run(&run).map(|_| ()).or_else(|_| c.cancel_run(&run).map(|_| ()));
        Msg::Stopped { result: result.map_err(err), thread }
    }) && let Some(p) = s.chat.peek.as_mut()
    {
        p.busy = false;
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
    if s.chat.form.as_ref().is_none_or(|f| f.files_busy) {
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
    let Some(f) = s.chat.form.as_mut().filter(|f| !f.files_busy) else { return };
    f.files_busy = true;
    f.error = None;
    if !s.conn.spawn(move |c| {
        let mut last = Err("No file was chosen.".to_owned());
        for path in paths {
            let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            last = std::fs::read(&path)
                .map_err(|e| format!("Could not read {name}: {e}"))
                .and_then(|bytes| if bytes.len() > PROJECT_FILE_MAX_BYTES { Err(format!("{name} is larger than 5 MB.")) } else { Ok(bytes) })
                .and_then(|bytes| c.upload_project_file(&project, &name, mime_of(&path), &bytes).map_err(err));
            if last.is_err() {
                break;
            }
        }
        Msg::Files { result: last, project }
    }) && let Some(f) = s.chat.form.as_mut()
    {
        f.files_busy = false;
    }
}

pub fn remove_file(s: &mut State, id: &str) {
    let Some(project) = s.project.clone() else { return };
    let Some(f) = s.chat.form.as_mut().filter(|f| !f.files_busy) else { return };
    f.files_busy = true;
    f.error = None;
    let id = id.to_owned();
    if !s.conn.spawn(move |c| Msg::Files { result: c.delete_project_file(&project, &id).map_err(err), project })
        && let Some(f) = s.chat.form.as_mut()
    {
        f.files_busy = false;
    }
}

pub fn save(s: &mut State) {
    let Some(project) = s.project.clone() else { return };
    if s.chat.form.as_ref().is_some_and(|f| !f.link.text.trim().is_empty()) {
        add_link(s);
        if form_mut(s).error.is_some() {
            return;
        }
    }
    let Some(f) = s.chat.form.as_mut().filter(|f| f.ready()) else { return };
    let instructions = f.instructions.text.trim();
    let settings = ChatSettings {
        coordinator: f.coordinator.choice(),
        thread: f.thread.as_ref().map(Pick::choice),
        instructions: (!instructions.is_empty()).then(|| instructions.to_owned()),
        max_threads: f.max_threads,
        goal: Some(f.goal.text.trim().to_owned()).filter(|g| !g.is_empty()),
        links: f.links.clone(),
    };
    f.busy = true;
    f.error = None;
    if !s.conn.spawn(move |c| Msg::Saved { result: c.save_project_chat(&project, &settings).map_err(err), project })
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
        Msg::Files { result, .. } => {
            if let Some(f) = s.chat.form.as_mut() {
                f.files_busy = false;
            }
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
        Msg::Told { thread, result } | Msg::Stopped { thread, result } => {
            if let Some(p) = s.chat.peek.as_mut().filter(|p| p.thread == thread) {
                p.busy = false;
                match result {
                    Ok(()) => p.reply = TextEdit::new(""),
                    Err(e) => p.error = Some(e),
                }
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
                // A composer not yet typed in follows the agent just saved.
                if chat.feature_id.is_none() && s.chat.page.compose.as_ref().is_some_and(|c| c.prompt.text.is_empty() && !c.busy) {
                    s.chat.page.compose = Some(first_message(&chat));
                }
                s.chat.chat = Some(chat);
                s.toast("Saved the chat's settings.");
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
    let (feature, run) = (chat.feature_id.clone(), chat.run.clone());
    let fresh = s.chat.chat.is_none();
    if s.chat.peek.as_ref().is_some_and(|p| !chat.threads.iter().any(|x| x.id == p.thread)) {
        s.chat.peek = None;
    }
    let asking = chat.threads.iter().find(|x| x.asking).and_then(|x| Some((x.id.clone(), x.run_id.clone()?)));
    s.chat.chat = Some(chat);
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
        return;
    };
    let Some(o) = s.chat.page.open.as_ref().filter(|o| o.feature == feature) else {
        return sessions::open_session(s, &feature);
    };
    // The coordinator is woken by its threads, so a run can start with nobody here asking.
    let Some(run) = run else { return };
    let following = o.streaming.as_deref() == Some(run.id.as_str());
    let known = o.latest_run().is_some_and(|r| r.id == run.id && r.status == run.status);
    if !following && !known {
        sessions::load_detail(s, &feature);
    }
}

pub fn poll(s: &mut State, _t: f64, _tx: &mut Tx) -> bool {
    if s.screen != Screen::Project || s.chat.board_seen == s.board_tick {
        return false;
    }
    s.chat.board_seen = s.board_tick;
    refresh(s);
    true
}

pub fn on_key(s: &mut State, ev: &KeyEvent, _tx: &mut Tx) -> bool {
    if ev.key == Key::Escape && s.chat.form.as_ref().is_some_and(|f| !f.busy) {
        s.chat.form = None;
        return true;
    }
    if ev.key == Key::Escape && s.chat.form.is_none() && s.chat.peek.as_ref().is_some_and(|p| !p.busy) {
        s.chat.peek = None;
        return true;
    }
    false
}

pub fn inspector(_s: &State, _cx: &mut rune::Cx<State>, _t: &crate::theme::Tokens, _k: &rune_kit::Kit, _layer: &mut Vec<rune::El>) -> Option<rune::El> {
    None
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
    fn picking_another_harness_takes_its_model() {
        let mut p = Pick::new(Some("claude-code"), Some("claude-fable-5-2"));
        p.pick("Claude Code");
        assert_eq!(p.model.text, "claude-fable-5-2");
        p.pick("Codex CLI");
        assert_eq!((p.cli, p.model.text.as_str()), ("codex", "gpt-5-codex"));
    }
}
