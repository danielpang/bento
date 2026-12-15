use bento_client::{AgentChoice, ChatFile, ChatLink, ChatThread, ChatUsage, ProjectChat, ProjectPull, ThreadState};
use rune::{Cx, El, ScrollSpec, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButtonVariant, Kit, SegmentedControl, Select, TextArea, TextInput};

use super::{Form, OTHER_AGENTS_MAX, Pick, SAME_AGENT, StartedStyle, THREAD_STARTED, THREADS_AT_ONCE, form_mut};
use crate::icons;
use crate::metal::{self, orb};
use crate::pages::sessions::view::{composer, harness_name, session_with};
use crate::pages::sessions::{HARNESSES, ago, now_unix};
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

const SIDE_W: f32 = 320.0;
const THREAD_W: f32 = 440.0;

fn centered(body: El) -> El {
    col().key("project").w_full().h_full().center().gap(10.0).padding(24.0).child(body)
}

fn note(text: &str, t: &Tokens) -> El {
    label(text.to_owned(), 12.5, 400.0, t.faint).wrap()
}

pub fn view(s: &State, _cx: &mut Cx<State>, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.chat;
    if p.hidden {
        return centered(
            col()
                .gap(6.0)
                .items_center()
                .max_w(440.0)
                .child(label("The project chat is a beta feature.", 14.0, 600.0, t.text))
                .child(note("Turn on \"Try beta and experimental features\" under Settings, Local server, and start Bento again.", t)),
        );
    }
    let Some(chat) = &p.chat else {
        return match &p.error {
            Some(e) => {
                let retry = Button::new("Try again").variant(ButtonVariant::Neutral).on_press(|s: &mut State| {
                    s.chat.error = None;
                    super::refresh(s);
                });
                centered(
                    col()
                        .gap(8.0)
                        .items_center()
                        .child(label("Could not load the project's chat.", 14.0, 600.0, t.text))
                        .child(label(e.clone(), 12.5, 400.0, t.dim).wrap().selectable(true).max_w(480.0))
                        .child(retry.build(k).key("project-retry")),
                )
            }
            None => centered(label("Loading the project's chat.", 13.0, 400.0, t.faint)),
        };
    };
    let main = match (&p.page.open, &p.page.compose) {
        (Some(o), _) => session_with(s, o, coordinator_model(s, chat, t, k, layer), t, k),
        (None, Some(c)) => composer(s, c, true, "What are we working on?", t, k, layer),
        _ => centered(label("Loading the project's chat.", 13.0, 400.0, t.faint)),
    };
    let open = super::thread_open(s).filter(|id| p.form.is_none() && s.card(id).is_some());
    let side_body = match &p.form {
        Some(f) => settings(s, f, chat, t, k, layer),
        None if open.is_some() => crate::screens::inspector::thread(s, t, k),
        None if p.pulls_open => pulls(p, t, k),
        None => threads(p, chat, t, k),
    };
    // A thread's conversation reads wider than its row.
    let width = if open.is_some() { THREAD_W } else { SIDE_W };
    let mut side = col().key("project-side-column").w(width).h_full().border_sides([0.0, 0.0, 0.0, 1.0], t.line);
    if p.drop_over || p.files_busy {
        let text = if p.drop_over { "Drop to add to the project's files. Every agent gets a copy." } else { "Adding to the project's files…" };
        side = side.child(banner("project-drop", note(text, t), t));
    } else if let Some(link) = super::offered_link(s) {
        let add = Button::new(if p.link_busy { "Adding…" } else { "Add to links" })
            .variant(ButtonVariant::Neutral)
            .control_size(ControlSize::Small)
            .disabled(p.link_busy)
            .help("Keep this link with the project, so the coordinator and every thread can open it")
            .on_press(super::keep_link);
        let body = col()
            .w_full()
            .gap(6.0)
            .child(note("Your message is a link. Keep it with the project?", t))
            .child(label(short(&link.url), 12.0, 450.0, t.text).truncate())
            .child(row().w_full().child(add.build(k).key("project-keep-link")));
        side = side.child(banner("project-link", body, t));
    }
    side = side.child(side_body.grow(1.0).shrink().min_h(0.0).w_full());
    row()
        .key("project")
        .w_full()
        .h_full()
        .on_drop_files(|s: &mut State, paths: &[std::path::PathBuf], _: &mut Tx| {
            s.chat.drop_over = false;
            super::upload(s, paths.to_vec());
        })
        .on_drop_hover(|s: &mut State, over, _: &mut Tx| s.chat.drop_over = over)
        .child(col().key("project-chat").grow(1.0).shrink().min_w(0.0).h_full().child(main))
        .child(side)
}

/// Under the chat's composer: the coordinator's harness, and its model to switch.
fn coordinator_model(s: &State, chat: &ProjectChat, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let a = chat.coordinator_agent.as_ref()?;
    let cli = HARNESSES.iter().find(|h| h.0 == a.cli)?.0;
    let mark = match crate::agent_marks::mark(cli) {
        Some(m) => rune::icon(m, 12.0).color(t.faint),
        None => label(crate::agent_marks::letters(cli), 9.5, 650.0, t.faint),
    };
    let picker = crate::screens::model_picker::picker(
        "coordinator-model",
        s,
        cli,
        &a.model,
        &s.chat.coordinator_models,
        |s: &mut State| &mut s.chat.coordinator_models,
        200.0,
        s.chat.switching,
        |s: &mut State, v: &str, _: &mut Tx| super::switch_model(s, v),
        k,
        layer,
    );
    Some(row().key("coordinator-agent").gap(6.0).center_y().child(mark).child(label(harness_name(cli), 11.5, 400.0, t.faint)).child(picker))
}

fn banner(key: &str, body: El, t: &Tokens) -> El {
    el().key(key.to_owned()).w_full().px(8.0).pt(10.0).child(col().w_full().padding(10.0).radius(8.0).fill(t.panel).border(1.0, t.line).child(body))
}

fn short(url: &str) -> String {
    url.trim_start_matches("https://").trim_start_matches("http://").to_owned()
}

fn money(usd: f64) -> String {
    if usd >= 100.0 { format!("${usd:.0}") } else { format!("${usd:.2}") }
}

fn span(seconds: u64) -> String {
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m", seconds / 60),
        _ => format!("{}h {}m", seconds / 3600, seconds / 60 % 60),
    }
}

/// What the project has spent, for the panel's header. None before anything ran.
pub(super) fn usage_line(u: &ChatUsage) -> Option<String> {
    if u.agent_seconds == 0 && u.cost_usd.is_none() {
        return None;
    }
    let time = format!("{} of agent time", span(u.agent_seconds));
    Some(match u.cost_usd {
        Some(usd) if u.runs_without_cost > 0 => format!("{} or more · {time}", money(usd)),
        Some(usd) => format!("{} · {time}", money(usd)),
        None => time,
    })
}

/// The order a person reads the list in: what waits on them first.
const GROUPS: [(ThreadState, &str); 5] = [
    (ThreadState::NeedsYou, "Needs you"),
    (ThreadState::Working, "Working"),
    (ThreadState::ReviewReady, "Ready for review"),
    (ThreadState::Waiting, "Waiting for a message"),
    (ThreadState::Idle, "Idle"),
];

/// The panel's heading, and the switch between its two lists.
fn heading(p: &super::PageState, chat: Option<&ProjectChat>, t: &Tokens, k: &Kit) -> El {
    let open = p.pulls.as_ref().map_or(0, |l| l.iter().filter(|x| x.state == "open").count());
    let title = match (p.pulls_open, open) {
        (false, _) => "Threads".to_owned(),
        (true, 0) => "Pull requests".to_owned(),
        (true, n) => format!("Pull requests · {n} open"),
    };
    let pulls_help = if open > 0 { format!("Pull requests, {open} open") } else { "Pull requests".to_owned() };
    let switch = SegmentedControl::new(&["", ""], Some(usize::from(p.pulls_open)))
        .icons(&[Some(&icons::CHAT), Some(&icons::GIT)])
        .help(0, "Threads")
        .help(1, pulls_help)
        .label("Side panel")
        .fit()
        .on_pick(|s: &mut State, i: usize, _: &mut Tx| super::show_pulls(s, i == 1))
        .build(k)
        .key("project-side-switch");
    let mut name = el().key("project-usage").child(label(title, 13.0, 600.0, t.text));
    // What the project spent and its limit, for whoever asks.
    if let Some(chat) = chat.filter(|_| !p.pulls_open) {
        let limit = format!("Up to {} threads work at once.", chat.max_threads);
        name = name.help(match usage_line(&chat.usage) {
            Some(u) if chat.usage.runs_without_cost > 0 => format!("{u}, counting only agents that report a cost. {limit}"),
            Some(u) => format!("{u}. {limit}"),
            None => limit,
        });
    }
    row().w_full().px(10.0).pb(6.0).center_y().child(name).child(spacer()).child(switch)
}

fn threads(p: &super::PageState, chat: &ProjectChat, t: &Tokens, k: &Kit) -> El {
    let (open, closed_open) = (p.drawer.as_deref(), p.closed_open);
    let now = now_unix();
    let mut list = col().key("project-threads").w_full().gap(2.0).px(8.0).pt(10.0).pb(12.0);
    list = list.child(heading(p, Some(chat), t, k));
    if let Some(c) = context(chat, t) {
        list = list.child(c);
    }
    if chat.waiting_for_person {
        list = list.child(
            col()
                .key("project-held")
                .w_full()
                .my(6.0)
                .padding(10.0)
                .radius(8.0)
                .fill(t.panel)
                .border(1.0, t.line)
                .child(note("The coordinator has taken many turns without you, so it is holding its threads' reports. Send it a message to hear them.", t)),
        );
    }
    if chat.threads.is_empty() {
        list = list.child(col().w_full().px(10.0).pt(8.0).child(note("No threads yet. Ask for a change and the coordinator starts a thread for it.", t)));
    }
    for (state, name) in GROUPS {
        let rows: Vec<&ChatThread> = chat.threads.iter().filter(|x| x.state == state).collect();
        if rows.is_empty() {
            continue;
        }
        list = list.child(
            el().key(format!("project-group-{name}")).pt(14.0).pb(4.0).px(10.0).child(label(format!("{name} · {}", rows.len()), 11.0, 500.0, t.faint)),
        );
        for thread in rows {
            list = list.child(thread_row(thread, open == Some(thread.id.as_str()), now, t));
        }
    }
    let closed: Vec<&ChatThread> = chat.threads.iter().filter(|x| x.state == ThreadState::Done).collect();
    if !closed.is_empty() {
        list = list.child(
            row()
                .key("project-closed")
                .w_full()
                .mt(14.0)
                .px(10.0)
                .py(6.0)
                .radius(6.0)
                .gap(6.0)
                .center_y()
                .role("button")
                .label(format!("Closed threads, {}", closed.len()))
                .help(if closed_open { "Hide closed threads" } else { "Show closed threads" })
                .focusable(true)
                .pressable(t)
                .hover_fill(t.text.alpha(0.04))
                .on_press(|s: &mut State| s.chat.closed_open ^= true)
                .child(icons::chevron(closed_open, 10.0, t.faint))
                .child(label(format!("Closed · {}", closed.len()), 11.0, 500.0, t.faint)),
        );
        if closed_open {
            for thread in closed {
                list = list.child(thread_row(thread, open == Some(thread.id.as_str()), now, t));
            }
        }
    }
    col().key("project-side").scroll(ScrollSpec { stick_bottom: false }).child(list)
}

/// The order a person acts in: what can merge first.
fn pull_group(p: &ProjectPull) -> usize {
    match p.state.as_str() {
        "open" if super::mergeable(p) && p.checks.as_deref() == Some("passed") => 0,
        "open" => 1,
        "merged" => 2,
        _ => 3,
    }
}

const MERGED_SHOWN: usize = 5;

fn disclosure(key: &str, name: String, help: &str, open: bool, on_press: impl Fn(&mut State) + 'static, t: &Tokens) -> El {
    row()
        .key(key.to_owned())
        .w_full()
        .mt(12.0)
        .px(10.0)
        .py(6.0)
        .radius(6.0)
        .gap(6.0)
        .center_y()
        .role("button")
        .label(name.clone())
        .help(help.to_owned())
        .focusable(true)
        .pressable(t)
        .hover_fill(t.text.alpha(0.04))
        .on_press(on_press)
        .child(icons::chevron(open, 10.0, t.faint))
        .child(label(name, 11.0, 500.0, t.faint))
}

/// Every pull request the project's threads opened, as GitHub last said.
fn pulls(p: &super::PageState, t: &Tokens, k: &Kit) -> El {
    let now = now_unix();
    let mut list = col().key("project-pulls").w_full().gap(2.0).px(8.0).pt(10.0).pb(12.0).child(heading(p, None, t, k));
    let Some(all) = p.pulls.as_ref() else {
        return col().key("project-side").child(list.child(el().px(10.0).pt(8.0).child(note("Reading the project's pull requests.", t))));
    };
    let count = |g: usize| all.iter().filter(|x| pull_group(x) == g).count();
    let closed = count(3);
    if all.is_empty() {
        list = list.child(col().w_full().px(10.0).pt(8.0).child(note(
            "No pull requests yet. A thread opens one when its work is ready, and the coordinator can open one for any thread you ask it to.",
            t,
        )));
    }
    for (g, name) in ["Ready to merge", "Open", "Merged"].into_iter().enumerate() {
        let rows: Vec<&ProjectPull> = all.iter().filter(|x| pull_group(x) == g).collect();
        if rows.is_empty() {
            continue;
        }
        list = list.child(el().key(format!("project-pulls-{name}")).pt(14.0).pb(4.0).px(10.0).child(label(format!("{name} · {}", rows.len()), 11.0, 500.0, t.faint)));
        let shown = if g == 2 && !p.pulls_merged_all { MERGED_SHOWN } else { rows.len() };
        for pr in rows.iter().take(shown) {
            list = list.child(pull_row(pr, p, now, t, k));
        }
        if rows.len() > shown {
            let more = Button::new(format!("Show {} more", rows.len() - shown)).variant(ButtonVariant::Ghost).control_size(ControlSize::Small).on_press(|s: &mut State| s.chat.pulls_merged_all = true);
            list = list.child(row().w_full().px(4.0).child(more.build(k).key("project-pulls-more")));
        }
    }
    if closed > 0 {
        let open = p.pulls_closed_open;
        list = list.child(disclosure(
            "project-pulls-closed",
            format!("Closed · {closed}"),
            if open { "Hide pull requests closed without merging" } else { "Show pull requests closed without merging" },
            open,
            |s: &mut State| s.chat.pulls_closed_open ^= true,
            t,
        ));
        if open {
            for pr in all.iter().filter(|x| pull_group(x) == 3) {
                list = list.child(pull_row(pr, p, now, t, k));
            }
        }
    }
    col().key("project-side").scroll(ScrollSpec { stick_bottom: false }).child(list)
}

/// What GitHub says of an open pull request, in the words and colour of its worst news.
fn pull_status(pr: &ProjectPull, t: &Tokens) -> Option<(&'static str, rune::color::Color)> {
    if pr.state != "open" {
        return None;
    }
    Some(match (pr.mergeable.as_deref(), pr.checks.as_deref()) {
        (Some("conflicted"), _) => ("Conflicts with its base", t.failed),
        (_, Some("failed")) => ("Checks failing", t.failed),
        (_, Some("pending")) => ("Checks running", t.running),
        (_, Some(_)) => ("Checks passed", t.succeeded),
        _ => ("Open", t.dim),
    })
}

fn pull_row(pr: &ProjectPull, p: &super::PageState, now: i64, t: &Tokens, k: &Kit) -> El {
    let dot = |c| el().size(7.0, 7.0).radius(3.5).fill(c);
    let status = pull_status(pr, t);
    let mark = match pr.state.as_str() {
        "merged" => dot(t.succeeded.alpha(0.45)),
        "open" if pr.working => orb(metal::CHROME, 1.0, 10.0),
        "open" => dot(status.map_or(t.dim, |(_, c)| c)),
        _ => dot(t.idle),
    };
    let time = pr.updated_at.as_deref().map(|at| ago(at, now)).unwrap_or_default();
    let top = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(el().w(12.0).center().child(mark))
        .child(label(pr.title.clone(), 13.0, 500.0, if pr.state == "open" { t.text } else { t.dim }).truncate().grow(1.0).shrink())
        .child(label(time, 11.5, 400.0, t.faint));
    let mut facts = row().gap(6.0).center_y().grow(1.0).shrink().min_w(0.0).pl(20.0);
    facts = facts.child(label(format!("#{} · {}", pr.number, pr.repository), 11.5, 400.0, t.dim).truncate().shrink());
    if pr.working {
        facts = facts.child(label("· its thread is working", 11.5, 400.0, t.dim).truncate().shrink());
    } else if let Some((words, color)) = status {
        facts = facts.child(label("·", 11.5, 400.0, t.dim)).child(label(words, 11.5, 450.0, color).truncate().shrink());
    }
    let confirming = p.pull_confirm.as_deref() == Some(pr.id.as_str());
    let merging = p.pull_merging.as_deref() == Some(pr.feature_id.as_str());
    let mut tools = row().gap(2.0).center_y();
    if super::mergeable(pr) {
        let id = pr.id.clone();
        let name = match (merging, confirming) {
            (true, _) => "Merging…",
            (false, true) => "Press again to merge on GitHub",
            _ => "Merge on GitHub",
        };
        tools = tools.child(
            icons::button(&icons::MERGE, name)
                .variant(if confirming { IconButtonVariant::Contrast } else { IconButtonVariant::Ghost })
                .control_size(ControlSize::Small)
                .disabled(merging || p.pull_merging.is_some())
                .on_press(move |s: &mut State| super::merge_pull(s, &id))
                .build(k)
                .key(format!("pull-merge-{}", pr.id)),
        );
    }
    let url = pr.url.clone();
    tools = tools.child(
        icons::button(&icons::OPEN, "Open on GitHub")
            .control_size(ControlSize::Small)
            .on_press_tx(move |s: &mut State, tx: &mut Tx| {
                if let Err(e) = tx.open_url(&url) {
                    s.toast(e.to_string());
                }
            })
            .build(k)
            .key(format!("pull-open-{}", pr.id)),
    );
    if pr.thread {
        let thread = pr.feature_id.clone();
        tools = tools.child(
            icons::button(&icons::CHAT, "Show its thread")
                .control_size(ControlSize::Small)
                .on_press(move |s: &mut State| super::show_thread(s, &thread))
                .build(k)
                .key(format!("pull-thread-{}", pr.id)),
        );
    }
    let mut body = col()
        .key(format!("project-pull-{}", pr.id))
        .w_full()
        .pl(10.0)
        .pr(6.0)
        .py(7.0)
        .radius(8.0)
        .gap(2.0)
        .hover_fill(t.text.alpha(0.04))
        .child(top.pr(4.0))
        .child(row().w_full().gap(6.0).center_y().child(facts).child(tools));
    if confirming {
        body = body.fill(t.text.alpha(0.05)).child(label(format!("Press merge again to merge #{} on GitHub.", pr.number), 11.5, 400.0, t.dim).pl(20.0).pb(2.0));
    }
    body
}

/// What the project's agents were given: the goal, and how much reference material.
fn context(chat: &ProjectChat, t: &Tokens) -> Option<El> {
    let count = |n: usize, one: &str| match n {
        0 => None,
        1 => Some(format!("1 {one}")),
        n => Some(format!("{n} {one}s")),
    };
    let refs: Vec<String> = [count(chat.files.len(), "file"), count(chat.links.len(), "link")].into_iter().flatten().collect();
    if chat.goal.is_none() && refs.is_empty() {
        return None;
    }
    let mut c = col().key("project-context").w_full().my(6.0).padding(10.0).radius(8.0).gap(4.0).fill(t.panel).border(1.0, t.line);
    c = c.child(label("Goal", 11.0, 500.0, t.faint));
    c = c.child(match &chat.goal {
        Some(goal) => label(goal.clone(), 12.5, 400.0, t.text).wrap().max_lines(4),
        None => note("No goal yet. Add one in the chat's settings.", t),
    });
    if !refs.is_empty() {
        c = c.child(label(refs.join(" · "), 11.5, 400.0, t.dim));
    }
    Some(c)
}

fn state_word(state: ThreadState) -> &'static str {
    match state {
        ThreadState::Working => "Working",
        ThreadState::NeedsYou => "Needs you",
        ThreadState::ReviewReady => "Ready for review",
        ThreadState::Waiting => "Waiting for a message",
        ThreadState::Idle => "Idle",
        ThreadState::Done => "Done",
    }
}

/// The thread a chat line says was started, by its title; the newest when two share one.
fn started_title(e: &crate::model::Entry) -> Option<&str> {
    match e {
        crate::model::Entry::System(text) => text.strip_prefix(THREAD_STARTED).map(str::trim),
        _ => None,
    }
}

/// A chat line about a thread the coordinator started, drawn as a way into it. None for any
/// other line; Some(None) for a line the turn's group already shows.
pub fn started_thread(s: &State, entries: &[crate::model::Entry], n: usize, t: &Tokens) -> Option<Option<El>> {
    if s.screen != crate::state::Screen::Project {
        return None;
    }
    let title = started_title(&entries[n])?;
    let chat = s.chat.chat.as_ref()?;
    let find = |title: &str| chat.threads.iter().rev().find(|x| x.title == title);
    match s.chat.started_style {
        StartedStyle::Group => {
            if entries[..n].iter().any(|e| started_title(e).is_some()) {
                return Some(None);
            }
            let titles: Vec<&str> = entries[n..].iter().filter_map(started_title).collect();
            Some(Some(started_group(&titles, &find, s, t)))
        }
        StartedStyle::Card => Some(Some(started_card(title, find(title), s, t))),
        StartedStyle::Chip => Some(Some(started_chip(title, find(title), t))),
    }
}

fn opens(c: El, x: Option<&ChatThread>, t: &Tokens) -> El {
    match x {
        Some(x) => {
            let id = x.id.clone();
            c.role("button").label(format!("Open the thread {}", x.title)).help("Open this thread").focusable(true).pressable(t).on_press(move |s: &mut State| super::open_thread(s, &id))
        }
        None => c,
    }
}

fn started_card(title: &str, x: Option<&ChatThread>, s: &State, t: &Tokens) -> El {
    let open = x.is_some_and(|x| super::thread_open(s) == Some(x.id.as_str()));
    let facts = x.map(|x| {
        let who = x.agent.as_ref().map_or(String::new(), |a| format!("{} · {}", harness_name(&a.cli), a.model));
        if who.is_empty() { state_word(x.state).to_owned() } else { format!("{} · {who}", state_word(x.state)) }
    });
    let mut text = col().gap(3.0).grow(1.0).shrink().min_w(0.0).child(label("New thread", 11.0, 500.0, t.faint)).child(label(title.to_owned(), 13.0, 550.0, t.text).truncate());
    if let Some(f) = facts {
        text = text.child(label(f, 11.5, 400.0, t.dim).truncate());
    }
    let lead = el().size(28.0, 28.0).radius(8.0).fill(t.text.alpha(0.05)).center().child(match x {
        Some(x) => mark(x.state, t),
        None => rune::icon(&icons::CHAT, 14.0).color(t.dim),
    });
    let c = row()
        .w_full()
        .max_w(420.0)
        .padding(10.0)
        .gap(12.0)
        .center_y()
        .radius(10.0)
        .fill(if open { t.text.alpha(0.06) } else { t.panel })
        .border(1.0, if open { t.text.alpha(0.18) } else { t.line })
        .hover_fill(t.text.alpha(0.05))
        .child(lead)
        .child(text)
        .child(icons::chevron(false, 11.0, t.faint));
    opens(c, x, t)
}

fn started_chip(title: &str, x: Option<&ChatThread>, t: &Tokens) -> El {
    let c = row()
        .px(10.0)
        .py(5.0)
        .gap(8.0)
        .center_y()
        .radius(14.0)
        .border(1.0, t.line)
        .hover_fill(t.text.alpha(0.05))
        .child(rune::icon(&icons::CHAT, 12.0).color(t.faint))
        .child(label("Started thread", 12.0, 400.0, t.faint))
        .child(label(title.to_owned(), 12.0, 550.0, t.text).truncate().shrink())
        .child(icons::chevron(false, 10.0, t.faint));
    row().w_full().child(opens(c, x, t))
}

fn started_group<'a>(titles: &[&str], find: &dyn Fn(&str) -> Option<&'a ChatThread>, s: &State, t: &Tokens) -> El {
    let head = if titles.len() == 1 { "Started 1 thread".to_owned() } else { format!("Started {} threads", titles.len()) };
    let mut c = col().w_full().max_w(460.0).radius(10.0).fill(t.panel).border(1.0, t.line).child(row().px(12.0).pt(10.0).pb(6.0).gap(8.0).center_y().child(rune::icon(&icons::CHAT, 12.0).color(t.faint)).child(label(head, 11.5, 500.0, t.faint)));
    for (n, title) in titles.iter().enumerate() {
        let x = find(title);
        let open = x.is_some_and(|x| super::thread_open(s) == Some(x.id.as_str()));
        let mut r = row()
            .key(format!("started-row-{n}"))
            .w_full()
            .px(12.0)
            .py(8.0)
            .gap(10.0)
            .center_y()
            .border_sides([1.0, 0.0, 0.0, 0.0], t.line)
            .hover_fill(t.text.alpha(0.04))
            .child(el().w(12.0).center().child(x.map_or_else(|| rune::icon(&icons::CHAT, 11.0).color(t.dim), |x| mark(x.state, t))))
            .child(label((*title).to_owned(), 12.5, 500.0, t.text).truncate().grow(1.0).shrink());
        if let Some(x) = x {
            r = r.child(label(state_word(x.state), 11.5, 400.0, t.dim));
        }
        r = r.child(icons::chevron(false, 10.0, t.faint));
        if open {
            r = r.fill(t.text.alpha(0.06));
        }
        c = c.child(opens(r, x, t));
    }
    c
}

fn mark(state: ThreadState, t: &Tokens) -> El {
    let dot = |c| el().size(7.0, 7.0).radius(3.5).fill(c);
    match state {
        ThreadState::Working => orb(metal::CHROME, 1.0, 10.0),
        ThreadState::NeedsYou => orb(metal::GOLD, 0.0, 10.0),
        ThreadState::ReviewReady | ThreadState::Done => dot(t.succeeded),
        ThreadState::Waiting => dot(t.running),
        ThreadState::Idle => dot(t.idle),
    }
}

fn thread_row(x: &ChatThread, open: bool, now: i64, t: &Tokens) -> El {
    let id = x.id.clone();
    let time = x.last_activity_at.as_deref().map(|at| ago(at, now)).unwrap_or_default();
    let top = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(el().w(12.0).center().child(mark(x.state, t)))
        .child(label(x.title.clone(), 13.0, 500.0, t.text).truncate().grow(1.0).shrink())
        .child(label(time, 11.5, 400.0, t.faint));
    let who = x.agent.as_ref().map_or("No agent yet".to_owned(), |a| harness_name(&a.cli).to_owned());
    let mut facts = vec![who];
    if let Some(pr) = x.pr_number {
        facts.push(format!("PR #{pr}"));
    }
    if !x.started_by_coordinator {
        facts.push("started by you".to_owned());
    }
    if x.agent_seconds > 0 {
        facts.push(span(x.agent_seconds));
    }
    if let Some(usd) = x.cost_usd.filter(|c| *c > 0.0) {
        facts.push(money(usd));
    }
    let mut c = col()
        .key(format!("project-thread-{}", x.id))
        .w_full()
        .px(10.0)
        .py(9.0)
        .radius(8.0)
        .gap(4.0)
        .role("button")
        .label(x.title.clone())
        .help("Open this thread")
        .focusable(true)
        .pressable(t)
        .on_press(move |s: &mut State| super::open_thread(s, &id))
        .child(top);
    // What it needs: the question it asked, or how it failed.
    if let Some(detail) = x.detail.as_ref().filter(|_| x.state == ThreadState::NeedsYou) {
        c = c.child(label(detail.clone(), 12.0, 400.0, t.text).wrap().max_lines(3).pl(20.0));
    }
    c = c.child(label(facts.join(" · "), 11.5, 400.0, t.dim).truncate().pl(20.0));
    if open { c.fill(t.text.alpha(0.07)) } else { c.hover_fill(t.text.alpha(0.04)) }
}

/// The question of a thread that waits on the person, answered without leaving the chat.
pub fn thread_questions(s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    let q = &s.chat.asked;
    let thread = s.chat.chat.as_ref()?.threads.iter().find(|x| x.id == q.feature)?;
    let agent = thread.agent.as_ref().map_or("The thread", |a| harness_name(&a.cli));
    let panel = crate::screens::card::thread_questions(q, agent, t, k)?;
    Some(
        col()
            .w_full()
            .gap(6.0)
            .child(label(format!("The thread \"{}\" asks", thread.title), 12.0, 550.0, t.dim).truncate())
            .child(panel),
    )
}

fn field(name: &str, help: &str, control: El, t: &Tokens) -> El {
    let mut c = col().w_full().gap(6.0).child(label(name.to_owned(), 12.0, 550.0, t.text));
    if !help.is_empty() {
        c = c.child(note(help, t));
    }
    c.child(control)
}

#[allow(clippy::too_many_arguments, reason = "one agent picker of a form")]
fn agent(
    s: &State,
    key: &str,
    pick: &Pick,
    busy: bool,
    labels: &[&str],
    harness: (fn(&mut State) -> &mut bool, fn(&mut State, &str)),
    models: (fn(&mut State) -> &mut rune_kit::ComboboxState, fn(&mut State, &str)),
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let (open, choose) = harness;
    let (state, model) = models;
    let select = Select::new(format!("{key}-harness"), labels)
        .label("Harness")
        .current(Some(pick.label()))
        .open(pick.open)
        .width(SIDE_W - 32.0)
        .disabled(busy)
        .on_toggle(move |s: &mut State| *open(s) ^= true)
        .on_close(move |s: &mut State| *open(s) = false)
        .on_choose(move |s: &mut State, v: &str, _: &mut Tx| choose(s, v))
        .build(k, layer);
    let picker = crate::screens::model_picker::picker(
        &format!("{key}-model"),
        s,
        pick.cli,
        pick.model.text.trim(),
        &pick.models,
        state,
        SIDE_W - 32.0,
        busy,
        move |s: &mut State, v: &str, _: &mut Tx| model(s, v),
        k,
        layer,
    );
    col().w_full().gap(6.0).child(select).child(picker)
}

fn size(bytes: u64) -> String {
    if bytes >= 1024 * 1024 { format!("{:.1} MB", bytes as f64 / 1_048_576.0) } else { format!("{} KB", bytes.div_ceil(1024).max(1)) }
}

/// One link or file of the settings, with its remove button.
fn item(key: String, text: String, detail: Option<String>, remove: El, t: &Tokens) -> El {
    let mut r = row().key(key).w_full().gap(8.0).center_y().child(label(text, 12.5, 450.0, t.text).truncate().grow(1.0).shrink().min_w(0.0));
    if let Some(d) = detail {
        r = r.child(label(d, 11.5, 400.0, t.faint));
    }
    r.child(remove)
}

fn links(f: &Form, t: &Tokens, k: &Kit) -> El {
    let add = |s: &mut State, _: &mut Tx| super::add_link(s);
    let mut c = col().w_full().gap(6.0);
    for ChatLink { title, url } in &f.links {
        let u = url.clone();
        let remove = icons::button(&icons::CLOSE, "Remove this link").disabled(f.busy).on_press(move |s: &mut State| super::remove_link(s, &u)).build(k);
        let shown = if title.is_empty() || title == url { url.trim_start_matches("https://").trim_start_matches("http://").to_owned() } else { title.clone() };
        c = c.child(item(format!("chat-link-{url}"), shown, None, remove, t));
    }
    let input = TextInput::new(&f.link)
        .label("Add a link")
        .placeholder("Paste a link and press Return")
        .width(None)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).link)
        .on_submit(add)
        .build(k)
        .key("chat-link");
    c.child(input)
}

fn files(busy: bool, files: &[ChatFile], t: &Tokens, k: &Kit) -> El {
    let mut c = col().w_full().gap(6.0);
    for file in files {
        let id = file.id.clone();
        let remove = icons::button(&icons::CLOSE, "Remove this file").disabled(busy).on_press(move |s: &mut State| super::remove_file(s, &id)).build(k);
        c = c.child(item(format!("chat-file-{}", file.id), file.name.clone(), Some(size(file.size_bytes)), remove, t));
    }
    let add = Button::new(if busy { "Working…" } else { "Add files" })
        .variant(ButtonVariant::Neutral)
        .disabled(busy)
        .on_press_tx(|s: &mut State, tx: &mut Tx| super::choose_files(s, tx));
    c.child(row().w_full().child(add.build(k).key("chat-add-files")))
}

fn other_pick(s: &mut State) -> &mut Pick {
    form_mut(s).other.as_mut().expect("an agent is being added")
}

/// The agents the coordinator may pick for a thread besides the default, and the one being added.
fn others(s: &State, f: &Form, harnesses: &[&str], t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let mut c = col().w_full().gap(6.0);
    for AgentChoice { cli, model } in &f.others {
        let (a, b) = (cli.clone(), model.clone());
        let remove = icons::button(&icons::CLOSE, "Remove this agent").disabled(f.busy).on_press(move |s: &mut State| super::remove_other(s, &a, &b)).build(k);
        c = c.child(item(format!("chat-other-{cli}-{model}"), harness_name(cli).to_owned(), Some(model.clone()), remove, t));
    }
    if let Some(pick) = &f.other {
        c = c.child(agent(
            s,
            "chat-other",
            pick,
            f.busy,
            harnesses,
            (|s| &mut other_pick(s).open, |s, v| other_pick(s).pick(v)),
            (|s| &mut other_pick(s).models, |s, v| other_pick(s).model = TextEdit::new(v)),
            k,
            layer,
        ));
    }
    if f.others.len() < OTHER_AGENTS_MAX {
        let add = Button::new(if f.other.is_some() { "Add this agent" } else { "Add an agent" }).variant(ButtonVariant::Neutral).disabled(f.busy).on_press(super::add_other);
        c = c.child(row().w_full().child(add.build(k).key("chat-other-add")));
    }
    c
}

fn thread_pick(s: &mut State) -> &mut Pick {
    form_mut(s).thread.as_mut().expect("threads have an agent of their own")
}

fn settings(s: &State, f: &Form, chat: &ProjectChat, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let harnesses: Vec<&str> = HARNESSES.iter().map(|h| h.1).collect();
    let coordinator = agent(
        s,
        "chat-coordinator",
        &f.coordinator,
        f.busy,
        &harnesses,
        (|s| &mut form_mut(s).coordinator.open, super::pick_coordinator),
        (|s| &mut form_mut(s).coordinator.models, |s, v| form_mut(s).coordinator.model = TextEdit::new(v)),
        k,
        layer,
    );
    let with_same: Vec<&str> = std::iter::once(SAME_AGENT).chain(harnesses.iter().copied()).collect();
    let threads = match &f.thread {
        Some(pick) => agent(
            s,
            "chat-thread",
            pick,
            f.busy,
            &with_same,
            (|s| &mut thread_pick(s).open, super::pick_thread),
            (|s| &mut thread_pick(s).models, |s, v| thread_pick(s).model = TextEdit::new(v)),
            k,
            layer,
        ),
        None => Select::new("chat-thread-harness", &with_same)
            .label("Harness")
            .current(Some(SAME_AGENT))
            .open(f.thread_open)
            .width(SIDE_W - 32.0)
            .disabled(f.busy)
            .on_toggle(|s: &mut State| form_mut(s).thread_open ^= true)
            .on_close(|s: &mut State| form_mut(s).thread_open = false)
            .on_choose(|s: &mut State, v: &str, _: &mut Tx| super::pick_thread(s, v))
            .build(k, layer),
    };
    let count = f.max_threads.to_string();
    let at_once = Select::new("chat-max-threads", &THREADS_AT_ONCE)
        .label("Threads at once")
        .current(Some(count.as_str()))
        .open(f.max_open)
        .width(90.0)
        .disabled(f.busy)
        .on_toggle(|s: &mut State| form_mut(s).max_open ^= true)
        .on_close(|s: &mut State| form_mut(s).max_open = false)
        .on_choose(|s: &mut State, v: &str, _: &mut Tx| {
            let f = form_mut(s);
            f.max_open = false;
            f.max_threads = v.parse().unwrap_or(f.max_threads);
        })
        .build(k, layer);
    let instructions = TextArea::new(&f.instructions)
        .label("Instructions")
        .placeholder("How to split work, what to check before a pull request, when to ask you.")
        .width(None)
        .auto_grow(4, 10)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).instructions)
        .build(k)
        .key("chat-instructions");
    let goal = TextArea::new(&f.goal)
        .label("Goal")
        .placeholder("What this project is for, and what done looks like.")
        .width(None)
        .auto_grow(3, 8)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).goal)
        .build(k)
        .key("chat-goal");
    let memory = TextArea::new(&f.memory)
        .label("Memory")
        .placeholder("Nothing noted yet. The coordinator adds decisions and conventions here as it learns them.")
        .width(None)
        .auto_grow(3, 10)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).memory)
        .build(k)
        .key("chat-memory");
    let save = Button::new(if f.busy { "Saving…" } else { "Save" }).variant(ButtonVariant::Neutral).disabled(!f.ready()).on_press(super::save);
    let cancel = Button::new(if f.brief { "Skip" } else { "Cancel" }).variant(ButtonVariant::Ghost).disabled(f.busy).on_press(super::toggle_form);
    // A started chat keeps its session, so a new agent cannot read what was said.
    let coordinator_help = if chat.feature_id.is_some() {
        "The agent you talk to. Changing it starts it fresh: it keeps the threads, and not what was said in the chat."
    } else {
        "The agent you talk to, as picked in the composer. It reads the code and hands work to threads."
    };
    let mut form = col().key("project-settings").w_full().padding(16.0).gap(18.0);
    form = form.child(if f.brief {
        col()
            .w_full()
            .gap(6.0)
            .child(label("Project brief", 13.0, 600.0, t.text))
            .child(note("Tell the agents what this project is for before the first message. All of it is optional, and can be changed later in the chat's settings.", t))
    } else {
        label("Chat settings", 13.0, 600.0, t.text)
    });
    form = form
        .child(field("Goal", "The coordinator and every thread it starts are told this.", goal, t))
        .child(field("Links", "Pages for the agents to open when a task calls for them. A page behind a sign in will not load.", links(f, t, k), t))
        .child(field(
            "Files",
            "PDFs, images and notes copied into each agent's workspace. Up to 5 MB each, saved as you add them. You can also drop files anywhere on this page.",
            files(s.chat.files_busy, &chat.files, t, k),
            t,
        ));
    // Before the first message the composer's choice is the coordinator, so there is one place to pick it.
    let coordinator = match (&chat.feature_id, &s.chat.page.compose) {
        (None, Some(c)) => row()
            .key("chat-coordinator-composer")
            .w_full()
            .gap(6.0)
            .center_y()
            .child(label(c.label(), 12.5, 500.0, t.text))
            .child(label(c.model.text.trim().to_owned(), 12.5, 400.0, t.dim).truncate().shrink()),
        _ => coordinator,
    };
    if !f.brief {
        form = form
            .child(field("Coordinator", coordinator_help, coordinator, t))
            .child(field("Threads", "The agent each new thread runs on.", threads, t))
            .child(field(
                "Other thread agents",
                "Agents the coordinator may pick instead, to match a thread to its task: a cheaper model for a small change, a stronger one for a hard one.",
                others(s, f, &harnesses, t, k, layer),
                t,
            ))
            .child(field("Threads at once", "A thread past this number waits until another finishes.", at_once, t))
            .child(field("Instructions", "Standing rules the coordinator follows in every message.", instructions, t))
            .child(field("Memory", "Notes the coordinator keeps for later sessions, given to every new thread too. Edit or clear them here.", memory, t));
    }
    if let Some(e) = &f.error {
        form = form.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("chat-settings-error"));
    }
    form = form.child(row().w_full().gap(8.0).child(spacer()).child(cancel.build(k).key("chat-cancel")).child(save.build(k).key("chat-save")));
    col().key("project-side").scroll(ScrollSpec { stick_bottom: false }).child(form)
}

pub fn toolbar(s: &State, _cx: &mut Cx<State>, _t: &Tokens, k: &Kit) -> Option<El> {
    s.chat.chat.as_ref()?;
    let name = if s.chat.form.is_some() { "Show threads" } else { "Chat settings" };
    Some(icons::button(&icons::SETTINGS, name).on_press(super::toggle_form).build(k).key("project-settings-toggle"))
}
