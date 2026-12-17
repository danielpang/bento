use bento_client::{ChatFile, ChatLink, ChatThread, ChatUsage, ProjectChat, ProjectPull, ThreadState};
use rune::{Cx, El, ScrollSpec, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButtonVariant, Kit, Menu, MenuItem, Placement, SegmentedControl, Select, TextArea, TextInput};

use super::{Form, Pick, SAME_AGENT, THREAD_STARTED, THREADS_AT_ONCE, form_mut};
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
                .child(label("Workstreams are a beta feature.", 14.0, 600.0, t.text))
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
                        .child(label("Could not load the project's workstreams.", 14.0, 600.0, t.text))
                        .child(label(e.clone(), 12.5, 400.0, t.dim).wrap().selectable(true).max_w(480.0))
                        .child(retry.build(k).key("project-retry")),
                )
            }
            None => super::workstreams::loading(t),
        };
    };
    if super::workstreams::showing(p) {
        return super::workstreams::view(s, chat, t, k);
    }
    let main = match (&p.page.open, &p.page.compose) {
        (Some(o), _) => {
            let title = o.detail.as_ref().map_or_else(|| super::shown(p).map_or(String::new(), |x| x.title.clone()), |d| d.feature.title.clone());
            let switcher = chat_switcher(s, title, t, k, layer);
            session_with(s, o, coordinator_model(s, t, k, layer), Some(switcher), t, k)
        }
        (None, Some(c)) if chat.sessions.is_empty() => composer(s, c, true, "What are we working on?", t, k, layer),
        (None, Some(c)) => {
            let head = row()
                .key("session-head")
                .w_full()
                .px(20.0)
                .py(10.0)
                .gap(10.0)
                .center_y()
                .border_sides([0.0, 0.0, 1.0, 0.0], t.line)
                .child(all_workstreams(k))
                .child(chat_switcher(s, "New workstream".to_owned(), t, k, layer));
            col().w_full().h_full().child(head).child(composer(s, c, true, "What are we working on?", t, k, layer).grow(1.0).shrink().min_h(0.0))
        }
        _ => super::workstreams::loading(t),
    };
    let open = super::thread_open(s).filter(|id| p.form.is_none() && s.card(id).is_some());
    let side_body = match &p.form {
        Some(f) => settings(s, f, chat, t, k, layer),
        None if open.is_some() => crate::screens::inspector::thread(s, t, k),
        None if p.pulls_open => pulls(p, t, k),
        None => threads(p, chat, t, k),
    };
    let width = side_width(p, open.is_some());
    let mut side = col().key("project-side-column").w_full().h_full();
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
    let side = crate::theme::floating_pane(side, t, k).w(width).pl(0.0).child(grip(width, t));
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

/// The panel's narrowest and widest. Past the widest the chat beside it gets too narrow to read.
pub const SIDE_MIN: f32 = 280.0;
pub const SIDE_MAX: f32 = 760.0;

/// The side panel's width: what the person dragged it to, else what its content reads best at.
fn side_width(p: &super::PageState, thread: bool) -> f32 {
    // A thread's conversation reads wider than its row.
    p.side_w.unwrap_or(if thread { THREAD_W } else { SIDE_W })
}

/// The panel's leading edge, dragged to resize it. A double click puts it back.
fn grip(width: f32, t: &Tokens) -> El {
    el()
        .key("project-side-grip")
        .role("separator")
        .label("Resize the side panel")
        .help("Drag to resize. Double-click to reset.")
        .range_value(f64::from(width), f64::from(SIDE_MIN), f64::from(SIDE_MAX))
        .w(6.0)
        .pin(Some(-3.0), Some(0.0), None, Some(0.0))
        .cursor(rune::Cursor::ResizeColumn)
        .hover_fill(t.brand.alpha(0.35))
        .on_drag(move |s: &mut State, d: &mut rune::Drag, tx: &mut Tx| {
            if d.phase == rune::Phase::Down {
                d.data = width;
            }
            // The panel is on the right, so dragging left widens it.
            s.chat.side_w = Some((d.data - d.dx).clamp(SIDE_MIN, SIDE_MAX));
            tx.instant();
        })
        .on_double_press(|s: &mut State| s.chat.side_w = None)
}

/// Back to the project's workstreams.
pub fn all_workstreams(k: &Kit) -> El {
    icons::button(&icons::BACK, "All workstreams").on_press(super::workstreams::open).build(k).key("chat-all-workstreams")
}

/// The workstream's title, which lists the project's workstreams to switch between, and a new one beside it.

fn chat_switcher(s: &State, title: String, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.chat;
    let open = p.chats_open;
    let trigger = row()
        .key("chat-switcher")
        .shrink()
        .min_w(0.0)
        .gap(6.0)
        .center_y()
        .px(6.0)
        .py(3.0)
        .radius(6.0)
        .role("button")
        .label(format!("{title}, switch workstream"))
        .help("Switch workstream")
        .focusable(true)
        .touch(t)
        .hover_fill(t.raised)
        .on_press(|s: &mut State| s.chat.chats_open ^= true)
        .child(label(title, 14.0, 600.0, t.text).truncate().shrink().min_w(40.0))
        .child(icons::chevron(true, 10.0, t.faint));
    let shown = super::shown(p).map(|x| x.id.as_str());
    let now = now_unix();
    let mut menu = Menu::new("chat-menu")
        .label("Workstreams")
        .trigger(trigger)
        .placement(Placement::BottomStart)
        .gutter(6.0)
        .min_width(300.0)
        .padding(5.0)
        .inner_border(1.0)
        .open(open)
        .on_close(|s: &mut State| s.chat.chats_open = false)
        .item(MenuItem::new("New workstream").key("chat-menu-new").icon(&icons::NEW_CHAT).on_select(super::new_chat));
    let all = super::listed(s);
    if !all.is_empty() {
        menu = menu.separator_keyed("chat-menu-divider");
    }
    let marked = all.iter().any(|(m, _, _)| m.is_some());
    for (machine, x, _) in all {
        let feature = x.feature_id.clone();
        let on = machine.map(str::to_owned);
        let working = x.run.as_ref().is_some_and(|r| !r.status.is_terminal());
        let when = x.last_activity_at.as_deref().map(|at| ago(at, now)).unwrap_or_default();
        let mut detail = match &x.agent {
            Some(a) if !when.is_empty() => format!("{} · {when}", crate::screens::model_picker::model_name(s, &a.cli, &a.model)),
            Some(a) => crate::screens::model_picker::model_name(s, &a.cli, &a.model),
            None => when,
        };
        if marked {
            let place = machine.map_or("This Mac", |m| s.machines.name(m));
            detail = if detail.is_empty() { place.to_owned() } else { format!("{place} · {detail}") };
        }
        let key = match machine {
            Some(m) => format!("chat-menu-{m}-{}", x.id),
            None => format!("chat-menu-{}", x.id),
        };
        let mut item = MenuItem::new(x.title.clone())
            .key(key)
            .checked(p.machine.as_deref() == machine && shown == Some(x.id.as_str()))
            .lead(orb(if working { metal::CHROME } else { metal::GUNMETAL }, if working { 1.0 } else { 0.0 }, 14.0))
            .on_select(move |s: &mut State| super::open_chat_on(s, on.as_deref(), &feature));
        if !detail.is_empty() {
            item = item.description(detail);
        }
        menu = menu.item(item);
    }
    let new = icons::button(&icons::NEW_CHAT, "New workstream").on_press(super::new_chat).build(k).key("chat-new");
    let mut head = row().key("chat-title").shrink().min_w(0.0).gap(4.0).center_y().child(menu.build(k, layer));
    if !p.new_chat {
        head = head.child(new);
    }
    head
}

/// Under the chat's composer: the coordinator's harness, and its model to switch.
fn coordinator_model(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let a = super::shown(&s.chat)?.agent.as_ref()?;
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
    let mine: Vec<&ChatThread> = chat.threads.iter().filter(|x| super::in_shown_chat(p, x)).collect();
    let mut list = col().key("project-threads").w_full().gap(2.0).px(8.0).pt(10.0).pb(12.0);
    list = list.child(heading(p, Some(chat), t, k));
    if let Some(c) = context(chat, t) {
        list = list.child(c);
    }
    if super::shown(p).is_some_and(|x| x.waiting_for_person) {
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
    if mine.is_empty() {
        list = list.child(col().w_full().px(10.0).pt(8.0).child(note("No threads yet. Ask for a change and the coordinator starts a thread for it.", t)));
    }
    for (state, name) in GROUPS {
        let rows: Vec<&ChatThread> = mine.iter().copied().filter(|x| x.state == state).collect();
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
    let closed: Vec<&ChatThread> = mine.iter().copied().filter(|x| x.state == ThreadState::Done).collect();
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
        None => note("No goal yet. Add one in the project's settings.", t),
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

/// A chat line about a thread the coordinator started, drawn as a way into it: a chip when its
/// turn started one thread, one card at the first line when it started several. None for any
/// other line; Some(None) for a line that card already shows.
pub fn started_thread(s: &State, entries: &[crate::model::Entry], n: usize, t: &Tokens) -> Option<Option<El>> {
    if s.screen != crate::state::Screen::Project {
        return None;
    }
    let title = started_title(&entries[n])?;
    let chat = s.chat.chat.as_ref()?;
    let find = |title: &str| chat.threads.iter().rev().find(|x| x.title == title);
    let user = |e: &crate::model::Entry| matches!(e, crate::model::Entry::User(_));
    let from = entries[..n].iter().rposition(user).map_or(0, |i| i + 1);
    let to = entries[n..].iter().position(user).map_or(entries.len(), |i| n + i);
    let titles: Vec<&str> = entries[from..to].iter().filter_map(started_title).collect();
    if titles.len() < 2 {
        return Some(Some(started_chip(title, find(title), s, t)));
    }
    if entries[from..n].iter().any(|e| started_title(e).is_some()) {
        return Some(None);
    }
    Some(Some(started_group(&titles, &find, s, t)))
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

fn started_chip(title: &str, x: Option<&ChatThread>, s: &State, t: &Tokens) -> El {
    let open = x.is_some_and(|x| super::thread_open(s) == Some(x.id.as_str()));
    let c = row()
        .px(10.0)
        .py(5.0)
        .gap(8.0)
        .center_y()
        .radius(14.0)
        .fill(t.text.alpha(if open { 0.06 } else { 0.0 }))
        .border(1.0, if open { t.text.alpha(0.18) } else { t.line })
        .hover_fill(t.text.alpha(0.05))
        .child(x.map_or_else(|| rune::icon(&icons::CHAT, 12.0).color(t.faint), |x| el().w(12.0).center().child(mark(x.state, t))))
        .child(label("Started thread", 12.0, 400.0, t.faint))
        .child(label(title.to_owned(), 12.0, 550.0, t.text).truncate().shrink())
        .child(icons::chevron(false, 10.0, t.faint));
    row().w_full().child(opens(c, x, t))
}

fn started_group<'a>(titles: &[&str], find: &dyn Fn(&str) -> Option<&'a ChatThread>, s: &State, t: &Tokens) -> El {
    let head = format!("Started {} threads", titles.len());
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

/// A titled group of settings: its name above a rounded card of rows split by hairlines.
fn section(key: &str, name: &str, rows: Vec<El>, t: &Tokens) -> El {
    let mut card = col().w_full().radius(10.0).fill(t.panel).border(1.0, t.line);
    for (i, r) in rows.into_iter().enumerate() {
        if i > 0 {
            card = card.child(rune::hairline(t.line).w_full());
        }
        card = card.child(r);
    }
    col().key(key.to_owned()).w_full().gap(8.0).child(label(name.to_owned(), 11.0, 600.0, t.faint).px(4.0)).child(card)
}

/// One setting in a section: its name and a line on what it does, then its control below.
fn setting(key: &str, name: &str, help: &str, control: El, t: &Tokens) -> El {
    let mut c = col().key(key.to_owned()).w_full().padding(12.0).gap(8.0);
    let mut head = col().w_full().gap(2.0).child(label(name.to_owned(), 12.5, 550.0, t.text));
    if !help.is_empty() {
        head = head.child(label(help.to_owned(), 11.5, 400.0, t.faint).wrap());
    }
    c = c.child(head);
    c.child(control)
}

/// A setting whose control is small enough to sit at the end of its name's line.
fn inline_setting(key: &str, name: &str, help: &str, control: El, t: &Tokens) -> El {
    let head = col().gap(2.0).grow(1.0).shrink().min_w(0.0).child(label(name.to_owned(), 12.5, 550.0, t.text)).child(label(help.to_owned(), 11.5, 400.0, t.faint).wrap());
    row().key(key.to_owned()).w_full().padding(12.0).gap(12.0).center_y().child(head).child(control)
}

/// A setting with a list under its name and an add button at the end of the name's line.
fn list_setting(key: &str, name: &str, help: &str, add: El, list: El, t: &Tokens) -> El {
    let head = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(col().gap(2.0).grow(1.0).shrink().min_w(0.0).child(label(name.to_owned(), 12.5, 550.0, t.text)).child(label(help.to_owned(), 11.5, 400.0, t.faint).wrap()))
        .child(add);
    col().key(key.to_owned()).w_full().padding(12.0).gap(8.0).child(head).child(list)
}

#[allow(clippy::too_many_arguments, reason = "one agent picker of a form")]
fn agent(
    s: &State,
    key: &str,
    pick: &Pick,
    busy: bool,
    labels: &[&str],
    width: f32,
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
        .width(width)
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
        width,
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

/// One link or file of the settings: its icon, its name, and a remove button that shows on hover.
fn item(key: String, glyph: &'static rune::Icon, text: String, detail: Option<String>, remove: El, t: &Tokens) -> El {
    let mut r = row()
        .key(key)
        .w_full()
        .h(30.0)
        .pl(8.0)
        .pr(2.0)
        .gap(8.0)
        .radius(6.0)
        .center_y()
        .fill(t.bg)
        .border(1.0, t.line)
        .child(rune::icon(glyph, 12.0).color(t.faint))
        .child(label(text, 12.5, 450.0, t.text).truncate().grow(1.0).shrink().min_w(0.0));
    if let Some(d) = detail {
        r = r.child(label(d, 11.5, 400.0, t.faint));
    }
    r.child(remove)
}

fn empty_line(text: &str, t: &Tokens) -> El {
    label(text.to_owned(), 11.5, 400.0, t.faint).wrap()
}

fn links(f: &Form, t: &Tokens, k: &Kit) -> El {
    let add = |s: &mut State, _: &mut Tx| super::add_link(s);
    let mut c = col().w_full().gap(6.0);
    for ChatLink { title, url } in &f.links {
        let u = url.clone();
        let remove = icons::button(&icons::CLOSE, "Remove this link")
            .control_size(ControlSize::Small)
            .disabled(f.busy)
            .on_press(move |s: &mut State| super::remove_link(s, &u))
            .build(k);
        let shown = if title.is_empty() || title == url { short(url) } else { title.clone() };
        c = c.child(item(format!("chat-link-{url}"), &icons::OPEN, shown, None, remove, t));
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
        let remove = icons::button(&icons::CLOSE, "Remove this file")
            .control_size(ControlSize::Small)
            .disabled(busy)
            .on_press(move |s: &mut State| super::remove_file(s, &id))
            .build(k);
        c = c.child(item(format!("chat-file-{}", file.id), &icons::ARTIFACTS, file.name.clone(), Some(size(file.size_bytes)), remove, t));
    }
    if files.is_empty() {
        c = c.child(empty_line(if busy { "Adding…" } else { "None yet. Drop files anywhere on this page, or add them here." }, t));
    }
    c
}

fn thread_pick(s: &mut State) -> &mut Pick {
    form_mut(s).thread.as_mut().expect("threads have an agent of their own")
}

/// The panel's head: what it is, and a way out.
fn settings_head(f: &Form, t: &Tokens, k: &Kit) -> El {
    let (title, sub) = if f.brief {
        ("Project brief", "Tell the agents what this project is for. All of it is optional.")
    } else {
        ("Project settings", "Shared by the coordinator and every thread.")
    };
    let close = icons::button(&icons::CLOSE, if f.brief { "Skip for now" } else { "Close without saving" }).disabled(f.busy).on_press(super::toggle_form).build(k).key("chat-cancel");
    row()
        .key("chat-settings-head")
        .w_full()
        .gap(8.0)
        .items_start()
        .child(col().gap(3.0).grow(1.0).shrink().min_w(0.0).child(label(title, 14.0, 600.0, t.text)).child(label(sub, 11.5, 400.0, t.faint).wrap()))
        .child(close)
}

fn settings(s: &State, f: &Form, chat: &ProjectChat, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    // The panel's padding and the card's leave this much for a control.
    let inner = side_width(&s.chat, false) - 2.0 * 16.0 - 2.0 * 12.0 - 2.0;
    let harnesses: Vec<&str> = HARNESSES.iter().map(|h| h.1).collect();
    let goal = TextArea::new(&f.goal)
        .label("Goal")
        .placeholder("What this project is for, and what done looks like.")
        .width(None)
        .auto_grow(3, 8)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).goal)
        .build(k)
        .key("chat-goal");
    let add_files = icons::button(&icons::PLUS, "Add files")
        .control_size(ControlSize::Small)
        .disabled(s.chat.files_busy)
        .on_press_tx(|s: &mut State, tx: &mut Tx| super::choose_files(s, tx))
        .build(k)
        .key("chat-add-files");
    let brief = section(
        "chat-section-brief",
        "Brief",
        vec![
            setting("chat-goal-row", "Goal", "Every agent is told this.", goal, t),
            setting("chat-links-row", "Links", "Pages agents open when a task calls for them.", links(f, t, k), t),
            list_setting("chat-files-row", "Files", "Copied into each agent's workspace. Up to 5 MB each.", add_files, files(s.chat.files_busy, &chat.files, t, k), t),
        ],
        t,
    );
    let mut form = col().key("project-settings").w_full().gap(20.0).child(brief);
    if !f.brief {
        // Before the first message the composer's choice is the coordinator, so there is one place to pick it.
        let coordinator = match (chat.sessions.is_empty(), &s.chat.page.compose) {
            (true, Some(c)) => row()
                .key("chat-coordinator-composer")
                .w_full()
                .gap(6.0)
                .center_y()
                .child(label(c.label(), 12.5, 500.0, t.text))
                .child(label(c.model.text.trim().to_owned(), 12.5, 400.0, t.dim).truncate().shrink()),
            _ => agent(
                s,
                "chat-coordinator",
                &f.coordinator,
                f.busy,
                &harnesses,
                inner,
                (|s| &mut form_mut(s).coordinator.open, super::pick_coordinator),
                (|s| &mut form_mut(s).coordinator.models, |s, v| form_mut(s).coordinator.model = TextEdit::new(v)),
                k,
                layer,
            ),
        };
        // A started chat keeps its session, so a new agent cannot read what was said.
        let coordinator_help = if chat.sessions.is_empty() {
            "The agent you talk to, as picked in the composer."
        } else {
            "The agent a new workstream starts on. A workstream switches its own under its composer."
        };
        let with_same: Vec<&str> = std::iter::once(SAME_AGENT).chain(harnesses.iter().copied()).collect();
        let threads = match &f.thread {
            Some(pick) => agent(
                s,
                "chat-thread",
                pick,
                f.busy,
                &with_same,
                inner,
                (|s| &mut thread_pick(s).open, super::pick_thread),
                (|s| &mut thread_pick(s).models, |s, v| thread_pick(s).model = TextEdit::new(v)),
                k,
                layer,
            ),
            None => Select::new("chat-thread-harness", &with_same)
                .label("Harness")
                .current(Some(SAME_AGENT))
                .open(f.thread_open)
                .width(inner)
                .disabled(f.busy)
                .on_toggle(|s: &mut State| form_mut(s).thread_open ^= true)
                .on_close(|s: &mut State| form_mut(s).thread_open = false)
                .on_choose(|s: &mut State, v: &str, _: &mut Tx| super::pick_thread(s, v))
                .build(k, layer),
        };
        let count = f.max_threads.to_string();
        let at_once = Select::new("chat-max-threads", &THREADS_AT_ONCE)
            .label("Max number of threads")
            .current(Some(count.as_str()))
            .open(f.max_open)
            .width(72.0)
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
            .auto_grow(3, 10)
            .disabled(f.busy)
            .on_edit(|s: &mut State| &mut form_mut(s).instructions)
            .build(k)
            .key("chat-instructions");
        let memory = TextArea::new(&f.memory)
            .label("Memory")
            .placeholder("Nothing noted yet. The coordinator adds decisions and conventions here as it learns them.")
            .width(None)
            .auto_grow(3, 10)
            .disabled(f.busy)
            .on_edit(|s: &mut State| &mut form_mut(s).memory)
            .build(k)
            .key("chat-memory");
        form = form
            .child(section(
                "chat-section-agents",
                "Agents",
                vec![
                    setting("chat-coordinator-row", "Coordinator", coordinator_help, coordinator, t),
                    setting("chat-thread-row", "Threads", "The agent each new thread runs on.", threads, t),
                    inline_setting("chat-max-row", "Max number of threads", "More wait their turn.", at_once, t),
                ],
                t,
            ))
            .child(section(
                "chat-section-guidance",
                "Guidance",
                vec![
                    setting("chat-instructions-row", "Instructions", "Rules the coordinator follows in every message.", instructions, t),
                    setting("chat-memory-row", "Memory", "Notes kept for later sessions and every new thread.", memory, t),
                ],
                t,
            ));
    }
    if let Some(e) = &f.error {
        form = form.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("chat-settings-error"));
    }
    let body = col().key("project-side").grow(1.0).shrink().min_h(0.0).w_full().scroll(ScrollSpec { stick_bottom: false }).child(form.px(16.0).pb(16.0));
    let save = crate::screens::parts::primary(if f.busy { "Saving…" } else { "Save" }, t, f.ready(), crate::screens::parts::tx(super::save)).key("chat-save");
    let foot = row().key("chat-settings-foot").w_full().px(16.0).py(12.0).gap(8.0).center_y().border_sides([1.0, 0.0, 0.0, 0.0], t.line).child(spacer()).child(save);
    col()
        .key("project-settings-panel")
        .w_full()
        .h_full()
        .child(el().w_full().px(16.0).pt(14.0).pb(14.0).child(settings_head(f, t, k)))
        .child(body)
        .child(foot)
}

pub fn toolbar(s: &State, _cx: &mut Cx<State>, _t: &Tokens, k: &Kit) -> Option<El> {
    if super::workstreams::showing(&s.chat) {
        return None;
    }
    s.chat.chat.as_ref()?;
    let name = if s.chat.form.is_some() { "Show threads" } else { "Project settings" };
    let settings = icons::button(&icons::SETTINGS, name).on_press(super::toggle_form).build(k).key("project-settings-toggle");
    let shown = super::shown(&s.chat).filter(|x| x.moved_to.is_none() && !x.moving && !s.chat.new_chat);
    match shown {
        Some(x) if crate::placement::active(s) => {
            let (machine, session) = (s.chat.machine.clone(), x.clone());
            let name = if machine.is_some() { "Move workstream to this Mac or another machine" } else { "Move workstream to another machine" };
            let mv = icons::button(&icons::MOVE, name)
                .on_press(move |s: &mut State| super::move_workstream(s, machine.as_deref(), &session))
                .build(k)
                .key("workstream-move");
            Some(rune::row().gap(4.0).center_y().child(mv).child(settings))
        }
        _ => Some(settings),
    }
}
