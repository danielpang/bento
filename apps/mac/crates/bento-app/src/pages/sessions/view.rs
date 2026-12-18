use bento_client::{FeatureStatus, ProjectSession, PullRequest, RunStatus};
use rune::{Cx, El, Key, PointerPress, PopupItem, PopupMenu, ScrollSpec, TextEdit, Tx, col, el, row, spacer};
use rune_kit::diff::DiffView;
use rune_kit::{IconButtonVariant, Button, ButtonVariant, Kit, Markdown, SegmentedControl, Select, TextArea, TextInput};

use super::{Archive, Compose, HARNESSES, List, Open, Pane, StopDoes, ago, initials, now_unix, run_words, token_count};
use crate::attach::Target;
use crate::icons;
use crate::data;
use crate::metal::{self, orb};
use crate::model::LaneKind;
use crate::pages;
use crate::screens::drawer::changes;
use crate::screens::inspector::{block, user};
use crate::state::{Screen, State};
use crate::theme::{Tokens, label, mono, Touch};

const LIST_W: f32 = 320.0;
const READING_W: f32 = 720.0;

fn open_mut(s: &mut State) -> &mut Open {
    super::page!(s).open.as_mut().expect("a session is open")
}

fn compose_mut(s: &mut State) -> &mut Compose {
    super::page!(s).compose.as_mut().expect("the composer is open")
}

fn centered(key: &str, body: El) -> El {
    col().key(key).w_full().h_full().center().gap(10.0).padding(24.0).child(body)
}

fn note(text: &str, t: &Tokens) -> El {
    label(text.to_owned(), 13.0, 400.0, t.faint)
}

pub fn view(s: &State, _cx: &mut Cx<State>, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.sessions;
    if s.project.is_none() {
        return centered("sessions", note("Loading sessions.", t));
    }
    let alone = p.alone();
    let pane = match (&p.compose, &p.open) {
        (Some(c), _) => Some(composer(s, c, alone && p.archive.is_none(), "What should the agent do?", t, k, layer)),
        (None, Some(o)) => Some(session(s, o, t, k, layer)),
        _ => None,
    };
    if let Some(a) = &p.archive {
        return match pane {
            Some(pane) if s.narrow() => pane,
            Some(pane) => row()
                .key("sessions")
                .w_full()
                .h_full()
                .child(archive_list(s, a, t, k).w(LIST_W).border_sides([0.0, 1.0, 0.0, 0.0], t.line))
                .child(col().key("sessions-pane").grow(1.0).shrink().min_w(0.0).h_full().child(pane)),
            None => col().key("sessions").w_full().h_full().items_center().child(archive_list(s, a, t, k).max_w(READING_W)),
        };
    }
    match (&p.list, pane) {
        // A narrow window gives the open conversation the whole pane; closing it brings the list.
        // An empty list still leads to the archive, under the composer.
        (List::Ready(_), Some(pane)) if alone && p.archived_count.is_some_and(|n| n > 0) => col()
            .key("sessions")
            .w_full()
            .h_full()
            .child(col().w_full().grow(1.0).shrink().min_h(0.0).child(pane))
            .child(archived_footer(p.archived_count, t)),
        (List::Ready(_), Some(pane)) if alone || s.narrow() => pane,
        (List::Ready(rows), None) if rows.is_empty() && !p.remote => centered("sessions", note("Loading sessions.", t)),
        (List::Ready(rows), None) => col()
            .key("sessions")
            .w_full()
            .h_full()
            .items_center()
            .child(list(s, rows, t).max_w(READING_W)),
        (List::Ready(rows), Some(pane)) => row()
            .key("sessions")
            .w_full()
            .h_full()
            .child(list(s, rows, t).w(LIST_W).border_sides([0.0, 1.0, 0.0, 0.0], t.line))
            .child(col().key("sessions-pane").grow(1.0).shrink().min_w(0.0).h_full().child(pane)),
        (List::Loading, Some(pane)) => pane,
        (List::Loading, None) => centered("sessions", note("Loading sessions.", t)),
        (List::Failed(e), pane) => {
            let retry = Button::new("Try again").variant(ButtonVariant::Neutral).on_press(|s: &mut State| {
                s.sessions.list = List::Loading;
                super::enter(s);
            });
            let failed = col()
                .gap(8.0)
                .items_center()
                .child(label("Could not load sessions.", 14.0, 600.0, t.text))
                .child(label(e.clone(), 12.5, 400.0, t.dim).wrap().selectable(true).max_w(480.0))
                .child(retry.build(k).key("sessions-retry"));
            match pane {
                Some(pane) => pane,
                None => centered("sessions", failed),
            }
        }
    }
}

/// Where a row's conversation lives, drawn beside its time once there is more than one place.
struct Origin<'a> {
    machine: Option<&'a str>,
    mark: Option<(&'static rune::Icon, String)>,
    /// None while the machine cannot be reached: the row is dimmed and cannot open.
    reason: Option<String>,
}

fn list(s: &State, rows: &[ProjectSession], t: &Tokens) -> El {
    let now = now_unix();
    let open = s.sessions.open.as_ref().map(|o| (o.machine.as_deref(), o.feature.as_str()));
    let m = &s.machines;
    let marked = s.settings.beta && !m.list.is_empty();
    let reason_of = |id: &str| {
        let status = m.status_of(id);
        (*status != crate::machines::Status::Connected).then(|| status.sentence())
    };
    let help_for = |name: &str, reason: &Option<String>| match reason {
        Some(why) => format!("On {name}. {why}"),
        None => format!("On {name}"),
    };
    // This project's conversations from every machine that has it, newest first.
    let mut here: Vec<(&ProjectSession, Option<&str>)> = rows.iter().map(|r| (r, None)).collect();
    let mut also = Vec::new();
    let mut elsewhere = Vec::new();
    if marked {
        for machine in &m.list {
            let Some(groups) = m.sessions.get(&machine.id) else { continue };
            for group in groups {
                match crate::placement::local_counterpart(s, &machine.id, &group.project_id) {
                    Some(local) if s.project.as_deref() == Some(local.as_str()) => {
                        here.extend(group.sessions.iter().map(|r| (r, Some(machine.id.as_str()))));
                        if !also.contains(&machine.name) {
                            also.push(machine.name.clone());
                        }
                    }
                    Some(_) => {}
                    None => elsewhere.push((machine, group)),
                }
            }
        }
        here.sort_by(|a, b| b.0.latest_run.queued_at.cmp(&a.0.latest_run.queued_at));
    }
    // A session that moved is listed once, from where it is now.
    let live: std::collections::HashSet<&str> = here
        .iter()
        .map(|(r, _)| *r)
        .chain(elsewhere.iter().flat_map(|(_, g)| g.sessions.iter()))
        .filter(|r| r.moved_to.is_none())
        .map(|r| r.feature_id.as_str())
        .collect();
    here.retain(|(r, _)| r.moved_to.is_none() || !live.contains(r.feature_id.as_str()));
    let mut items = col().key("session-list").w_full().gap(2.0).px(8.0).pt(10.0).pb(12.0);
    if marked && !here.is_empty() {
        let mut places = vec!["This Mac".to_owned()];
        places.extend(also);
        items = items.child(group_head("session-group-local", &icons::LAPTOP, &places.join(", "), s.project_name().unwrap_or_default(), None, t));
    }
    for (r, machine) in here {
        let origin = match machine {
            None => Origin { machine: None, mark: marked.then(|| (&icons::LAPTOP, "On this Mac".to_owned())), reason: None },
            Some(id) => {
                let reason = reason_of(id);
                Origin { machine: Some(id), mark: Some((&icons::SERVER, help_for(m.name(id), &reason))), reason }
            }
        };
        let selected = open == Some((machine, r.feature_id.as_str()));
        items = items.child(list_row(r, selected, false, now, t, None, origin));
    }
    for (g, (machine, group)) in elsewhere.into_iter().enumerate() {
        let reason = reason_of(&machine.id);
        let key = format!("session-group-{}-{g}", machine.id);
        items = items.child(group_head(&key, &icons::SERVER, &machine.name, &group.project, reason.as_deref(), t));
        for r in group.sessions.iter().filter(|r| r.moved_to.is_none() || !live.contains(r.feature_id.as_str())) {
            let selected = open == Some((Some(machine.id.as_str()), r.feature_id.as_str()));
            items = items.child(list_row(r, selected, false, now, t, None, Origin { machine: Some(&machine.id), mark: Some((&icons::SERVER, help_for(&machine.name, &reason))), reason: reason.clone() }));
        }
    }
    let scroll = col().key("session-list-scroll").w_full().grow(1.0).shrink().min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(items);
    col().w_full().h_full().min_h(0.0).child(scroll).child(archived_footer(s.sessions.archived_count, t))
}

/// The way into the Archived view, pinned under the list whatever it scrolls to.
fn archived_footer(count: Option<u64>, t: &Tokens) -> El {
    let mut r = row()
        .key("archived-footer")
        .w_full()
        .px(18.0)
        .py(12.0)
        .gap(10.0)
        .center_y()
        .border_sides([1.0, 0.0, 0.0, 0.0], t.line)
        .role("button")
        .label(match count {
            Some(n) => format!("Archived, {n}"),
            None => "Archived".to_owned(),
        })
        .focusable(true)
        .pressable(t)
        .hover_fill(t.text.alpha(0.04))
        .on_press(|s: &mut State| super::toggle_archive(s))
        .child(rune::icon(&icons::ARCHIVE, 15.0).color(t.dim))
        .child(label("Archived".to_owned(), 13.0, 500.0, t.dim))
        .child(spacer());
    if let Some(n) = count {
        r = r.child(label(n.to_string(), 12.0, 500.0, t.faint).key("archived-count"));
    }
    r
}

fn archive_list(s: &State, a: &Archive, t: &Tokens, k: &Kit) -> El {
    let back = icons::button(&icons::BACK, "Back to sessions").on_press(|s: &mut State| super::toggle_archive(s)).build(k).key("archive-back");
    let head = row().w_full().gap(6.0).center_y().child(back).child(label("Archived", 14.0, 600.0, t.text));
    let search = TextInput::new(&a.query)
        .label("Search archived sessions")
        .placeholder("Search archived sessions")
        .leading_icon(&icons::SEARCH)
        .width(None)
        .on_edit(|s: &mut State| &mut super::page!(s).archive.as_mut().expect("the archive is open").query)
        .on_change(|s: &mut State, _: &mut Tx| super::load_archive(s))
        .build(k)
        .key("archive-search");
    let now = now_unix();
    // The archive is this Mac's own.
    let open = s.sessions.open.as_ref().filter(|o| o.machine.is_none()).map(|o| o.feature.as_str());
    let mut items = col().key("archive-list").w_full().gap(2.0).px(8.0).pb(12.0);
    items = match &a.list {
        List::Loading => items.child(note("Loading archived sessions.", t).px(10.0)),
        List::Failed(e) => items.child(label(e.clone(), 12.5, 400.0, t.failed).wrap().selectable(true).px(10.0)),
        List::Ready(rows) if rows.is_empty() => {
            let empty = if a.query.text.trim().is_empty() { "No archived sessions." } else { "No archived sessions match." };
            items.child(note(empty, t).px(10.0).key("archive-empty"))
        }
        List::Ready(rows) => rows.iter().fold(items, |c, r| c.child(list_row(r, open == Some(r.feature_id.as_str()), true, now, t, Some(k), Origin { machine: None, mark: None, reason: None }))),
    };
    col()
        .key("archive")
        .w_full()
        .h_full()
        .min_h(0.0)
        .child(col().w_full().gap(10.0).px(16.0).pt(12.0).pb(10.0).child(head).child(search))
        .child(col().key("archive-scroll").w_full().grow(1.0).shrink().min_h(0.0).scroll(ScrollSpec { stick_bottom: false }).child(items))
}

/// Right click on a conversation: Archive, or Restore in the Archived view.
fn row_menu(feature: String, archived: bool) -> impl Fn(&mut State, PointerPress, &mut Tx) + 'static {
    move |_: &mut State, press: PointerPress, tx: &mut Tx| {
        let (id, name) = if archived { ("restore", "Restore") } else { ("archive", "Archive") };
        let feature = feature.clone();
        tx.popup_menu(PopupMenu::new().item(PopupItem::new(id, name)), press, move |s: &mut State, picked, _| {
            if picked.is_some() {
                super::set_archived(s, &feature, !archived);
            }
        });
    }
}

/// A machine and project heading over its rows. A machine that cannot be reached says why.
fn group_head(key: &str, glyph: &'static rune::Icon, machine: &str, project: &str, reason: Option<&str>, t: &Tokens) -> El {
    let mut head = row()
        .key(key.to_owned())
        .w_full()
        .px(10.0)
        .pt(10.0)
        .pb(4.0)
        .gap(6.0)
        .center_y()
        .child(rune::icon(glyph, 12.0).color(t.faint))
        .child(label(machine.to_owned(), 11.5, 600.0, t.dim).truncate().shrink())
        .child(label(project.to_owned(), 11.5, 400.0, t.faint).truncate().shrink());
    if let Some(why) = reason {
        head = head.child(spacer()).child(dot(t.failed)).child(label("Unreachable", 11.5, 450.0, t.failed)).help(why.to_owned());
    }
    head
}

pub fn dot_color(status: RunStatus, t: &Tokens) -> rune::color::Color {
    match status {
        RunStatus::Succeeded => t.succeeded,
        RunStatus::Failed => t.failed,
        RunStatus::Cancelled | RunStatus::Unknown => t.idle,
        _ => t.running,
    }
}

fn dot(c: rune::color::Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(c)
}

fn avatar(cli: Option<&str>, name: &str, t: &Tokens) -> El {
    let tile = col().size(30.0, 30.0).radius(7.0).fill(t.raised).border(1.0, t.line).center();
    match cli {
        Some(cli) => match crate::agent_marks::mark(cli) {
            Some(m) => tile.child(rune::icon(m, 17.0).color(t.dim)),
            None => tile.child(label(crate::agent_marks::letters(cli), 11.5, 650.0, t.dim)),
        },
        None => tile.child(label(initials(name), 11.0, 600.0, t.dim)),
    }
}

pub fn harness_name(cli: &str) -> &str {
    HARNESSES.iter().find(|h| h.0 == cli).map_or(cli, |h| h.1)
}

/// `restore` draws the Restore button, for a row in the Archived view.
fn list_row(r: &ProjectSession, selected: bool, archived: bool, now: i64, t: &Tokens, restore: Option<&Kit>, origin: Origin) -> El {
    let run = &r.latest_run;
    let agent = run.agent_name.clone().unwrap_or_else(|| "agent".into());
    let cli = run.agent_cli.as_deref();
    let who = cli.map_or(agent.clone(), |c| harness_name(c).to_owned());
    let id = r.feature_id.clone();
    let runs = if r.run_count == 1 { "1 run".to_owned() } else { format!("{} runs", r.run_count) };
    let mut tail = row().gap(4.0).center_y().child(label(runs, 11.5, 400.0, t.faint));
    if let Some(cost) = r.total_cost_usd {
        tail = tail.child(label("·", 11.5, 400.0, t.faint)).child(crate::screens::parts::rolling(
            format!("session-cost-{}", r.feature_id),
            format!("${cost:.2}"),
            rune::TextStyle::new(11.5, 400.0),
            t.faint,
            t,
        ));
    }
    let time = run.queued_at.as_deref().map(|q| ago(q, now)).unwrap_or_default();
    let mut top = row().w_full().gap(8.0).center_y().child(label(r.title.clone(), 13.0, 500.0, t.text).truncate().grow(1.0).shrink());
    if let Some((glyph, help)) = origin.mark {
        let key = format!("session-mark-{}", r.feature_id);
        top = top.child(rune::icon(glyph, 12.0).color(if origin.reason.is_some() { t.failed } else { t.faint }).key(key).help(help));
    }
    if let Some(place) = &r.moved_to {
        top = top.child(label(format!("Moved to {place}"), 11.5, 450.0, t.faint).key(format!("session-moved-{}", r.feature_id)));
    }
    let top = top.child(label(time, 11.5, 400.0, t.faint));
    let sub = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(if run.status.is_active() { orb(metal::CHROME, 1.0, 9.0) } else { dot(dot_color(run.status, t)) })
        .child(label(format!("{who} {}", run_words(run.status)), 11.5, 400.0, t.dim).truncate().shrink())
        .child(spacer())
        .child(tail.help("This conversation's agent runs. Judge runs are not counted, and runs that report no cost are missing from the total, so it is a floor, not a total."));
    let key = match origin.machine {
        Some(m) => format!("session-{m}-{}", r.feature_id),
        None => format!("session-{}", r.feature_id),
    };
    let mut item = row()
        .key(key)
        .w_full()
        .px(10.0)
        .py(9.0)
        .gap(10.0)
        .radius(8.0)
        .center_y()
        .child(avatar(cli, &agent, t))
        .child(col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(top).child(sub));
    if origin.reason.is_some() {
        return item.opacity(0.5);
    }
    let machine = origin.machine.map(str::to_owned);
    // Archiving is this Mac's: another machine's row has no menu.
    if machine.is_none() {
        item = item.on_secondary_press(row_menu(r.feature_id.clone(), archived));
    }
    item = item.role("button").label(r.title.clone()).focusable(true).pressable(t).on_press(move |s: &mut State| match &machine {
        Some(m) => super::open_remote(s, m, &id),
        None => super::open_session(s, &id),
    });
    if let Some(k) = restore {
        let id = r.feature_id.clone();
        item = item.child(
            Button::new("Restore")
                .variant(ButtonVariant::Neutral)
                .help("Put this session back in the sessions list")
                .on_press(move |s: &mut State| super::set_archived(s, &id, false))
                .build(k)
                .key(format!("restore-{}", r.feature_id)),
        );
    }
    // A plain fill, so the open conversation reads as selected even among
    // rows ringed by working agents.
    item = if selected { item.fill(t.text.alpha(0.10)) } else { item.hover_fill(t.text.alpha(0.04)) };
    item
}

fn close_button(k: &Kit) -> El {
    icons::button(&icons::CLOSE, "Close").on_press(|s: &mut State| super::close(s)).build(k).key("session-close")
}

fn metal_for(o: &Open) -> (u32, f32) {
    if o.run_active() && !o.held() {
        return (metal::CHROME, 1.0);
    }
    match o.detail.as_ref().map(|d| d.feature.status) {
        Some(FeatureStatus::Gated) => (metal::GOLD, 0.0),
        _ => (metal::GUNMETAL, 0.0),
    }
}

fn chip(o: &Open, t: &Tokens) -> El {
    let Some(d) = &o.detail else { return el() };
    let color = match d.feature.status {
        FeatureStatus::Gated => t.gated,
        FeatureStatus::Done => t.succeeded,
        _ if o.run_active() => t.running,
        _ => o.latest_run().map_or(t.idle, |r| dot_color(r.status, t)),
    };
    let word = match d.feature.status {
        FeatureStatus::Gated => "Waiting for input",
        FeatureStatus::Done => "Done",
        FeatureStatus::Cancelled => "Cancelled",
        _ if o.held() => crate::screens::inspector::HELD,
        _ if o.run_active() => "Running",
        FeatureStatus::Backlog => "Not started",
        _ => "Idle",
    };
    crate::screens::parts::pill(word, color, t).key("session-status")
}

/// Which coding agent this conversation runs. The model is the inspector's to say.
fn agent_chip(cli: &str, t: &Tokens) -> El {
    let mark = match crate::agent_marks::mark(cli) {
        Some(m) => rune::icon(m, 13.0).color(t.dim),
        None => label(crate::agent_marks::letters(cli), 10.0, 650.0, t.dim),
    };
    row()
        .key("session-agent")
        .h(20.0)
        .px(8.0)
        .gap(6.0)
        .radius(5.0)
        .center_y()
        .border(1.0, t.line)
        .child(mark)
        .child(label(harness_name(cli), 11.0, 450.0, t.dim))
}

/// The machine a conversation runs on, when it is not this Mac.
fn machine_chip(name: &str, t: &Tokens) -> El {
    row()
        .key("session-machine")
        .h(20.0)
        .px(8.0)
        .gap(6.0)
        .radius(5.0)
        .center_y()
        .border(1.0, t.line)
        .child(rune::icon(&icons::SERVER, 12.0).color(t.dim))
        .child(label(name.to_owned(), 11.0, 450.0, t.dim).truncate().shrink())
        .help(format!("Runs on {name}"))
}

pub(crate) fn session(s: &State, o: &Open, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    session_with(s, o, None, None, t, k, layer)
}

/// `agent` takes the place of the line naming the agent under the composer.
/// `title` stands in for the card's title: the project's chat switcher.
pub(crate) fn session_with(s: &State, o: &Open, agent_picker: Option<El>, title: Option<El>, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    // A project's chat is never closed.
    let chat = s.screen == Screen::Project;
    let (material, flow) = metal_for(o);
    let mut head = row()
        .key("session-head")
        .w_full()
        .px(20.0)
        .py(10.0)
        .gap(10.0)
        .center_y()
        .border_sides([0.0, 0.0, 1.0, 0.0], t.line);
    if chat {
        head = head.child(crate::pages::project::all_workstreams(k));
    }
    if o.detail.is_some() {
        head = head.child(orb(material, flow, 16.0));
    }
    head = head.child(match title {
        Some(title) => row().grow(1.0).shrink().min_w(60.0).child(title),
        None => label(o.detail.as_ref().map_or("Conversation".to_owned(), |d| d.feature.title.clone()), 14.0, 600.0, t.text)
            .truncate()
            .grow(1.0)
            .shrink()
            .min_w(60.0),
    });
    if let Some(m) = o.machine.as_deref() {
        head = head.child(machine_chip(s.machines.name(m), t));
    }
    if let Some(a) = o.latest_agent() {
        head = head.child(agent_chip(&a.cli, t));
    }
    if o.has_diff() {
        let picked = if o.pane == Pane::Changes { 1 } else { 0 };
        // Icons only; each segment's help is its name, for the tooltip and VoiceOver.
        let toggle = SegmentedControl::new(&["", ""], Some(picked))
            .icons(&[Some(&icons::CHAT), Some(&icons::GIT)])
            .help(0, "Conversation")
            .help(1, "Changes")
            .label("Pane")
            .fit()
            .on_pick(|s: &mut State, i: usize, _: &mut Tx| open_mut(s).pane = if i == 1 { Pane::Changes } else { Pane::Conversation })
            .build(k)
            .key("session-pane");
        head = head.child(toggle);
    }
    // The archive is this Mac's list; another machine's session has no button for it.
    if !chat && o.machine.is_none() && let Some(d) = &o.detail {
        let id = d.feature.id.clone();
        head = head.child(if d.feature.archived_at.is_some() {
            Button::new("Restore")
                .variant(ButtonVariant::Neutral)
                .help("Put this session back in the sessions list")
                .on_press(move |s: &mut State| super::set_archived(s, &id, false))
                .build(k)
                .key("session-restore")
        } else {
            icons::button(&icons::ARCHIVE, "Archive").on_press(move |s: &mut State| super::set_archived(s, &id, true)).build(k).key("session-archive")
        });
    }
    if !chat
        && let Some(d) = o.detail.as_ref().filter(|d| d.feature.moved_to.is_none() && d.feature.archived_at.is_none() && !o.deleted)
        && let Some(b) = crate::screens::move_card::button(s, o.machine.as_deref(), &o.feature, &d.feature.title, "session-move", k)
    {
        head = head.child(b);
    }
    if !chat {
        head = head.child(close_button(k));
    }
    let body = if o.deleted {
        centered(
            "session-gone",
            col()
                .gap(6.0)
                .items_center()
                .child(label(if chat { "This workstream was deleted." } else { "This card was deleted." }, 14.0, 600.0, t.text)),
        )
    } else if let (Some(e), None) = (&o.error, &o.detail) {
        let feature = o.feature.clone();
        let again = Button::new("Try again").variant(ButtonVariant::Neutral).on_press(move |s: &mut State| {
            open_mut(s).error = None;
            super::load_detail(s, &feature);
        });
        centered(
            "session-failed",
            col()
                .gap(8.0)
                .items_center()
                .child(label("Could not load this card.", 14.0, 600.0, t.text))
                .child(label(e.clone(), 12.5, 400.0, t.dim).wrap().selectable(true).max_w(480.0))
                .child(again.build(k).key("session-retry")),
        )
    } else if o.pane == Pane::Changes && o.has_diff() {
        DiffView::new(|s: &State| &super::showing(s).diff, |s: &mut State| &mut super::page!(s).diff)
            .key("session-diff")
            .scroll_bar(true)
            .build(s, k)
            .w_full()
            .grow(1.0)
            .shrink()
            .min_h(0.0)
    } else {
        transcript(s, o, t, k)
    };
    let mut pane = col().key("session").w_full().h_full().child(head).child(body);
    if o.detail.is_some() && !o.deleted && o.pane == Pane::Conversation {
        let agent = o.latest_agent().map_or("The agent".to_owned(), |a| a.name.clone());
        if let Some(q) = crate::pages::project::thread_questions(s, t, k).filter(|_| chat) {
            pane = pane.child(col().key("thread-questions").w_full().items_center().child(col().w_full().max_w(READING_W).px(24.0).pt(10.0).child(q)));
        }
        if let Some(q) = crate::screens::card::session_questions(&o.questions, &agent, t, k) {
            pane = pane.child(col().key("session-questions").w_full().items_center().child(col().w_full().max_w(READING_W).px(24.0).pt(10.0).child(q)));
        }
        match o.detail.as_ref().and_then(|d| d.feature.moved_to.as_deref()) {
            Some(place) => pane = pane.child(moved_bar(s, o, place, chat, t, k)),
            None => pane = pane.child(composer_bar(s, o, agent_picker, t, k, layer)),
        }
    }
    pane
}

/// In place of the composer on a session that moved away: where it went, and a way there.
fn moved_bar(s: &State, o: &Open, place: &str, chat: bool, t: &Tokens, k: &Kit) -> El {
    // The pointer names the machine as the move did; this Mac's own name is not in the machine list.
    let target = match s.machines.list.iter().find(|m| m.name == place) {
        Some(m) => Some(Some(m.id.clone())),
        None if o.machine.is_some() => Some(None),
        None => None,
    };
    let mut line = row()
        .w_full()
        .max_w(READING_W)
        .px(16.0)
        .py(12.0)
        .gap(10.0)
        .radius(10.0)
        .center_y()
        .border(1.0, t.line)
        .child(rune::icon(&icons::MOVE, 14.0).color(t.dim))
        .child(label(format!("This {} moved to {place}. It continues there.", if chat { "workstream" } else { "session" }), 13.0, 450.0, t.dim).wrap().grow(1.0).shrink());
    if let Some(machine) = target {
        let (feature, name) = (o.feature.clone(), machine.as_deref().map_or("this Mac".to_owned(), |m| s.machines.name(m).to_owned()));
        line = line.child(
            Button::new(format!("Open on {name}"))
                .variant(ButtonVariant::Neutral)
                .on_press(move |s: &mut State| {
                    if chat {
                        crate::pages::project::open_chat_on(s, machine.as_deref(), &feature);
                    } else {
                        super::open_on(s, machine.as_deref(), &feature);
                    }
                })
                .build(k)
                .key("session-moved-open"),
        );
    }
    col().key("session-moved").w_full().items_center().px(24.0).pb(16.0).pt(8.0).child(line)
}

fn transcript(s: &State, o: &Open, t: &Tokens, k: &Kit) -> El {
    let tr = &o.transcript;
    let mut c = col().key("session-transcript").w_full().max_w(READING_W).gap(18.0).px(24.0).py(20.0).selection_group(true);
    for (i, b) in tr.blocks.iter().enumerate() {
        c = c.child(block(b, i, &o.feature, s, t, k));
    }
    if let Some(live) = &tr.live {
        let mut b = block(live, tr.blocks.len(), &o.feature, s, t, k).key("block-live");
        if !tr.draft.is_empty() {
            b = b.child(Markdown::new(tr.draft.clone()).streaming(true).build(k).key("draft").w_full().opacity(0.75));
        }
        c = c.child(b);
    }
    let waiting = tr.waiting();
    for (n, text) in waiting.iter().enumerate() {
        c = c.child(user(text, &format!("pending-{n}"), t, k).opacity(0.7));
    }
    if tr.loading && tr.blocks.is_empty() {
        c = c.child(label("Loading the conversation.", 12.0, 400.0, t.faint));
    }
    col()
        .key("session-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .items_center()
        .scroll(ScrollSpec { stick_bottom: true })
        .child(c)
}

/// Under the composer: the agent the message goes to, and its model.
fn agent_line(o: &Open, t: &Tokens) -> Option<El> {
    let a = o.latest_agent()?;
    let mark = match crate::agent_marks::mark(&a.cli) {
        Some(m) => rune::icon(m, 12.0).color(t.faint),
        None => label(crate::agent_marks::letters(&a.cli), 9.5, 650.0, t.faint),
    };
    Some(row().key("session-hint").gap(6.0).center_y().child(mark).child(label(format!("{} · {}", harness_name(&a.cli), a.model), 11.5, 400.0, t.faint).truncate()))
}

fn composer_bar(s: &State, o: &Open, agent: Option<El>, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let queues = o.run_active() && o.live_kind() != Some("steer");
    let (placeholder, name) = if queues { ("Queue a message…", "Queue a message") } else { ("Send a message…", "Send a message") };
    let send = |s: &mut State, _: &mut Tx| super::send(s);
    // Stop and Send sit inside the field, at its bottom end; the editor wraps clear of them.
    let mut keys = row().gap(6.0).center_y();
    if o.run_active() {
        let does = o.stop_does();
        let help = crate::screens::card::stop::stop_help(does, &o.turn);
        let stop = icons::button(&icons::STOP, "Stop")
            .variant(IconButtonVariant::Neutral)
            .disabled(o.busy || does == StopDoes::None)
            .help(help)
            .on_press_tx(|s: &mut State, tx: &mut Tx| super::stop(s, tx.clock()))
            .build(k)
            .size(40.0, 30.0)
            .radius(9.0)
            .key("session-stop");
        keys = keys.child(stop);
    }
    let empty = o.composer.text.trim().is_empty() && !crate::attach::has_files(s, Target::Session);
    keys = keys.child(icons::send("Send", t, (!(empty || o.busy)).then_some(send)).key("session-send"));
    let field = TextArea::new(&o.composer)
        .label(name)
        .placeholder(placeholder)
        .width(None)
        .auto_grow(1, 8)
        .disabled(o.busy)
        .on_edit(|s: &mut State| &mut open_mut(s).composer)
        .on_key(|s: &mut State, ev: &rune::KeyEvent, _: &mut Tx| {
            if ev.key == Key::Enter && !ev.mods.shift && !ev.mods.alt {
                super::send(s);
                return true;
            }
            false
        })
        .on_submit(send)
        .plain()
        .build(k);
    let attach = crate::attach::control(s, Target::Session, "session-attach", o.busy, k, layer);
    let chips = crate::attach::chips(s, Target::Session, "session", t, k);
    let field = crate::screens::parts::chat_box(attach, field, keys, chips, k, o.composer.focused).key("session-composer");
    let mut c = col().w_full().max_w(READING_W).px(24.0).pb(16.0).pt(10.0).gap(8.0).child(field);
    if let Some(line) = agent.or_else(|| agent_line(o, t)) {
        c = c.child(row().w_full().center().child(line));
    }
    if let Some(p) = &o.problem {
        c = c.child(label(p.clone(), 12.0, 450.0, t.failed).wrap().selectable(true).key("session-problem"));
    }
    col().key("session-composer-box").w_full().items_center().border_sides([0.0, 0.0, 0.0, 0.0], t.line).child(c)
}

/// A harness the machine that runs agents does not have, said before anything
/// is sent.
pub fn not_installed(tool: &str) -> String {
    format!("{tool} is not installed where Bento runs agents, so it cannot start. Install it, or pick another harness:")
}

pub(crate) fn composer(s: &State, c: &Compose, alone: bool, heading: &str, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let start = |s: &mut State, _: &mut Tx| super::start(s);
    let prompt = TextArea::new(&c.prompt)
        .label("Message")
        // The project chat takes work to hand out; a session takes a question.
        .placeholder(crate::suggestions::pick(if s.screen == Screen::Project { crate::suggestions::CARD } else { crate::suggestions::SESSION }, s))
        .width(None)
        .auto_grow(4, 12)
        .disabled(c.busy)
        .on_edit(|s: &mut State| &mut compose_mut(s).prompt)
        .on_submit(start)
        .build(k)
        .key("compose-message");
    let labels: Vec<&str> = HARNESSES.iter().map(|h| h.1).collect();
    let harness = Select::new("compose-harness", &labels)
        .label("Harness")
        .current(Some(c.label()))
        .open(c.harness_open)
        .width(190.0)
        .disabled(c.busy)
        .on_toggle(|s: &mut State| {
            let c = compose_mut(s);
            c.harness_open = !c.harness_open;
        })
        .on_close(|s: &mut State| compose_mut(s).harness_open = false)
        .on_choose(|s: &mut State, v: &str, _: &mut Tx| super::pick_harness(s, v))
        .build(k, layer);
    let model = crate::screens::model_picker::picker(
        "compose-model",
        s,
        c.cli,
        c.model.text.trim(),
        &c.models,
        |s: &mut State| &mut compose_mut(s).models,
        190.0,
        c.busy,
        |s: &mut State, v: &str, _: &mut Tx| compose_mut(s).model = TextEdit::new(v),
        k,
        layer,
    );
    let tool_key = |name: &str| label(name.to_owned(), 11.5, 500.0, t.faint);
    let mut tools = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .flex_wrap()
        .child(crate::attach::control(s, Target::Compose, "compose-attach", c.busy, k, layer))
        .child(row().gap(4.0).center_y().child(tool_key("Harness")).child(harness))
        .child(row().gap(6.0).center_y().child(tool_key("Model")).child(model));
    if let Some(machine) = crate::screens::machine_picker::picker(s, "compose-machine", Some(c.cli), c.busy, t, k, layer) {
        tools = tools.child(row().gap(6.0).center_y().child(tool_key("Machine")).child(machine));
    }
    tools = tools.child(spacer());
    if !alone {
        tools = tools.child(
            icons::button(&icons::CLOSE, "Cancel").disabled(c.busy).on_press(|s: &mut State| super::page!(s).compose = None).build(k).key("compose-cancel"),
        );
    }
    // A missing tool is this Mac's; another machine says what it has in the picker.
    let elsewhere = crate::placement::chosen(s).is_some();
    let missing = if elsewhere { None } else { crate::pages::settings::agent_form::missing_tool_note(s, c.cli, "compose", not_installed, t, k) };
    tools = tools.child(icons::send("Start session", t, (c.ready() && missing.is_none()).then_some(start)).key("compose-start"));
    let mut card = col().key("compose-card").w_full().padding(12.0).gap(10.0).radius(12.0).fill(t.panel).border(1.0, t.line).child(prompt);
    if let Some(chips) = crate::attach::chips(s, Target::Compose, "compose", t, k) {
        card = card.child(chips.px(0.0).pt(0.0));
    }
    if let Some(note) = missing {
        card = card.child(note);
    }
    if let Some(e) = &c.error {
        card = card.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("compose-error"));
    }
    if let Some(line) = crate::screens::machine_picker::progress(s, "compose-machine-progress", Some(c.cli), t, k) {
        card = card.child(line);
    }
    card = card.child(tools);
    let under = row().w_full().gap(8.0).center_y().child(spacer()).child(crate::screens::parts::send_hint(c.busy.then_some("Starting the agent…"), t));
    let column = col()
        .w_full()
        .max_w(640.0)
        .gap(14.0)
        .child(row().w_full().child(spacer()).child(label(heading.to_owned(), 20.0, 600.0, t.text)).child(spacer()))
        .child(card)
        .child(under);
    col().key("compose").w_full().h_full().center().padding(24.0).child(column)
}

pub fn inspector(s: &State, _cx: &mut Cx<State>, t: &Tokens, k: &Kit, _layer: &mut Vec<El>) -> Option<El> {
    let o = s.sessions.open.as_ref()?;
    if o.deleted {
        return None;
    }
    let Some(d) = &o.detail else {
        return Some(col().key("session-inspector").w_full().h_full().center().child(note("Loading the conversation.", t)));
    };
    let f = &d.feature;
    let stage = match (f.status, f.current_stage_id.as_deref()) {
        (FeatureStatus::Done, _) => "Completed".to_owned(),
        (_, None) if f.standalone => "Outside the pipeline".to_owned(),
        (_, None) => "Backlog".to_owned(),
        (_, Some(id)) => crate::data::home_lanes(s, o.machine.as_deref()).iter().find(|l| l.kind == LaneKind::Stage(id.to_owned())).map_or_else(String::new, |l| l.name.clone()),
    };
    let agent = o.latest_agent().map(|a| (a.name.clone(), a.model.clone()));
    // Judge runs are left out, as the session list counts them.
    let runs: Vec<_> = d.runs.iter().filter(|r| r.role.as_deref() != Some("judge")).collect();
    let costs: Vec<f64> = runs.iter().filter_map(|r| r.cost_usd).collect();
    let cost = if costs.is_empty() { "Not reported".to_owned() } else { format!("${:.2}", costs.iter().sum::<f64>()) };
    let tokens = o.tokens + o.live_tokens;
    let tokens = if tokens == 0 { "Not reported".to_owned() } else { token_count(tokens) };
    let mut head = row().gap(8.0).child(chip(o, t)).child(spacer());
    // A card on another machine is not on this Mac's board.
    if o.machine.is_none() {
        let id = f.id.clone();
        let open_card = Button::new("Open card")
            .variant(ButtonVariant::Neutral)
            .on_press(move |s: &mut State| {
                pages::show(s, Screen::Board);
                data::select_card(s, &id);
            })
            .build(k)
            .key("session-open-card");
        head = head.child(open_card);
    }
    let head = crate::theme::pane_head(head);
    let field = |name: &str, value: El| row().w_full().gap(12.0).items_start().child(label(name.to_owned(), 12.0, 400.0, t.faint).w(72.0)).child(value.grow(1.0).shrink());
    let text = |v: String| label(v, 12.5, 400.0, t.text).wrap();
    let figure = |key: &str, v: String| crate::screens::parts::rolling(key, v, rune::TextStyle::new(12.5, 400.0), t.text, t);
    let mut facts = col().key("session-facts").w_full().gap(10.0);
    if let Some(m) = o.machine.as_deref() {
        facts = facts.child(field("Machine", text(s.machines.name(m).to_owned())));
    }
    // Another machine's stages are not this Mac's lanes.
    if o.machine.is_none() || f.standalone {
        facts = facts.child(field("Stage", text(stage)));
    }
    if let Some((name, model)) = agent {
        facts = facts.child(field("Agent", col().gap(2.0).child(text(name)).child(mono(model, 11.5, t.faint).wrap())));
    }
    if let Some(branch) = &f.branch_name {
        facts = facts.child(field("Branch", mono(branch.clone(), 11.5, t.dim).wrap().selectable(true)));
    }
    facts = facts
        .child(field("Runs", figure("session-runs", runs.len().to_string())))
        .child(field("Cost", figure("session-cost", cost)))
        .child(field("Tokens", figure("session-tokens", tokens)));
    let mut files = col().key("session-files").w_full().gap(2.0).child(label("Files changed", 11.0, 500.0, t.faint).pb(4.0));
    match &o.changes {
        None => files = files.child(note("Loading the changes.", t)),
        Some(c) if changes::is_empty(c) => files = files.child(label("No changes yet.", 12.5, 400.0, t.faint)),
        Some(c) => files = files.child(changes::files(c, t, show_file)),
    }
    let mut body = col().w_full().gap(18.0).child(facts);
    if let Some(prs) = pull_requests(o, &d.pull_requests, t, k) {
        body = body.child(prs);
    }
    let body = body.child(files);
    Some(col().key("session-inspector").w_full().h_full().px(16.0).pb(16.0).gap(4.0).child(head).child(body).scroll(ScrollSpec { stick_bottom: false }))
}

/// The conversation's pull requests, and Create PR when nothing publishes its
/// branch for it.
fn pull_requests(o: &Open, prs: &[PullRequest], t: &Tokens, k: &Kit) -> Option<El> {
    let offer = o.offers_publish();
    if !offer && prs.is_empty() {
        return None;
    }
    let mut p = col().key("session-pull-requests").w_full().gap(8.0).child(label("Pull requests", 11.0, 500.0, t.faint));
    for (n, pr) in prs.iter().enumerate() {
        let url = pr.url.clone();
        let open = Button::new(format!("#{}", pr.number))
            .variant(ButtonVariant::Ghost)
            .help(format!("Open pull request #{} in {} on GitHub", pr.number, pr.name))
            .on_press_tx(move |s: &mut State, tx: &mut Tx| {
                if let Err(e) = tx.open_url(&url) {
                    s.toast(e.to_string());
                }
            })
            .build(k)
            .key(format!("session-pr-{n}"));
        p = p.child(row().w_full().gap(8.0).center_y().child(label(pr.name.clone(), 12.5, 500.0, t.text).truncate().shrink()).child(spacer()).child(open));
    }
    if offer {
        let refusal = o.publish_refusal();
        let name = match (o.publishing, prs.is_empty()) {
            (true, _) => "Creating…",
            (false, true) => "Create PR",
            (false, false) => "Update PR",
        };
        let mut b = Button::new(name).variant(ButtonVariant::Neutral).disabled(o.publishing || refusal.is_some()).on_press(super::publish);
        b = match refusal {
            Some(r) => b.help(r),
            None if prs.is_empty() => b.help("Push this branch and open a pull request on GitHub"),
            None => b.help("Push the newest commits to the pull request"),
        };
        p = p.child(row().w_full().child(b.build(k).key("session-create-pr")));
        if let Some(r) = refusal.filter(|_| prs.is_empty()) {
            p = p.child(label(r, 12.0, 400.0, t.faint).wrap().key("session-publish-refusal"));
        }
    }
    for (i, (text, failed)) in o.notes.iter().enumerate() {
        p = p.child(label(text.clone(), 12.0, 400.0, if *failed { t.failed } else { t.dim }).wrap().selectable(true).key(format!("session-publish-note-{i}")));
    }
    Some(p)
}

fn show_file(s: &mut State, path: &str, tx: &mut Tx) {
    let p = &mut super::page!(s);
    if let Some(o) = p.open.as_mut().filter(|o| o.has_diff()) {
        o.pane = Pane::Changes;
        if let Some(i) = p.diff.file_index(path) {
            p.diff.scroll_to_file(i, tx);
        }
    }
}

pub fn toolbar(s: &State, _cx: &mut Cx<State>, t: &Tokens, _k: &Kit) -> Option<El> {
    s.project.as_ref()?;
    let p = &s.sessions;
    if p.compose.is_some() || p.alone() {
        return None;
    }
    let open: fn(&mut State, &mut Tx) = |s, _| super::compose(s);
    Some(icons::key(&icons::PLUS, "New session", metal::KEY, t, Some(open)).key("new-session"))
}
