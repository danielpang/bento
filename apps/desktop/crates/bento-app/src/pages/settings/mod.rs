//! The Settings page: what a local person can set from this Mac.

pub(crate) mod agent_form;
pub(crate) mod agents;
mod app_icon;
mod background;
mod config;
mod connections;
pub(crate) mod fixtures;
pub mod browser;
mod github;
mod keyboard;
mod linear;
mod local;
mod mcp;
mod projects;
mod providers;
mod skills;
mod theme_editor;
mod scene_editor;
pub(crate) mod themes;

use bento_client::{AccountLogin, AgentAccount, AgentProfile, AgentTool, CatalogProvider, Feature, Health, MachineSettings, Pipeline, Project, SavedSecret, SkillList};
use rune::{Cx, El, KeyEvent, ScrollSpec, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Dialog, Kit, SegmentedControl, Switch};

use crate::data;
use crate::icons;
use crate::pages::Scene;
use crate::state::{Screen, State};
use crate::theme::{self, Motion, Tokens, label, Touch};

pub const TITLE: &str = "Settings";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Section {
    #[default]
    Agents,
    Skills,
    Projects,
    Github,
    Linear,
    Mcp,
    Config,
    Providers,
    Browser,
    Local,
    Appearance,
    Shortcuts,
    Account,
}

const SECTIONS: [(Section, &str, &str); 13] = [
    (Section::Agents, "agents", "Agents"),
    (Section::Skills, "skills", "Skills"),
    (Section::Projects, "projects", "Projects"),
    (Section::Github, "github", "GitHub"),
    (Section::Linear, "linear", "Linear"),
    (Section::Mcp, "mcp", "MCP"),
    (Section::Config, "config", "Config"),
    (Section::Providers, "providers", "Providers"),
    (Section::Browser, "browser", "Browser"),
    (Section::Local, "local", "Local Bento"),
    (Section::Appearance, "appearance", "Appearance"),
    (Section::Shortcuts, "shortcuts", "Keyboard shortcuts"),
    (Section::Account, "account", "Account"),
];

/// Which of a theme's two variants the window shows.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Mode {
    #[default]
    System,
    Light,
    Dark,
}

const MODES: [(Mode, &str, &rune::Icon); 3] = [(Mode::System, "System", &icons::LAPTOP), (Mode::Light, "Light", &icons::SUN), (Mode::Dark, "Dark", &icons::MOON)];

#[derive(Default)]
pub enum Load<T> {
    #[default]
    Loading,
    Failed(String),
    Ready(T),
}

impl<T> From<Result<T, String>> for Load<T> {
    fn from(r: Result<T, String>) -> Self {
        match r {
            Ok(v) => Load::Ready(v),
            Err(e) => Load::Failed(e),
        }
    }
}

type Work = Box<dyn FnOnce(&bento_client::Client) -> Result<(), String> + Send>;

pub enum Pending {
    RemoveSecret(String),
    RemoveProfile(String),
    RemoveStage(String),
    /// By name.
    RemoveSkill(bento_client::SkillRef),
    /// A custom theme, by id.
    RemoveTheme(String),
    Restart,
}

pub struct Confirm {
    pub title: String,
    pub description: String,
    pub label: &'static str,
    pub danger: bool,
    pub action: Pending,
}

#[derive(Clone, Copy)]
pub enum Reload {
    Secrets,
    Profiles,
    Pipeline,
    Machine,
    Skills,
}

#[derive(Default)]
pub struct PageState {
    pub section: Section,
    /// The server the page last loaded from; a restart brings a new one.
    loaded_for: Option<String>,
    pub busy: bool,
    pub open_select: Option<&'static str>,
    pub confirm: Option<Confirm>,
    pub beta: bool,
    pub mode: Mode,
    /// The chosen theme's id, in `custom` or `theme::catalog::THEMES`.
    pub theme: String,
    /// The themes this person keeps, as their folders were last read, by name.
    pub custom: Vec<theme::custom::Custom>,
    /// The ids of the themes Next Theme goes through.
    pub rotation: Vec<String>,
    /// A custom theme being made or changed, which the window shows until it is saved or cancelled.
    pub editor: Option<theme_editor::Editor>,
    pub theme_name: TextEdit,
    pub theme_code: TextEdit,
    /// Whether the hidden sidebar's rail shows the live cards as orbs. Off by
    /// default.
    pub rail_live: bool,
    /// The notice that `/agent-<name>` moves a conversation is not shown.
    pub agent_switch_quiet: bool,
    /// Whether agents fall back to OpenCode Zen's free models, as the server last said.
    pub free_models: Option<bento_client::FreeModels>,
    pub agents: agents::Agents,
    pub skills: Load<SkillList>,
    pub projects: projects::Projects,
    pub local: local::Local,
    pub browser: browser::Page,
    pub github: github::Page,
    pub linear: linear::Page,
    pub mcp: mcp::Page,
    pub config: config::Page,
    pub providers: providers::Page,
}

pub enum Msg {
    Secrets(Result<Vec<SavedSecret>, String>),
    Profiles(Result<Vec<AgentProfile>, String>),
    Projects(Result<Vec<Project>, String>),
    Skills(Result<SkillList, String>),
    Pipeline { project: String, result: Result<(Pipeline, Vec<Feature>), String> },
    Cards { project: String, result: Result<usize, String> },
    Health(Result<Health, String>),
    Flags(bool),
    /// Something under the themes folder changed.
    ThemesChanged,
    /// A shader on trial has drawn its time (`theme::trial`).
    ShaderSettled(u32),
    FreeModels(Result<bento_client::FreeModels, String>),
    Saved { name: &'static str, result: Result<(), String> },
    Acted { reload: Reload, result: Result<(), String> },
    Renamed(Result<(), String>),
    SessionArchiveSaved(Result<Project, String>),
    ProjectRemoved(Result<String, String>),
    StageSaved(Result<(), String>),
    Active(Result<usize, String>),
    Tools(Result<Vec<AgentTool>, String>),
    Catalog(Result<Vec<CatalogProvider>, String>),
    /// One tool's models, as `/api/catalog/models/:cli` lists them.
    AgentModels(String, Result<Vec<CatalogProvider>, String>),
    ProfileSaved(Result<(), String>),
    Machine(Option<MachineSettings>),
    Accounts(Result<Vec<AgentAccount>, String>),
    AccountActed(Result<(), String>),
    LoginStarted { provider: &'static str, result: Result<AccountLogin, String> },
    LoginEnded { id: String, result: Result<bool, String> },
    Browser(browser::Msg),
    Github(github::Msg),
    Linear(linear::Msg),
    ProjectLinear(projects::linear::Msg),
    Mcp(mcp::Msg),
    Config(config::Msg),
    Providers(providers::Msg),
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        // Keys and subscriptions decide the free fallback, so it is asked again with them.
        Msg::Secrets(r) => {
            s.settings.agents.secrets = r.into();
            load_free_models(s);
        }
        Msg::Profiles(r) => s.settings.agents.profiles = r.into(),
        Msg::Skills(r) => s.settings.skills = r.into(),
        Msg::Projects(r) => projects::listed(s, r),
        Msg::Pipeline { project, result } => {
            if s.settings.projects.open.as_deref() == Some(&project) {
                s.settings.projects.pipeline = result.into();
            }
        }
        Msg::Cards { project, result } => {
            if let Some(r) = s.settings.projects.remove.as_mut().filter(|r| r.id == project) {
                r.cards = result.ok();
            }
        }
        Msg::Health(r) => s.settings.local.health = r.into(),
        Msg::Flags(beta) => s.settings.beta = beta,
        Msg::ThemesChanged => themes::reload(s),
        Msg::ShaderSettled(trial) => theme::trial::settled(trial),
        // A failed read keeps what was known: an older server has no answer, and none is no fallback.
        Msg::FreeModels(Ok(free)) => s.settings.free_models = Some(free),
        Msg::FreeModels(Err(_)) => {}
        Msg::Saved { name, result } => agents::saved(s, name, result),
        Msg::Acted { reload, result } => {
            s.settings.busy = false;
            if let Err(e) = result {
                s.toast(e);
            }
            match reload {
                Reload::Secrets => agents::load_secrets(s),
                Reload::Profiles => {
                    agents::reload_profiles(s);
                    projects::load_pipeline(s);
                    data::refetch_board(s);
                }
                Reload::Pipeline => {
                    projects::load_pipeline(s);
                    data::refetch_board(s);
                }
                Reload::Machine => connections::load_machine(s),
                Reload::Skills => crate::skills::load(s),
            }
        }
        Msg::Renamed(result) => {
            s.settings.busy = false;
            match result {
                Ok(()) => {
                    s.settings.projects.rename = None;
                    projects::load(s);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::SessionArchiveSaved(result) => projects::archive_saved(s, result),
        Msg::ProjectRemoved(result) => {
            s.settings.busy = false;
            match result {
                Ok(note) => {
                    s.settings.projects.remove = None;
                    s.toast(note);
                    projects::load(s);
                }
                // Kept open: the usual refusal is an agent still working a card.
                Err(e) => s.toast(e),
            }
        }
        Msg::StageSaved(result) => {
            s.settings.busy = false;
            match result {
                Ok(()) => {
                    s.settings.projects.stage = None;
                    projects::load_pipeline(s);
                    data::refetch_board(s);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Active(result) => local::checked(s, result),
        Msg::Tools(r) => {
            s.settings.agents.tools = r.into();
            crate::pages::sessions::prefer_installed(s);
        }
        Msg::Catalog(r) => s.settings.agents.catalog = r.into(),
        // A failed ask leaves the catalog standing in for that tool.
        Msg::AgentModels(cli, Ok(providers)) => {
            s.settings.agents.listed.insert(cli, providers);
        }
        Msg::AgentModels(cli, Err(_)) => {
            s.settings.agents.listed.remove(&cli);
        }
        Msg::ProfileSaved(result) => agent_form::saved(s, result),
        Msg::Machine(m) => s.settings.agents.connections.machine = m,
        Msg::Accounts(r) => {
            s.settings.agents.connections.accounts = r.into();
            load_free_models(s);
        }
        Msg::AccountActed(result) => connections::acted(s, result),
        Msg::LoginStarted { provider, result } => connections::started(s, provider, result),
        Msg::LoginEnded { id, result } => connections::ended(s, id, result),
        Msg::Browser(m) => browser::apply(s, m),
        Msg::Github(m) => github::apply(s, m),
        Msg::Linear(m) => linear::apply(s, m),
        Msg::ProjectLinear(m) => projects::linear::apply(s, m),
        Msg::Mcp(m) => mcp::apply(s, m),
        Msg::Config(m) => config::apply(s, m),
        Msg::Providers(m) => providers::apply(s, m),
    }
}

pub fn enter(s: &mut State) {
    let Some(base) = s.conn.base_url().map(str::to_owned) else { return };
    s.settings.loaded_for = Some(base);
    s.settings.busy = false;
    agents::enter(s);
    crate::skills::load(s);
    projects::enter(s);
    local::enter(s);
    browser::enter(s);
    github::enter(s);
    linear::enter(s);
    mcp::enter(s);
    config::enter(s);
    providers::enter(s);
    crate::screens::onboarding::load_flag(s);
    s.conn.spawn(|c| Msg::Flags(c.flags().is_ok_and(|f| f.beta_testers)));
}

/// The API key each provider tab is lit by, as the console's
/// `PROVIDER_API_KEYS`.
pub const PROVIDER_API_KEYS: [&str; agents::PROVIDERS.len()] = {
    let mut keys = [""; agents::PROVIDERS.len()];
    let mut i = 0;
    while i < keys.len() {
        keys[i] = agents::PROVIDERS[i].1[0];
        i += 1;
    }
    keys
};

/// Asks whether agents run on OpenCode Zen's free models because nothing else is set up.
pub fn load_free_models(s: &mut State) {
    s.conn.spawn(|c| Msg::FreeModels(c.free_models().map_err(data::err)));
}

/// The free tool and model, while nothing else is set up to run on.
pub fn free_models(s: &State) -> Option<&bento_client::FreeModels> {
    s.settings.free_models.as_ref().filter(|f| f.active)
}

pub fn load_keys(s: &mut State) {
    agents::load_secrets(s);
}

/// The model provider keys panel from Agents, which the walkthrough embeds so it cannot drift.
pub fn provider_keys(s: &State, t: &Tokens, k: &Kit) -> El {
    agents::keys(s, t, k)
}

/// The subscriptions panel from Agents, embedded in the walkthrough beside the keys.
pub fn subscriptions(s: &State, t: &Tokens, k: &Kit) -> El {
    connections::view(s, t, k)
}

/// Reads the subscriptions again, unless a sign in is under way.
pub fn load_subscriptions(s: &mut State) {
    if s.settings.agents.connections.login.is_none() {
        connections::enter(s);
    }
}

/// Connected subscriptions that need no reconnect, once read.
pub fn connected_subscriptions(s: &State) -> Option<usize> {
    match &s.settings.agents.connections.accounts {
        Load::Ready(a) => Some(a.iter().filter(|x| !x.reconnect_required).count()),
        _ => None,
    }
}

/// Opens on `section` the next time the page shows.
pub fn show_section(s: &mut State, section: Section) {
    s.settings.section = section;
    s.settings.open_select = None;
}

/// The confirm dialog, for a view outside this page that embeds one of its panels.
pub fn confirm_over(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    confirm(s, t, k, layer);
}

pub fn leave(s: &mut State) {
    s.settings.open_select = None;
}

/// The page is already showing when a restart brings a new server, so it loads again here.
pub fn poll(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    if mcp::poll(s, tx) || browser::poll(s, now, tx) {
        return true;
    }
    if s.screen != Screen::Settings || s.conn.base_url().is_none() || s.conn.base_url() == s.settings.loaded_for.as_deref() {
        return false;
    }
    enter(s);
    true
}

pub fn on_key(_s: &mut State, _ev: &KeyEvent, _tx: &mut Tx) -> bool {
    false
}

pub fn inspector(_s: &State, _cx: &mut Cx<State>, _t: &Tokens, _k: &Kit, _layer: &mut Vec<El>) -> Option<El> {
    None
}

pub fn toolbar(_s: &State, _cx: &mut Cx<State>, _t: &Tokens, _k: &Kit) -> Option<El> {
    None
}

/// The window's palette: the person's choice here, else the system's.
/// The variant the window wears: the one being edited, else the mode's.
pub fn window_dark(s: &State, system: bool) -> bool {
    editing(s).map_or_else(|| dark(s, system), |e| e.dark)
}

pub fn dark(s: &State, system: bool) -> bool {
    match s.settings.mode {
        Mode::System => system,
        Mode::Dark => true,
        Mode::Light => false,
    }
}

fn appearance_file() -> std::path::PathBuf {
    data::data_dir().join("mac-app").join("appearance")
}

fn theme_file() -> std::path::PathBuf {
    data::data_dir().join("mac-app").join("theme")
}

/// The theme being edited, while its page shows: the window wears it.
pub fn editing(s: &State) -> Option<&theme_editor::Editor> {
    s.settings.editor.as_ref().filter(|_| s.screen == Screen::Settings && s.settings.section == Section::Appearance)
}

/// The name the editor's draft draws its scene under, which no theme's id can be.
pub const DRAFT_SCENE: &str = "draft scene";

/// The window's tokens: a theme being edited on this page, else the chosen one.
pub fn window_tokens(s: &State, system_dark: bool) -> Tokens {
    match editing(s) {
        Some(e) => theme::derive(e.draft.palette(e.dark), e.dark),
        None => theme::tokens(&s.settings.theme, dark(s, system_dark), &s.settings.custom),
    }
}

fn rail_live_file() -> std::path::PathBuf {
    data::data_dir().join("mac-app").join("rail-live-cards")
}

pub fn load_appearance(s: &mut State) {
    crate::backdrop::load(s);
    crate::app_icon::load(s);
    s.settings.rail_live = rail_live_file().exists();
    crate::agent_command::load_quiet(s);
    crate::browser::load(s);
    s.settings.mode = match std::fs::read_to_string(appearance_file()).as_deref().map(str::trim) {
        Ok("dark") => Mode::Dark,
        Ok("light") => Mode::Light,
        _ => Mode::System,
    };
    themes::load(s);
    let id = std::fs::read_to_string(theme_file()).unwrap_or_default().trim().to_owned();
    s.settings.theme = if themes::is_known(s, &id) { id } else { theme::catalog::BENTO.to_owned() };
    themes::say_left_out(s);
}

pub fn cycle_theme(s: &mut State, forward: bool) {
    themes::cycle(s, forward);
}

/// Writes `value` to `path`, or removes the file when there is nothing to keep.
pub(crate) fn keep(s: &mut State, path: std::path::PathBuf, value: Option<&str>) {
    let result = match value {
        None => std::fs::remove_file(&path).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) }),
        Some(v) => path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&path, v)),
    };
    if let Err(e) = result {
        s.toast(e.to_string());
    }
}

fn choose_mode(s: &mut State, mode: Mode) {
    s.settings.mode = mode;
    let value = match mode {
        Mode::System => None,
        Mode::Dark => Some("dark"),
        Mode::Light => Some("light"),
    };
    keep(s, appearance_file(), value);
}

/// A person pressed a theme's card: a shader left out after a crash gets another try.
pub(crate) fn pick_theme(s: &mut State, id: String) {
    if let Some(shader) = s.settings.custom.iter().find(|c| c.id == id).and_then(|c| c.shader.as_ref()) {
        theme::trial::retry(shader.mark());
    }
    choose_theme(s, id);
}

fn choose_theme(s: &mut State, id: String) {
    keep(s, theme_file(), (id != theme::catalog::BENTO).then_some(id.as_str()));
    s.settings.theme = id;
    crate::backdrop::follow_theme(s);
}

fn choose_rail_live(s: &mut State, on: bool) {
    s.settings.rail_live = on;
    let path = rail_live_file();
    let result = if on {
        path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&path, "on"))
    } else {
        std::fs::remove_file(&path).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) })
    };
    if let Err(e) = result {
        s.toast(e.to_string());
    }
}

/// What the sidecar is started with, over this process's environment.
pub fn sidecar_env() -> Vec<(String, String)> {
    local::saved()
}

pub fn toggle_select(s: &mut State, id: &'static str) {
    s.settings.open_select = if s.settings.open_select == Some(id) { None } else { Some(id) };
}

/// The page title. An empty description renders no subtitle line.
pub fn heading(title: &str, description: &str, t: &Tokens) -> El {
    let h = col().key("settings-heading").w_full().gap(4.0).pb(2.0).child(label(title.to_owned(), 17.0, 600.0, t.text));
    if description.is_empty() {
        return h;
    }
    h.child(label(description.to_owned(), 12.5, 400.0, t.dim).wrap())
}

pub fn panel(key: &str, t: &Tokens) -> El {
    col().key(key.to_owned()).w_full().padding(16.0).gap(12.0).radius(10.0).fill(t.panel).border(1.0, t.line)
}

pub fn title_row(title: &str, trailing: Option<El>, t: &Tokens) -> El {
    let r = row().w_full().gap(10.0).center_y().child(label(title.to_owned(), 13.5, 600.0, t.text).truncate().shrink()).child(spacer());
    match trailing {
        Some(e) => r.child(e),
        None => r,
    }
}

pub fn note(text: impl Into<String>, t: &Tokens) -> El {
    label(text, 12.0, 400.0, t.faint).wrap()
}

pub fn state_line(text: &str, t: &Tokens) -> El {
    label(text.to_owned(), 12.5, 400.0, t.faint).key("settings-state")
}

pub fn line(t: &Tokens) -> El {
    el().w_full().h(1.0).fill(t.line)
}

pub fn view(s: &State, _cx: &mut Cx<State>, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let body = match s.settings.section {
        Section::Agents => agents::view(s, t, k, layer),
        Section::Skills => skills::view(s, t, k),
        Section::Projects => projects::view(s, t, k, layer),
        Section::Github => github::view(s, t, k, layer),
        Section::Linear => linear::view(s, t, k, layer),
        Section::Mcp => mcp::view(s, t, k, layer),
        Section::Config => config::view(s, t, k, layer),
        Section::Providers => providers::view(s, t, k, layer),
        Section::Browser => browser::view(s, t, k),
        Section::Local => local::view(s, t, k, layer),
        Section::Appearance => appearance(s, t, k),
        Section::Shortcuts => keyboard::view(t),
        Section::Account => crate::screens::onboarding::account(s, t, k),
    };
    confirm(s, t, k, layer);
    let content = col().key("settings-content").w_full().max_w(680.0).px(28.0).py(22.0).gap(14.0).child(body);
    let mut out = row().key("settings").w_full().h_full();
    // The browser is the third panel, so the section beside it takes the list's room.
    if !s.covered() {
        out = out.child(nav(s, t)).child(el().w(1.0).h_full().fill(t.line));
    }
    out.child(col().key("settings-scroll").grow(1.0).shrink().min_w(0.0).h_full().scroll(ScrollSpec::default()).child(content))
}

fn nav_icon(section: Section) -> &'static rune::Icon {
    match section {
        Section::Agents => &icons::AGENT,
        Section::Skills => &icons::BOOK,
        Section::Projects => &icons::FOLDER,
        Section::Github => &icons::GIT,
        Section::Linear => &icons::TICKET,
        Section::Mcp => &icons::PLUG,
        Section::Config => &icons::SLIDERS,
        Section::Providers => &icons::SWARMS,
        Section::Browser => &icons::GLOBE,
        Section::Local => &icons::LAPTOP,
        Section::Appearance => &icons::PALETTE,
        Section::Shortcuts => &icons::KEYBOARD,
        Section::Account => &icons::PERSON,
    }
}

fn nav_row(key: String, name: &str, glyph: &'static rune::Icon, on: bool, t: &Tokens) -> El {
    let r = row()
        .key(key)
        .w_full()
        .h(32.0)
        .px(10.0)
        .gap(10.0)
        .radius(7.0)
        .center_y()
        .role("tab")
        .label(name.to_owned())
        .focusable(true).touch(t)
        .child(rune::icon(glyph, 16.0).color(if on { t.text } else { t.dim }))
        .child(label(name.to_owned(), 13.0, 450.0, if on { t.text } else { t.dim }).truncate().shrink());
    if on { r.fill(t.raised) } else { r }
}

fn nav(s: &State, t: &Tokens) -> El {
    let mut n = col().key("settings-nav").w(196.0).h_full().padding(12.0).gap(2.0);
    for (section, id, name) in SECTIONS {
        n = n.child(nav_row(format!("settings-nav-{id}"), name, nav_icon(section), s.settings.section == section, t).on_press(move |s: &mut State| {
            s.settings.section = section;
            s.settings.open_select = None;
        }));
    }
    n
}

fn confirm(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let Some(c) = &s.settings.confirm else { return };
    let busy = s.settings.busy;
    let go = |s: &mut State, _: &mut Tx| {
        let Some(c) = s.settings.confirm.take() else { return };
        let spawn = |s: &mut State, reload: Reload, work: Work| {
            s.settings.busy = true;
            if !s.conn.spawn(move |c| Msg::Acted { reload, result: work(&c) }) {
                s.settings.busy = false;
            }
        };
        match c.action {
            Pending::RemoveSecret(id) => spawn(s, Reload::Secrets, Box::new(move |c| c.delete_secret(&id).map_err(data::err))),
            Pending::RemoveProfile(id) => spawn(s, Reload::Profiles, Box::new(move |c| c.delete_profile(&id).map(drop).map_err(data::err))),
            Pending::RemoveStage(id) => spawn(s, Reload::Pipeline, Box::new(move |c| c.delete_stage(&id).map_err(data::err))),
            Pending::RemoveSkill(at) => spawn(s, Reload::Skills, Box::new(move |c| c.delete_skill(&at).map_err(data::err))),
            Pending::RemoveTheme(id) => themes::remove(s, &id),
            Pending::Restart => local::check_and_restart(s),
        }
    };
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| s.settings.confirm = None).build(k).key("confirm-cancel"))
        .child(
            if c.danger {
                Button::new(c.label).variant(ButtonVariant::Danger).disabled(busy).on_press(go).build(k)
            } else {
                crate::screens::parts::primary(c.label, t, !busy, go)
            }
            .key("confirm-ok"),
        );
    Dialog::new("settings-confirm", c.title.clone())
        .description(c.description.clone())
        .width(crate::theme::dialog::CONFIRM)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(|s: &mut State| s.settings.confirm = None)
        .child(buttons)
        .build(k, layer);
}

fn appearance(s: &State, t: &Tokens, k: &Kit) -> El {
    let mode = s.settings.mode;
    let at = MODES.iter().position(|(m, ..)| *m == mode);
    let labels = MODES.map(|(_, name, _)| name);
    let mut modes = SegmentedControl::new(&labels, at).label("Mode").fit();
    for (i, (_, _, glyph)) in MODES.iter().enumerate() {
        modes = modes.icon(i, glyph);
    }
    let modes = modes.on_pick(|s: &mut State, i, _: &mut Tx| choose_mode(s, MODES[i].0)).build(k).key("appearance-mode");
    let mut grid = row().key("themes").w_full().gap(12.0).flex_wrap().role("radiogroup").label("Colors");
    let mut animated = row().key("themes-animated").w_full().gap(12.0).flex_wrap().role("radiogroup").label("Animated");
    let chosen = s.settings.theme.as_str();
    let window_dark = t.text.luminance() > t.bg.luminance();
    for theme in theme::catalog::THEMES {
        let id = theme.id;
        let look = |dark: bool| theme::tokens(id, dark, &[]);
        let help = theme.scene.map_or(theme.source, |scene| scene.about());
        let card = theme_card(id, theme.name, help, chosen == id, &look, mode, window_dark, theme.scene.map(|scene| (id, Motion::Style(scene.look()))), marks(s, id, None, t), t)
            .child(themes::actions(s, id, theme.name, None, &format!("theme-{id}"), window_dark, t, k))
            .on_press(move |s: &mut State| choose_theme(s, id.to_owned()));
        if theme.scene.is_some() {
            animated = animated.child(card);
        } else {
            grid = grid.child(card);
        }
    }
    let mut own = row().key("themes-own").w_full().gap(12.0).flex_wrap().role("radiogroup").label("Yours");
    let editing = s.settings.editor.as_ref();
    for c in &s.settings.custom {
        let draft = editing.map(|e| &e.draft).filter(|d| d.id == c.id);
        let scene_name = if draft.is_some() { DRAFT_SCENE } else { c.id.as_str() };
        let c = draft.unwrap_or(c);
        let look = |dark: bool| theme::derive(c.palette(dark), dark);
        let id = c.id.clone();
        let problem = c.problem.as_deref().or(themes::left_out(c));
        let help = problem.unwrap_or(if c.about.is_empty() { "A theme of your own" } else { &c.about });
        // A shader runs only where its theme is worn: the window already draws it there.
        let motion = c.motion().filter(|m| matches!(m, Motion::Style(_)) || draft.is_some() || (chosen == c.id && editing.is_none()));
        let card = theme_card(&c.id, &c.name, help, chosen == c.id, &look, mode, window_dark, motion.map(|motion| (scene_name, motion)), marks(s, &c.id, problem, t), t)
            .child(themes::actions(s, &c.id, &c.name, Some(c), &format!("theme-{}", c.id), window_dark, t, k))
            .on_press(move |s: &mut State| pick_theme(s, id.clone()));
        own = own.child(card);
    }
    if let Some(e) = editing.filter(|e| e.new) {
        let look = |dark: bool| theme::derive(e.draft.palette(dark), dark);
        let name = if s.settings.theme_name.text.trim().is_empty() { "My theme" } else { s.settings.theme_name.text.trim() };
        own = own.child(theme_card(&e.draft.id, name, "Not saved yet", true, &look, mode, window_dark, e.draft.motion().map(|motion| (DRAFT_SCENE, motion)), None, t));
    } else {
        let from = s.settings.theme.clone();
        own = own.child(
            col()
                .key("new-theme")
                .w(136.0)
                .h(THEME_CARD_H)
                .gap(8.0)
                .center()
                .radius(10.0)
                .border(1.0, t.line)
                .role("button")
                .label("New theme")
                .help("Make a theme of your own, starting from the one you use now")
                .focusable(true)
                .touch(t)
                .on_press(move |s: &mut State| theme_editor::create(s, &from, window_dark))
                .child(el().w(32.0).h(32.0).radius(16.0).center().fill(t.text.alpha(0.07)).child(rune::icon(&icons::PLUS, 16.0).color(t.dim)))
                .child(label("New theme", 12.5, 450.0, t.dim)),
        );
        if s.phase == crate::state::Phase::Ready && s.project.is_some() {
            own = own.child(
                col()
                    .key("design-theme")
                    .w(136.0)
                    .h(THEME_CARD_H)
                    .gap(8.0)
                    .center()
                    .radius(10.0)
                    .border(1.0, t.line)
                    .role("button")
                    .label("Design with an agent")
                    .help("Start a session that designs a theme from your words. It comes back as a card to use or add.")
                    .focusable(true)
                    .touch(t)
                    .on_press(themes::design_with_agent)
                    .child(el().w(32.0).h(32.0).radius(16.0).center().fill(t.text.alpha(0.07)).child(rune::icon(&icons::AGENT, 16.0).color(t.dim)))
                    .child(label("Ask an agent", 12.5, 450.0, t.dim)),
            );
        }
    }
    const RAIL_LIVE: &str = "Show running and waiting cards in the hidden sidebar";
    let on = s.settings.rail_live;
    let rail = panel("appearance-rail", t)
        .child(title_row("Hidden sidebar", None, t))
        .child(note("With the sidebar hidden, its pages stay as icons. This adds a dot under them for each card an agent is working on (silver) or that needs you (gold).", t))
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(label(RAIL_LIVE, 12.5, 450.0, t.text).wrap().grow(1.0).shrink())
                .child(
                    Switch::new(on)
                        .label(RAIL_LIVE)
                        .hide_label()
                        .on_toggle(move |s: &mut State| choose_rail_live(s, !on))
                        .build(k)
                        .key("appearance-rail-live"),
                ),
        );
    let page = col().w_full().gap(14.0).child(heading("Appearance", "", t));
    let page = match editing {
        Some(e) => page.child(theme_editor::view(s, e, t, k)),
        None => page,
    };
    let page = page
        .child(
            panel("appearance-theme", t)
                .child(title_row("Theme", Some(modes), t))
                .child(note("Animated themes bring a moving background. The rest are colors alone: ports of popular open source editor themes, or one of your own. Each has a light and a dark variant, and System follows your Mac.", t))
                .child(label("Animated", 11.5, 550.0, t.dim))
                .child(animated)
                .child(label("Colors", 11.5, 550.0, t.dim))
                .child(grid)
                .child(label("Yours", 11.5, 550.0, t.dim))
                .child(own),
        )
        .child(background::view(s, t, k));
    let page = if crate::app_icon::supported() { page.child(app_icon::view(s, t, k)) } else { page };
    page.child(rail)
}

/// What a card says beside its theme's name: a warning about its file, and its place in the
/// rotation.
fn marks(s: &State, id: &str, problem: Option<&str>, t: &Tokens) -> Option<El> {
    let starred = themes::starred(s, id);
    let warning = problem.map(|why| rune::icon(&icons::WARNING, 12.0).color(t.gated).role("img").label(why.to_owned()).help(why.to_owned()));
    let star = starred.then(|| rune::icon(&icons::STAR_ON, 11.0).color(t.faint).role("img").label("In the rotation").help("In the rotation Next Theme goes through"));
    (starred || problem.is_some()).then(|| row().gap(4.0).center_y().children(warning.into_iter().chain(star)))
}

/// A theme card's height: its preview, swatches and name.
const THEME_CARD_H: f32 = 128.0;

/// A card in the theme grid: a drawing of the window in `look`, its colors, and its name.
#[allow(clippy::too_many_arguments)]
fn theme_card(id: &str, name: &str, help: &str, on: bool, look: &dyn Fn(bool) -> Tokens, mode: Mode, window_dark: bool, scene: Option<(&str, Motion)>, trailing: Option<El>, t: &Tokens) -> El {
    let mut title = row()
        .w_full()
        .h(18.0)
        .px(2.0)
        .gap(6.0)
        .center_y()
        .child(label(name.to_owned(), 12.5, if on { 600.0 } else { 450.0 }, t.text).truncate().shrink())
        .child(spacer());
    if let Some(e) = trailing {
        title = title.child(e);
    }
    if on {
        title = title.child(rune::icon(&icons::CHECK, 12.0).color(t.brand));
    }
    col()
        .key(format!("theme-{id}"))
        .w(136.0)
        .h(THEME_CARD_H)
        .gap(8.0)
        .padding(6.0)
        .radius(10.0)
        .border(if on { 2.0 } else { 1.0 }, if on { t.brand } else { t.line })
        .role("radio")
        .label(name.to_owned())
        .help(help.to_owned())
        .checked(on)
        .hover_group()
        .focusable(true)
        .touch(t)
        .child(preview(look, mode, scene, crate::backdrop::moves(t.still, true)))
        .child(swatches(&look(window_dark)))
        .child(title)
}

/// The colors a theme paints with, in the variant the window shows now.
pub(crate) fn swatches(p: &Tokens) -> El {
    let dot = |c: rune::color::Color| el().w(10.0).h(10.0).radius(5.0).fill(c).border(1.0, p.text.alpha(0.18));
    let chip = row().px(2.0).gap(2.0).child(dot(p.bg)).child(dot(p.raised)).child(dot(p.text));
    let colors = [p.brand, p.running, p.succeeded, p.gated, p.failed].into_iter().fold(row().gap(4.0), |r, c| r.child(dot(c)));
    row().w_full().px(2.0).gap(8.0).center_y().child(chip).child(spacer()).child(colors)
}

/// A small drawing of the window in a theme, over its moving background if it has one; System is
/// split down the middle.
pub(crate) fn preview(look: &dyn Fn(bool) -> Tokens, mode: Mode, scene: Option<(&str, Motion)>, moving: bool) -> El {
    let half = |dark: bool| {
        let p = look(dark);
        let (panel, page) = if scene.is_some() { (p.panel.alpha(0.72), p.bg.alpha(0.2)) } else { (p.panel, p.bg) };
        let nav = col().w(26.0).h_full().padding(5.0).gap(4.0).fill(panel).child(el().w_full().h(4.0).radius(2.0).fill(p.brand));
        let nav = (0..2).fold(nav, |n, _| n.child(el().w_full().h(4.0).radius(2.0).fill(p.line)));
        let board = row().grow(1.0).h_full().padding(6.0).gap(5.0).fill(page);
        let board = [p.running, p.succeeded, p.gated].into_iter().enumerate().fold(board, |b, (i, status)| {
            let card = col()
                .w_full()
                .h(18.0)
                .padding(4.0)
                .gap(3.0)
                .radius(3.0)
                .fill(p.raised)
                .border(1.0, p.line)
                .child(el().w(14.0).h(3.0).radius(1.5).fill(p.text.alpha(0.7)))
                .child(el().w(6.0).h(3.0).radius(1.5).fill(status));
            b.child(col().grow(1.0).gap(4.0).child(card).child(el().w_full().h(10.0 + 4.0 * i as f32).radius(3.0).fill(p.raised)))
        });
        let window = row().grow(1.0).h_full().child(nav).child(board);
        match scene {
            Some((name, scene)) => col().grow(1.0).h_full().fill(p.bg).children(crate::backdrop::motion(name, scene, p.bg, p.brand, dark, moving)).child(window.w_full()),
            None => window,
        }
    };
    let frame = row().w_full().h(72.0).radius(6.0).clip_rounded(6.0);
    match mode {
        Mode::System => frame.child(half(true)).child(half(false)),
        Mode::Dark => frame.child(half(true)),
        Mode::Light => frame.child(half(false)),
    }
}

const SCENES: &[Scene] = &[
    ("settings", fixtures::agents),
    ("settings/agent-new", fixtures::agent_new),
    ("settings/agent-edit", fixtures::agent_edit),
    ("settings/agent-typed", fixtures::agent_typed),
    ("settings/agent-opencode-go", fixtures::agent_opencode_go),
    ("settings/agent-dsh-opencode-go", fixtures::agent_dsh_opencode_go),
    ("settings/agent-refused", fixtures::agent_refused),
    ("settings/agent-custom", fixtures::agent_custom),
    ("settings/agent-custom-edit", fixtures::agent_custom_edit),
    ("settings/agent-custom-fx", fixtures::agent_custom_fx),
    ("settings/agent-custom-removed", fixtures::agent_custom_removed),
    ("settings/claude-login", fixtures::claude_login),
    ("settings/chatgpt-login", fixtures::chatgpt_login),
    ("settings/opencode-login", fixtures::opencode_login),
    ("settings/subscriptions", fixtures::subscriptions),
    ("settings/projects", fixtures::projects),
    ("settings/project", fixtures::project),
    ("settings/stage", fixtures::stage),
    ("settings/remove-project", fixtures::remove_project),
    ("settings/local", fixtures::local),
    ("settings/local-changed", fixtures::local_changed),
    ("settings/appearance", fixtures::appearance),
    ("settings/appearance-light", fixtures::appearance_light),
    ("settings/appearance-glass", fixtures::appearance_glass),
    ("settings/appearance-picture", fixtures::appearance_picture),
    ("settings/appearance-animated", fixtures::appearance_animated),
    ("settings/appearance-animated-light", fixtures::appearance_animated_light),
    ("settings/appearance-icon", fixtures::appearance_icon),
    ("settings/appearance-icon-light", fixtures::appearance_icon_light),
    ("settings/appearance-custom", fixtures::appearance_custom),
    ("settings/appearance-yours", fixtures::appearance_yours),
    ("settings/appearance-editor", fixtures::appearance_editor),
    ("settings/appearance-scene", fixtures::appearance_scene),
    ("settings/appearance-shader", fixtures::appearance_shader),
    ("settings/appearance-shader-own", fixtures::appearance_shader_own),
    ("settings/appearance-shader-broken", fixtures::appearance_shader_broken),
    ("settings/appearance-scene-light", fixtures::appearance_scene_light),
    ("settings/appearance-scene-dither", fixtures::appearance_scene_dither),
    ("settings/appearance-scene-grain", fixtures::appearance_scene_grain),
    ("settings/appearance-editor-new", fixtures::appearance_editor_new),
    ("settings/shortcuts", fixtures::shortcuts),
    ("settings/loading", fixtures::loading),
    ("settings/failed", fixtures::failed),
    ("settings/no-projects", fixtures::no_projects),
];

pub fn scenes() -> impl Iterator<Item = Scene> {
    [SCENES, browser::SCENES, github::SCENES, linear::SCENES, projects::linear::SCENES, mcp::SCENES, config::SCENES, providers::SCENES].into_iter().flatten().copied()
}
