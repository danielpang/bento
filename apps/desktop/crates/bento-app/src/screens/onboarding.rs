//! The first run walkthrough, matching the console's
//! `OnboardingWalkthrough.tsx` and `OnboardingIntro.tsx`. Each step opens the
//! Settings section that does the job; the provider key step embeds the keys
//! panel. Shown while the `onboarding_walkthrough` flag is on: Skip and
//! Finish turn it off on the server, Escape hides it until restart. An
//! account with no projects first sees the intro, once per Mac.

use bento_client::{AgentProfile, Pipeline, ProjectRepository};
use rune::{Align, El, ScrollSpec, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Dialog, Kit, Switch};

use crate::data;
use crate::metal;
use crate::pages::{self, Scene, settings};
use crate::screens::parts::key;
use crate::state::{Screen, State};
use crate::theme::{Tokens, label, Touch};

/// Where the walkthrough can be brought back from, said whenever it is put away.
pub const REENABLE_NOTE: &str = "You can bring this walkthrough back any time from Settings, Account.";

/// Said when setup is put away with no provider, and agents move to the free models.
pub const FREE_MODELS_NOTE: &str = "Agents run on OpenCode Zen's free models until you add a provider in Settings, Agents.";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Step {
    #[default]
    Repository,
    Github,
    Providers,
    Agents,
    Pipeline,
}

pub const STEPS: [Step; 5] = [Step::Repository, Step::Github, Step::Providers, Step::Agents, Step::Pipeline];

impl Step {
    fn id(self) -> &'static str {
        match self {
            Step::Repository => "repository",
            Step::Github => "github",
            Step::Providers => "providers",
            Step::Agents => "agents",
            Step::Pipeline => "pipeline",
        }
    }

    fn index(self) -> usize {
        STEPS.iter().position(|s| *s == self).unwrap_or(0)
    }
}

/// The intro waits on a choice. Once started it stays behind the sheet until
/// that is put away or a step leaves the board, and then it has played.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Intro {
    #[default]
    Waiting,
    Started,
    Played,
}

/// True is done, `Defaults` is done by Bento's seeding but not looked at yet, `Unknown` is still
/// being read.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Done {
    No,
    Yes,
    Defaults,
    Unknown,
}

impl Done {
    fn known(known: Option<bool>) -> Done {
        match known {
            None => Done::Unknown,
            Some(true) => Done::Yes,
            Some(false) => Done::No,
        }
    }

    /// Agents and the pipeline arrive with Bento's defaults, so they count as
    /// done only once looked at.
    fn reviewed_or(ready: bool, reviewed: bool) -> Done {
        match (ready, reviewed) {
            (false, _) => Done::No,
            (true, true) => Done::Yes,
            (true, false) => Done::Defaults,
        }
    }

    fn checked(self) -> bool {
        matches!(self, Done::Yes | Done::Defaults)
    }
}

/// What the server says about this workspace. None is unread or a failed
/// read, which never claims something is missing.
#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub repos: Option<usize>,
    pub can_publish: Option<bool>,
    pub agents: Option<usize>,
    /// (stages, stages with an agent).
    pub stages: Option<(usize, usize)>,
    /// Connected subscriptions (Claude, ChatGPT) that do not need a reconnect.
    pub subscriptions: Option<usize>,
}

#[derive(Default)]
pub struct Onboarding {
    /// The person's flag. None until the server answers or when the read
    /// failed, so an unwanted sheet never covers the board.
    pub flag: Option<bool>,
    /// Put away with Escape, until the app restarts.
    pub dismissed: bool,
    pub step: Step,
    pub reviewed_agents: bool,
    pub reviewed_pipeline: bool,
    pub intro: Intro,
    pub facts: Facts,
    pub busy: bool,
    /// Skip or Finish was pressed with the essentials missing, and the warning asks first.
    pub warning: bool,
    /// Finish is completed; Skip, the intro, and Skip anyway are skipped.
    closing_completed: bool,
    /// The intro's Skip, so the server can tell it from the walkthrough.
    closing_from_intro: bool,
    /// The sheet showed on the last poll, so it reads again each time it comes back.
    shown: bool,
    read_for: Option<String>,
}

pub enum Msg {
    Flag(Result<bool, String>),
    Facts { project: Option<String>, facts: Facts },
    /// True when agents were moved to the free models on the way out.
    Closed(Result<bool, String>),
    Switched(Result<bool, String>),
}

impl From<Msg> for data::Msg {
    fn from(m: Msg) -> data::Msg {
        data::Msg::Onboarding(m)
    }
}

fn intro_file() -> std::path::PathBuf {
    data::data_dir().join("mac-app").join("onboarding-intro")
}

/// Asks the server whether the walkthrough is on. Asked again when Settings
/// opens, so the Account switch is current.
pub fn load_flag(s: &mut State) {
    s.conn.spawn(|c| Msg::Flag(c.onboarding().map(|o| o.walkthrough).map_err(data::err)));
}

pub fn apply(s: &mut State, m: Msg) {
    let open = s.project.clone();
    let o = &mut s.onboarding;
    match m {
        Msg::Flag(Ok(on)) => {
            if on && o.flag.is_none() && std::fs::read_to_string(intro_file()).is_ok_and(|v| v.trim() == "played") {
                o.intro = Intro::Played;
            }
            o.flag = Some(on);
        }
        // Left closed. Settings, Account can still bring it back.
        Msg::Flag(Err(_)) => {}
        Msg::Facts { project, facts } => {
            if project == open {
                o.facts = facts;
            }
        }
        Msg::Closed(result) => {
            o.busy = false;
            match result {
                Ok(free) => {
                    o.flag = Some(false);
                    intro_played(s);
                    if free {
                        settings::load_free_models(s);
                        settings::agents::reload_profiles(s);
                    }
                    s.toast(if free { format!("{FREE_MODELS_NOTE} {REENABLE_NOTE}") } else { REENABLE_NOTE.to_owned() });
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Switched(result) => {
            o.busy = false;
            match result {
                Ok(on) => {
                    o.flag = Some(on);
                    if on {
                        o.dismissed = false;
                        s.toast("The walkthrough opens the next time you visit the board.");
                    }
                }
                Err(e) => s.toast(e),
            }
        }
    }
}

/// Whether the sheet is up: the flag is on, nothing put it away, the board
/// shows with nothing open over it, and any intro was started.
pub fn visible(s: &State) -> bool {
    let o = &s.onboarding;
    o.flag == Some(true)
        && !o.dismissed
        && s.phase == crate::state::Phase::Ready
        && s.screen == Screen::Board
        && s.new_card.is_none()
        && s.card.dialog.is_none()
        && !s.creating_project
        && (o.intro != Intro::Waiting || !s.projects.is_empty())
}

/// Whether the intro takes the empty board's place.
pub fn shows_intro(s: &State) -> bool {
    let o = &s.onboarding;
    o.flag == Some(true) && !o.dismissed && s.projects.is_empty() && o.intro != Intro::Played
}

/// Reads the facts each time the sheet comes back and when the open project
/// changes, and marks the intro played once its walkthrough is put away or a
/// step leaves the board.
pub fn poll(s: &mut State) -> bool {
    let up = visible(s);
    let mut changed = false;
    // The intro reads too, so its Skip knows what is missing.
    let read_now = up || (s.screen == Screen::Board && shows_intro(s));
    if read_now && (!s.onboarding.shown || s.onboarding.read_for != s.project) {
        read(s);
        changed = true;
    }
    s.onboarding.shown = read_now;
    if up {
        report_steps(s);
    }
    if s.onboarding.intro == Intro::Started && !up {
        intro_played(s);
        changed = true;
    }
    changed
}

/// Each walkthrough step the person finishes, once per install.
fn report_steps(s: &State) {
    for (i, (step, entry)) in STEPS.iter().zip(entries(s)).enumerate() {
        if entry.done == Done::Yes {
            let id = step.id();
            crate::telemetry::once(&format!("onboarding:{id}"), "onboarding_step_completed", serde_json::json!({ "step": id, "position": i + 1 }));
        }
    }
}

fn read(s: &mut State) {
    s.onboarding.read_for = s.project.clone();
    settings::load_keys(s);
    settings::load_subscriptions(s);
    settings::load_free_models(s);
    let project = s.project.clone();
    s.conn.spawn(move |c| {
        let profiles: Option<Vec<AgentProfile>> = c.profiles().ok();
        let (pipeline, repos): (Option<Pipeline>, Option<Vec<ProjectRepository>>) = match &project {
            Some(id) => (c.pipeline(id).ok(), c.project_repositories(id).ok()),
            None => (None, Some(Vec::new())),
        };
        let facts = Facts {
            repos: repos.map(|r| r.len()),
            can_publish: c.github_status().ok().map(|g| g.can_publish),
            agents: profiles.map(|p| p.len()),
            stages: pipeline.map(|p| (p.stages.len(), p.stages.iter().filter(|st| st.default_agent_profile_id.is_some()).count())),
            subscriptions: c.agent_accounts().ok().map(|a| a.accounts.iter().filter(|x| !x.reconnect_required).count()),
        };
        Msg::Facts { project, facts }
    });
}

fn intro_played(s: &mut State) {
    if s.onboarding.intro == Intro::Played {
        return;
    }
    s.onboarding.intro = Intro::Played;
    let path = intro_file();
    // Without the file it shows again next launch, which is harmless.
    let _ = path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&path, "played"));
}

/// What Bento cannot run a card without and is known to be missing: a place
/// for agents to work, and a provider key or subscription unless the free
/// models stand in for one. A fact still being read is not counted.
pub fn missing(s: &State) -> Vec<&'static str> {
    let f = &s.onboarding.facts;
    let mut out = Vec::new();
    if s.projects.is_empty() || f.repos == Some(0) {
        out.push("a repository to work in");
    }
    if has_key(s) == Some(false) && subscriptions(s) == Some(0) && settings::free_models(s).is_none() {
        out.push("a model provider key or a connected subscription to run on");
    }
    out
}

/// Skip and Finish: with the essentials missing, warn first; otherwise put it away.
fn request_close(s: &mut State, completed: bool) {
    request_close_from(s, completed, false);
}

fn request_close_from(s: &mut State, completed: bool, from_intro: bool) {
    if s.onboarding.busy {
        return;
    }
    s.onboarding.closing_completed = completed;
    s.onboarding.closing_from_intro = from_intro;
    if missing(s).is_empty() {
        close(s);
    } else {
        s.onboarding.warning = true;
    }
}

fn close(s: &mut State) {
    s.onboarding.warning = false;
    if s.onboarding.busy {
        return;
    }
    s.onboarding.busy = true;
    let completed = s.onboarding.closing_completed;
    let source = if s.onboarding.closing_from_intro { "intro" } else { "walkthrough" };
    let use_free = settings::free_models(s).is_some() && has_provider(s) != Some(true);
    let done = entries(s).iter().filter(|e| e.done == Done::Yes).count();
    crate::telemetry::capture(
        "onboarding_closed",
        serde_json::json!({ "outcome": if completed { "completed" } else { "skipped" }, "source": source, "steps_done": done, "missing_essentials": missing(s).len() }),
    );
    if !s.conn.spawn(move |c| {
        // A failed move leaves the agents as they were, which the walkthrough already warned about.
        let free = use_free && c.use_free_models().is_ok();
        Msg::Closed(
            c.set_onboarding_decision(
                false,
                Some(if completed { "completed" } else { "skipped" }),
                Some(source),
            )
            .map(|_| free)
            .map_err(data::err),
        )
    }) {
        s.onboarding.busy = false;
    }
}

/// Escape: put away until the app restarts, saving nothing.
fn dismiss(s: &mut State) {
    s.onboarding.dismissed = true;
    intro_played(s);
}

fn open_settings(s: &mut State, section: settings::Section) {
    settings::show_section(s, section);
    pages::show(s, Screen::Settings);
}

pub fn switch(s: &mut State, on: bool) {
    if s.onboarding.busy {
        return;
    }
    s.onboarding.busy = true;
    if !s.conn.spawn(move |c| {
        Msg::Switched(
            c.set_onboarding_decision(on, if on { None } else { Some("skipped") }, if on { None } else { Some("settings") })
                .map(|o| o.walkthrough)
                .map_err(data::err),
        )
    }) {
        s.onboarding.busy = false;
    }
}

/// "Open it on the board", under the Account switch.
pub fn reopen(s: &mut State) {
    s.onboarding.dismissed = false;
    pages::show(s, Screen::Board);
}

type Press = fn(&mut State, &mut Tx);

struct Entry {
    step: Step,
    title: &'static str,
    done: Done,
    body: &'static str,
    action: Option<(&'static str, Press)>,
    hint: Option<&'static str>,
}

/// The settings panel's list once read, since a sign in from the step updates it.
fn subscriptions(s: &State) -> Option<usize> {
    settings::connected_subscriptions(s).or(s.onboarding.facts.subscriptions)
}

/// A key or a subscription is enough to run on.
fn has_provider(s: &State) -> Option<bool> {
    match (has_key(s), subscriptions(s)) {
        (Some(true), _) | (_, Some(1..)) => Some(true),
        (Some(false), Some(0)) => Some(false),
        _ => None,
    }
}

fn has_key(s: &State) -> Option<bool> {
    match &s.settings.agents.secrets {
        settings::Load::Ready(list) => Some(list.iter().any(|x| settings::PROVIDER_API_KEYS.contains(&x.name.as_str()))),
        _ => None,
    }
}

fn entries(s: &State) -> [Entry; 5] {
    let o = &s.onboarding;
    let f = &o.facts;
    let has_projects = !s.projects.is_empty();
    let choose: Press = |s, _| {
        intro_played(s);
        crate::screens::new_project::open(s);
    };
    let repo_done = if has_projects { Done::known(f.repos.map(|n| n > 0)) } else { Done::No };
    [
        Entry {
            step: Step::Repository,
            title: "Connect a repository",
            done: repo_done,
            body: if has_projects {
                "Agents work in a checkout of your code. Add the repository this project builds, and every card on the board gets a branch of it."
            } else {
                "Agents work in a checkout of your code. Create a project from a repository on this machine, or start one empty and let an agent write the first code. Every card on that board gets a branch of it."
            },
            // A project here is made from a folder, so it already has its
            // repository.
            action: if has_projects && repo_done != Done::No { None } else { Some(("New project", choose)) },
            hint: has_projects.then_some("Bento makes a project from a git repository on this Mac, and that folder is its repository."),
        },
        Entry {
            step: Step::Github,
            title: "Connect GitHub",
            done: Done::known(f.can_publish),
            // This app runs local Bento, so it has the console's local wording.
            body: "Save a GitHub token so agents can push branches, open pull requests, and leave review comments on the code.",
            action: Some(("Open GitHub settings", |s, _| open_settings(s, settings::Section::Github))),
            hint: Some("You will come back to this step when you return to the board."),
        },
        Entry {
            step: Step::Providers,
            title: "Add a model provider",
            done: Done::known(has_provider(s)),
            body: if settings::free_models(s).is_some() {
                "Agents run on a model provider. Connect a subscription you already pay for (Claude, ChatGPT, or OpenCode Go), or save an API key. Not ready to? Skip this step and agents run on OpenCode Zen's free models, with no account or key, until you add one."
            } else {
                "Agents run on a model provider. Connect a subscription you already pay for (Claude, ChatGPT, or OpenCode Go), or save an API key for at least one provider: Anthropic for Claude Code, OpenAI for Codex, or any other provider your agents' models run on."
            },
            action: None,
            hint: Some("Keys are stored encrypted and never shown again. A subscription is yours alone: only runs you start use it. You can change both later under Agents."),
        },
        Entry {
            step: Step::Agents,
            title: "Set up your agents",
            done: Done::reviewed_or(f.agents.is_some_and(|n| n > 0), o.reviewed_agents),
            body: "Agents are a coding harness paired with a model and skill. Each stage in the pipeline has an agent and will repeat their actions for every card that enters their stage.",
            action: Some(("Open agents", |s, _| {
                s.onboarding.reviewed_agents = true;
                open_settings(s, settings::Section::Agents);
            })),
            hint: None,
        },
        Entry {
            step: Step::Pipeline,
            title: "Shape your pipeline",
            done: Done::reviewed_or(f.stages.is_some_and(|(n, with)| n > 0 && with == n), o.reviewed_pipeline),
            body: "Pipeline defines your software development cycle. Define how your team ships features (i.e. product investigation, code spec, implementation, code review, QA).",
            action: has_projects.then_some((
                "Open pipeline",
                (|s, _| {
                    s.onboarding.reviewed_pipeline = true;
                    let project = s.project.clone();
                    settings::show_project(s, project);
                    pages::show(s, Screen::Settings);
                }) as Press,
            )),
            hint: (!has_projects).then_some("Create a project first. Its pipeline arrives with it."),
        },
    ]
}

/// The sheet, over the board: steps down the left, the chosen one on the
/// right.
pub fn walkthrough(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    if !visible(s) {
        return;
    }
    let o = &s.onboarding;
    let busy = o.busy;
    let steps = entries(s);
    let index = o.step.index();
    let current = &steps[index];
    let last = index == STEPS.len() - 1;

    let mut list = col().key("onboarding-steps").w(196.0).gap(2.0).role("list").label("Onboarding steps");
    for (i, entry) in steps.iter().enumerate() {
        let on = entry.step == o.step;
        let step = entry.step;
        let mark_fill = match entry.done {
            Done::Yes => t.succeeded,
            Done::Defaults => t.idle,
            _ => t.raised,
        };
        let mark = row()
            .size(20.0, 20.0)
            .radius(10.0)
            .center()
            .fill(mark_fill)
            .border(1.0, if entry.done.checked() { mark_fill } else { t.line })
            .child(label(if entry.done.checked() { "✓".to_owned() } else { (i + 1).to_string() }, 11.0, 600.0, if entry.done.checked() { t.on_brand } else { t.dim }));
        let spoken = match entry.done {
            Done::Yes => format!("{} (done)", entry.title),
            Done::Defaults => format!("{} (using Bento's defaults)", entry.title),
            _ => entry.title.to_owned(),
        };
        let mut r = row()
            .key(format!("onboarding-step-{}", step.id()))
            .w_full()
            .h(32.0)
            .px(8.0)
            .gap(10.0)
            .radius(7.0)
            .center_y()
            .role("tab")
            .label(spoken)
            .focusable(true).touch(t)
            .on_press(move |s: &mut State| s.onboarding.step = step)
            .child(mark)
            .child(label(entry.title, 13.0, if on { 600.0 } else { 450.0 }, if on { t.text } else { t.dim }).truncate().shrink());
        if on {
            r = r.fill(t.raised);
        }
        list = list.child(r);
    }

    let mut title = row().w_full().gap(8.0).center_y().child(label(current.title, 15.0, 600.0, t.text));
    match current.done {
        Done::Yes => title = title.child(badge("Done", t.succeeded, t)),
        Done::Defaults => title = title.child(badge("Using defaults", t.idle, t)),
        _ => {}
    }
    let mut body = col()
        .key(format!("onboarding-body-{}", current.step.id()))
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(12.0)
        .child(title)
        .child(label(current.body, 13.0, 400.0, t.dim).wrap());
    if let Some((name, press)) = current.action {
        // Once the step is done its action is an ordinary button; until then it is the key.
        let action = if current.done == Done::Yes { Button::new(name).on_press(press).build(k) } else { key(name, metal::KEY, t, Some(press)) };
        body = body.child(row().child(action.key("onboarding-action")));
    }
    if current.step == Step::Providers {
        body = body.child(settings::subscriptions(s, t, k)).child(settings::provider_keys(s, t, k));
    }
    if let Some(hint) = current.hint {
        body = body.child(label(hint, 12.0, 400.0, t.faint).wrap());
    }
    if last {
        body = body.child(analytics_question(t, k));
    }

    let back: Option<Step> = index.checked_sub(1).map(|i| STEPS[i]);
    let next: Option<Step> = STEPS.get(index + 1).copied();
    let mut buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .center_y()
        .child(Button::new("Skip").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| request_close(s, false)).build(k).key("onboarding-skip"))
        .child(spacer());
    if let Some(step) = back {
        buttons = buttons.child(Button::new("Back").disabled(busy).on_press(move |s: &mut State| s.onboarding.step = step).build(k).key("onboarding-back"));
    }
    buttons = match next {
        Some(step) if !last => buttons.child(
            crate::screens::parts::primary("Next", t, !(busy), crate::screens::parts::tx(move |s: &mut State| s.onboarding.step = step)).key("onboarding-next"),
        ),
        _ => buttons.child(crate::screens::parts::primary(if busy { "Saving..." } else { "Finish" }, t, !(busy), crate::screens::parts::tx(|s: &mut State| request_close(s, true))).key("onboarding-finish")),
    };

    // One height for every step, so the sheet does not jump. A taller step
    // scrolls inside it.
    let body = col().key("onboarding-body-scroll").grow(1.0).shrink().min_w(0.0).h_full().min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(body.w_full());
    let content = row()
        .key("onboarding")
        .w_full()
        .h(STEP_H)
        .shrink()
        .min_h(0.0)
        .px(16.0)
        .pt(4.0)
        .gap(20.0)
        .child(list)
        .child(el().w(1.0).h_full().fill(t.line))
        .child(body);
    Dialog::new("onboarding-walkthrough", "Welcome to Bento")
        .description("Five steps take a card from an idea to a pull request. Do them now, or skip and come back later.")
        .width(crate::theme::dialog::WIDE)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(dismiss)
        .child(content)
        .child(buttons)
        .build(k, layer);
    // A key removed from the embedded panel asks first, over the sheet.
    settings::confirm_over(s, t, k, layer);
}

/// The walkthrough's step area, tall enough for the model provider keys without scrolling.
const STEP_H: f32 = 420.0;

/// Asked before Skip or Finish puts the walkthrough away with the essentials
/// missing, since every run would fail.
pub fn warning(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let o = &s.onboarding;
    if !o.warning || o.flag != Some(true) {
        return;
    }
    let missing = missing(s);
    let needs = match missing.as_slice() {
        [] => return,
        [one] => (*one).to_owned(),
        [first, rest @ ..] => format!("{first} and {}", rest.join(" and ")),
    };
    let description = format!(
        "Agents need {needs}. Until then every card's run fails. You can set them up later: projects from the board, and keys or subscriptions in Settings, Agents."
    );
    let busy = o.busy;
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Skip anyway").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| {
            s.onboarding.closing_completed = false;
            close(s);
        }).build(k).key("onboarding-warning-skip"))
        .child(
            crate::screens::parts::primary("Keep setting up", t, !(busy), crate::screens::parts::tx(|s: &mut State| {
                    s.onboarding.warning = false;
                    // From the intro, keeping on means starting.
                    if s.onboarding.intro == Intro::Waiting && s.projects.is_empty() {
                        s.onboarding.intro = Intro::Started;
                        crate::telemetry::capture("onboarding_started", serde_json::json!({}));
                    }
                }))
                .key("onboarding-warning-keep"),
        );
    Dialog::new("onboarding-warning", "Bento won't work yet")
        .description(description)
        .width(crate::theme::dialog::CONFIRM)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(|s: &mut State| s.onboarding.warning = false)
        .child(buttons)
        .build(k, layer);
}

fn badge(text: &str, color: rune::color::Color, t: &Tokens) -> El {
    row()
        .h(20.0)
        .px(8.0)
        .radius(10.0)
        .center_y()
        .border(1.0, color)
        .child(label(text.to_owned(), 11.0, 500.0, t.dim))
}

/// The intro, in the empty board's place. Skipping turns the walkthrough off
/// and leaves the defaults to arrive with the first project. Starting opens
/// the walkthrough over it.
pub fn intro(s: &State, t: &Tokens, k: &Kit) -> El {
    let started = s.onboarding.intro == Intro::Started;
    let busy = s.onboarding.busy;
    let mut stages = row().key("onboarding-intro-pipeline").gap(8.0);
    for name in ["Brief", "Build", "Review", "Ship"] {
        stages = stages.child(row().h(26.0).px(12.0).radius(13.0).center().fill(t.raised).border(1.0, t.line).child(label(name, 12.0, 500.0, t.dim)));
    }
    let start: Option<Press> = (!started && !busy).then_some(|s, _| {
        s.onboarding.intro = Intro::Started;
        crate::telemetry::capture("onboarding_started", serde_json::json!({}));
    });
    let skip: Option<Press> = (!started && !busy).then_some(|s, _| request_close_from(s, false, true));
    let skip_button = Button::new(if busy { "Saving..." } else { "Skip setup, use defaults" }).disabled(skip.is_none());
    let skip_button = match skip {
        Some(f) => skip_button.on_press(f),
        None => skip_button,
    };
    col()
        .key("onboarding-intro")
        .w_full()
        .h_full()
        .center()
        .gap(16.0)
        .child(stages)
        .child(label("Your next feature starts here.", 26.0, 650.0, t.text).align(Align::Center))
        .child(
            label(
                "Connect a repository, describe the work, and let your agents take it through the pipeline. You decide when it moves forward.",
                14.0,
                400.0,
                t.dim,
            )
            .wrap()
            .align(Align::Center)
            .max_w(460.0),
        )
        .child(
            row()
                .gap(10.0)
                .center_y()
                .child(key("Start onboarding", metal::KEY, t, start).key("onboarding-start"))
                .child(skip_button.build(k).key("onboarding-intro-skip")),
        )
}

/// Settings, Account: the way back into the walkthrough.
pub fn account(s: &State, t: &Tokens, k: &Kit) -> El {
    let o = &s.onboarding;
    let on = o.flag == Some(true);
    let mut p = settings::panel("account-onboarding", t)
        .child(settings::title_row("Onboarding walkthrough", None, t))
        .child(
            row()
                .w_full()
                .gap(10.0)
                .center_y()
                .child(label("Show the onboarding walkthrough on the board", 12.5, 450.0, t.text).wrap().grow(1.0).shrink())
                .child(
                    Switch::new(on)
                        .label("Show the onboarding walkthrough on the board")
                        .hide_label()
                        .disabled(o.busy || o.flag.is_none())
                        .on_toggle(move |s: &mut State| switch(s, !on))
                        .build(k)
                        .key("account-onboarding-switch"),
                ),
        );
    if on {
        p = p.child(row().child(Button::new("Open it on the board").on_press(reopen).build(k).key("account-onboarding-open")));
    }
    col().w_full().gap(14.0).child(settings::heading("Account", "", t)).child(p).child(usage_analytics(t, k))
}

const SHARE_ANALYTICS: &str = "Share anonymous usage analytics and error reports";

/// The one analytics choice, wherever it is asked.
fn analytics_switch(k: &Kit) -> El {
    let on = crate::telemetry::enabled();
    Switch::new(on).label(SHARE_ANALYTICS).hide_label().on_toggle(move |s: &mut State| crate::telemetry::set_enabled(s, !on)).build(k)
}

/// Settings, Account: the opt out for anonymous usage analytics.
fn usage_analytics(t: &Tokens, k: &Kit) -> El {
    settings::panel("account-analytics", t).child(settings::title_row("Usage analytics", None, t)).child(
        row()
            .w_full()
            .gap(10.0)
            .center_y()
            .child(label(SHARE_ANALYTICS, 12.5, 450.0, t.text).wrap().grow(1.0).shrink())
            .child(analytics_switch(k).key("account-analytics-switch")),
    )
}

/// The last step's question. It shows the saved choice, so it never claims
/// sharing is off while it is on.
fn analytics_question(t: &Tokens, k: &Kit) -> El {
    settings::panel("onboarding-analytics", t).child(
        row()
            .w_full()
            .gap(16.0)
            .center_y()
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(4.0)
                    .child(label("Share usage analytics and error reports?", 13.0, 600.0, t.text).wrap())
                    .child(label("It helps us improve Bento. The data is anonymous, and you can opt out any time in Settings, Account.", 12.0, 400.0, t.dim).wrap()),
            )
            .child(analytics_switch(k).key("onboarding-analytics-switch")),
    )
}

fn ready(s: &mut State) {
    s.phase = crate::state::Phase::Ready;
    s.onboarding.flag = Some(true);
    s.settings.agents.secrets = settings::Load::Ready(Vec::new());
}

fn with_project(s: &mut State) {
    crate::fixtures::board(s);
    ready(s);
    s.selected = None;
    s.onboarding.intro = Intro::Played;
    s.onboarding.facts = Facts { repos: Some(1), can_publish: Some(false), agents: Some(3), stages: Some((4, 4)), subscriptions: Some(0) };
    // The fixture board is not shown on a poll, so nothing reads over these.
    s.onboarding.shown = true;
    s.onboarding.read_for = s.project.clone();
}

pub const SCENES: &[Scene] = &[
    ("onboarding/intro", |s| {
        crate::fixtures::empty(s);
        ready(s);
    }),
    ("onboarding/intro-started", |s| {
        crate::fixtures::empty(s);
        ready(s);
        s.onboarding.intro = Intro::Started;
        s.onboarding.facts = Facts { repos: Some(0), ..Facts::default() };
        s.onboarding.shown = true;
    }),
    ("onboarding/repository", with_project),
    ("onboarding/github", |s| {
        with_project(s);
        s.onboarding.step = Step::Github;
    }),
    ("onboarding/providers", |s| {
        with_project(s);
        s.onboarding.step = Step::Providers;
        s.settings.agents.connections.accounts = settings::Load::Ready(Vec::new());
    }),
    ("onboarding/providers-free", |s| {
        with_project(s);
        s.onboarding.step = Step::Providers;
        s.settings.agents.connections.accounts = settings::Load::Ready(Vec::new());
        crate::fixtures::free_models(s);
    }),
    ("onboarding/agents", |s| {
        with_project(s);
        s.onboarding.step = Step::Agents;
    }),
    ("onboarding/account", |s| {
        ready(s);
        s.screen = Screen::Settings;
        s.settings.section = settings::Section::Account;
    }),
    ("onboarding/warning", |s| {
        crate::fixtures::empty(s);
        ready(s);
        s.onboarding.facts = Facts { repos: Some(0), subscriptions: Some(0), ..Facts::default() };
        s.onboarding.warning = true;
    }),
    ("onboarding/pipeline", |s| {
        with_project(s);
        s.onboarding.step = Step::Pipeline;
        s.onboarding.reviewed_agents = true;
    }),
];

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> Facts {
        Facts { repos: Some(1), can_publish: Some(true), agents: Some(2), stages: Some((3, 3)), subscriptions: Some(0) }
    }

    fn board() -> State {
        let mut s = State::new();
        crate::fixtures::board(&mut s);
        s.phase = crate::state::Phase::Ready;
        s.onboarding.flag = Some(true);
        s.onboarding.intro = Intro::Played;
        s
    }

    #[test]
    fn the_steps_are_the_consoles_in_its_order() {
        let s = board();
        let titles = entries(&s).map(|e| e.title);
        assert_eq!(titles, ["Connect a repository", "Connect GitHub", "Add a model provider", "Set up your agents", "Shape your pipeline"]);
        assert_eq!(STEPS.map(Step::id), ["repository", "github", "providers", "agents", "pipeline"]);
    }

    #[test]
    fn seeded_steps_wait_for_a_look() {
        let mut s = board();
        s.onboarding.facts = facts();
        let done = |s: &State| entries(s).map(|e| e.done);
        assert_eq!(done(&s)[3], Done::Defaults);
        assert_eq!(done(&s)[4], Done::Defaults);
        s.onboarding.reviewed_agents = true;
        s.onboarding.reviewed_pipeline = true;
        assert_eq!(done(&s)[3], Done::Yes);
        assert_eq!(done(&s)[4], Done::Yes);
        // A stage with no agent is not a finished pipeline, looked at or not.
        s.onboarding.facts.stages = Some((3, 2));
        assert_eq!(done(&s)[4], Done::No);
    }

    #[test]
    fn an_unread_fact_is_unknown_not_missing() {
        let mut s = board();
        s.onboarding.facts = Facts::default();
        s.settings.agents.secrets = settings::Load::Loading;
        let done = entries(&s).map(|e| e.done);
        assert_eq!(done[0], Done::Unknown);
        assert_eq!(done[1], Done::Unknown);
        assert_eq!(done[2], Done::Unknown);
        s.settings.agents.secrets = settings::Load::Ready(Vec::new());
        assert_eq!(entries(&s)[2].done, Done::Unknown, "no key, subscriptions unread");
        s.onboarding.facts.subscriptions = Some(0);
        assert_eq!(entries(&s)[2].done, Done::No);
    }

    #[test]
    fn it_steps_aside_for_the_rest_of_the_app() {
        let mut s = board();
        assert!(visible(&s));
        s.screen = Screen::Settings;
        assert!(!visible(&s));
        s.screen = Screen::Board;
        s.new_card = Some(crate::state::NewCard::new());
        assert!(!visible(&s));
        s.new_card = None;
        s.onboarding.dismissed = true;
        assert!(!visible(&s));
        s.onboarding.dismissed = false;
        s.onboarding.flag = None;
        assert!(!visible(&s), "an unread flag never opens it");
    }

    #[test]
    fn skipping_without_the_essentials_warns_first() {
        let mut s = board();
        s.onboarding.facts = facts();
        s.settings.agents.secrets = settings::Load::Ready(Vec::new());
        assert_eq!(missing(&s), ["a model provider key or a connected subscription to run on"]);
        // A subscription is enough to run on.
        s.onboarding.facts.subscriptions = Some(1);
        assert!(missing(&s).is_empty());
        assert_eq!(has_provider(&s), Some(true), "a subscription completes the provider step");
        // A sign in from the step counts before the facts are read again.
        s.onboarding.facts.subscriptions = Some(0);
        s.settings.agents.connections.accounts = settings::Load::Ready(Vec::new());
        assert_eq!(has_provider(&s), Some(false));
        s.settings.agents.connections.accounts = settings::Load::Loading;
        s.onboarding.facts.subscriptions = Some(1);
        s.onboarding.facts.repos = Some(0);
        assert_eq!(missing(&s), ["a repository to work in"]);
        // Unread is not missing.
        s.onboarding.facts = Facts { repos: Some(1), ..Facts::default() };
        s.settings.agents.secrets = settings::Load::Loading;
        assert!(missing(&s).is_empty());
        s.settings.agents.secrets = settings::Load::Ready(Vec::new());
        s.onboarding.facts.subscriptions = Some(0);
        request_close(&mut s, false);
        assert!(s.onboarding.warning, "Skip asks before putting it away");
    }

    #[test]
    fn the_free_models_stand_in_for_a_provider() {
        let mut s = board();
        s.onboarding.facts = facts();
        s.settings.agents.secrets = settings::Load::Ready(Vec::new());
        s.settings.free_models = Some(bento_client::FreeModels { active: true, cli: "opencode".into(), model: "opencode/big-pickle".into() });
        assert!(missing(&s).is_empty(), "nothing is missing while the free models can run");
        assert_eq!(has_provider(&s), Some(false), "the provider step is still not done");
        request_close(&mut s, false);
        assert!(!s.onboarding.warning, "Skip puts it away without asking");
        s.settings.free_models = Some(bento_client::FreeModels { active: false, cli: "opencode".into(), model: "opencode/big-pickle".into() });
        assert_eq!(missing(&s), ["a model provider key or a connected subscription to run on"]);
    }

    #[test]
    fn the_intro_comes_first_with_no_projects() {
        let mut s = State::new();
        crate::fixtures::empty(&mut s);
        s.phase = crate::state::Phase::Ready;
        s.onboarding.flag = Some(true);
        assert!(shows_intro(&s));
        assert!(!visible(&s), "the walkthrough waits for Start");
        s.onboarding.intro = Intro::Started;
        assert!(shows_intro(&s) && visible(&s));
    }
}
