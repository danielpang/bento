use crate::view::Home;
use bento_client::{FeatureStatus, ProjectSession, RunStatus};
use rune::{Cx, El, Key, PointerPress, PopupItem, PopupMenu, ScrollSpec, TextEdit, Tx, col, el, row, spacer};
use rune_kit::diff::DiffView;
use rune_kit::{IconButtonVariant, Button, ButtonVariant, Kit, SegmentedControl, Select, TextArea, TextInput};

use super::{Archive, Compose, HARNESSES, List, Open, Pane, StopDoes, ago, initials, now_unix, run_words, token_count};
use crate::attach::Target;
use crate::browser_use::Place;
use crate::icons;
use crate::data;
use crate::metal::{self, orb};
use crate::model::LaneKind;
use crate::pages;
use crate::screens::drawer::changes;
use crate::screens::inspector::{block, user};
use crate::screens::message::Days;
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

const SESSION_AGENTS: crate::agent_command::Field =
    crate::agent_command::Field { shown: |s| super::showing(s).open.is_some(), edit: |s| &mut open_mut(s).composer, menu: |s| &mut open_mut(s).agents };

const COMPOSE_AGENTS: crate::agent_command::Field =
    crate::agent_command::Field { shown: |s| super::showing(s).compose.is_some(), edit: |s| &mut compose_mut(s).prompt, menu: |s| &mut compose_mut(s).agents };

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
    // The browser is the third panel, so the conversation beside it takes the list's room.
    let narrow = s.narrow() || s.covered();
    let pane = match (&p.compose, &p.open) {
        (Some(c), _) => Some(composer(s, c, alone && p.archive.is_none(), "What should the agent do?", t, k, layer)),
        (None, Some(o)) => Some(session(s, o, t, k, layer)),
        _ => None,
    };
    if let Some(a) = &p.archive {
        return match pane {
            Some(pane) if narrow => pane,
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
        (List::Ready(_), Some(pane)) if alone || narrow => pane,
        (List::Ready(rows), None) if rows.is_empty() => centered("sessions", note("Loading sessions.", t)),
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

fn list(s: &State, rows: &[ProjectSession], t: &Tokens) -> El {
    let now = now_unix();
    let open = s.sessions.open.as_ref().map(|o| o.feature.as_str());
    let items = rows.iter().fold(col().key("session-list").w_full().gap(2.0).px(8.0).pt(10.0).pb(12.0), |c, r| c.child(list_row(r, held(s, r), open, false, now, t, None)));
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
    let open = s.sessions.open.as_ref().map(|o| o.feature.as_str());
    let mut items = col().key("archive-list").w_full().gap(2.0).px(8.0).pb(12.0);
    items = match &a.list {
        List::Loading => items.child(note("Loading archived sessions.", t).px(10.0)),
        List::Failed(e) => items.child(label(e.clone(), 12.5, 400.0, t.failed).wrap().selectable(true).px(10.0)),
        List::Ready(rows) if rows.is_empty() => {
            let empty = if a.query.text.trim().is_empty() { "No archived sessions." } else { "No archived sessions match." };
            items.child(note(empty, t).px(10.0).key("archive-empty"))
        }
        List::Ready(rows) => rows.iter().fold(items, |c, r| c.child(list_row(r, held(s, r), open, true, now, t, Some(k)))),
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

/// Its agent finished a turn and waits for a message. The open conversation hears each turn
/// itself; the board says it for the rest.
fn held(s: &State, r: &ProjectSession) -> bool {
    let run = &r.latest_run;
    if !run.status.is_active() {
        return false;
    }
    let open = s.sessions.open.as_ref().filter(|o| o.latest_run().is_some_and(|latest| latest.id == run.id));
    open.map_or_else(|| s.card(&r.feature_id).is_some_and(|c| c.held), Open::held)
}

/// `restore` draws the Restore button, for a row in the Archived view.
fn list_row(r: &ProjectSession, held: bool, open: Option<&str>, archived: bool, now: i64, t: &Tokens, restore: Option<&Kit>) -> El {
    let run = &r.latest_run;
    let agent = run.agent_name.clone().unwrap_or_else(|| "agent".into());
    let cli = run.agent_cli.as_deref();
    let who = cli.map_or(agent.clone(), |c| harness_name(c).to_owned());
    let selected = open == Some(r.feature_id.as_str());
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
    let top = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(label(r.title.clone(), 13.0, 500.0, t.text).truncate().grow(1.0).shrink())
        .child(label(time, 11.5, 400.0, t.faint));
    let sub = row()
        .w_full()
        .gap(6.0)
        .center_y()
        .child(match run.status {
            _ if held => dot(t.idle),
            status if status.is_active() => orb(metal::CHROME, 1.0, 9.0),
            status => dot(dot_color(status, t)),
        })
        .child(label(format!("{who} {}", if held { "waiting" } else { run_words(run.status) }), 11.5, 400.0, t.dim).truncate().shrink())
        .child(spacer())
        .child(tail.help("This conversation's agent runs. Judge runs are not counted, and runs that report no cost are missing from the total, so it is a floor, not a total."));
    let mut item = row()
        .key(format!("session-{}", r.feature_id))
        .w_full()
        .px(10.0)
        .py(9.0)
        .gap(10.0)
        .radius(8.0)
        .center_y()
        .role("button")
        .label(r.title.clone())
        .focusable(true).pressable(t)
        .on_press(move |s: &mut State| super::open_session(s, &id))
        .on_secondary_press(row_menu(r.feature_id.clone(), archived))
        .child(avatar(cli, &agent, t))
        .child(col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(top).child(sub));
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
    if !chat && let Some(d) = &o.detail {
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
    let mut pane = col().key("session").w_full().h_full().child(head);
    if chat && !o.deleted && let Some(prs) = pull_requests(o, false, t, k) {
        pane = pane.child(el().w_full().px(20.0).py(8.0).max_h(140.0).scroll(ScrollSpec { stick_bottom: false }).child(prs));
    }
    pane = pane.child(body);
    if o.detail.is_some() && !o.deleted && o.pane == Pane::Conversation {
        let agent = o.latest_agent().map_or("The agent".to_owned(), |a| a.name.clone());
        if let Some(q) = crate::pages::project::thread_questions(s, t, k).filter(|_| chat) {
            pane = pane.child(col().key("thread-questions").w_full().items_center().child(col().w_full().max_w(READING_W).px(24.0).pt(10.0).child(q)));
        }
        if let Some(q) = crate::screens::card::session_questions(&o.questions, &agent, t, k) {
            pane = pane.child(col().key("session-questions").w_full().items_center().child(col().w_full().max_w(READING_W).px(24.0).pt(10.0).child(q)));
        }
        if let Some(q) = crate::skills::suggestions(o, &agent, t, k) {
            pane = pane.child(col().w_full().items_center().child(col().w_full().max_w(READING_W).px(24.0).pt(10.0).child(q)));
        }
        pane = pane.child(composer_bar(s, o, agent_picker, t, k, layer));
    }
    pane
}

fn transcript(s: &State, o: &Open, t: &Tokens, k: &Kit) -> El {
    let tr = &o.transcript;
    let mut c = col().key("session-transcript").w_full().max_w(READING_W).gap(18.0).px(24.0).py(20.0).selection_group(true);
    let mut days = Days::new(tr.blocks.iter().chain(&tr.live).map(|b| &b.entries[..]));
    for (i, b) in tr.blocks.iter().enumerate() {
        c = c.child(block(b, i, &o.feature, Home::Session, &mut days, s, t, k));
    }
    if let Some(live) = &tr.live {
        let mut b = block(live, tr.blocks.len(), &o.feature, Home::Session, &mut days, s, t, k).key("block-live");
        if !tr.draft.is_empty() {
            b = b.child(crate::view::draft(&tr.draft, Home::Session, s, t, k));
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
        .children(tr.follow_after_send.then(|| crate::screens::drawer::conversation::follow_after_send("session-scroll", |s| {
            if let Some(o) = super::page!(s).open.as_mut() {
                o.transcript.follow_after_send = false;
            }
        })))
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
            .on_press(|s: &mut State, tx: &mut Tx| super::stop(s, tx.clock()))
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
        .on_change(|s: &mut State, _: &mut Tx| crate::agent_command::edited(s, SESSION_AGENTS))
        .on_key(|s: &mut State, ev: &rune::KeyEvent, _: &mut Tx| {
            if crate::agent_command::on_key(s, SESSION_AGENTS, ev) {
                return true;
            }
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
    let browser = crate::browser_use::control(s, Place::Session, "session-browser", o.busy, k, layer);
    let attach = row().gap(2.0).center_y().child(attach).children(browser);
    let chips = crate::attach::chips(s, Target::Session, "session", t, k);
    let field = crate::screens::parts::chat_box(attach, field, keys, chips, k, o.composer.focused || crate::attach::dropping(s, Target::Session)).key("session-composer");
    let field = crate::attach::drop_target(field, Target::Session, o.busy);
    crate::agent_command::popup(s, "session-agents", "session-composer", &o.composer.text, &o.agents, SESSION_AGENTS, t, k, layer);
    let thread = s.screen == Screen::Project;
    let named = crate::agent_command::agent_in(&o.composer.text, crate::agent_command::profiles(s));
    let mut c = col().w_full().max_w(READING_W).px(24.0).pb(16.0).pt(10.0).gap(8.0);
    if let Some(p) = named.filter(|_| !thread)
        && let Some(notice) = crate::agent_command::notice(s, o.latest_agent().map(|a| (a.cli.as_str(), a.model.as_str())), p, t, k)
    {
        c = c.child(notice);
    }
    c = c.child(field);
    let line = match named {
        Some(p) => Some(crate::agent_command::line(p, if thread { "Starts a thread on" } else { "Hands this conversation to" }, t)),
        None => agent.or_else(|| agent_line(o, t)),
    };
    if let Some(line) = line {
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
        .on_change(|s: &mut State, _: &mut Tx| crate::agent_command::edited(s, COMPOSE_AGENTS))
        .on_key(|s: &mut State, ev: &rune::KeyEvent, _: &mut Tx| crate::agent_command::on_key(s, COMPOSE_AGENTS, ev))
        .on_submit(start)
        .build(k)
        .key("compose-message");
    let named = crate::agent_command::agent_in(&c.prompt.text, crate::agent_command::profiles(s));
    crate::agent_command::popup(s, "compose-agents", "compose-message", &c.prompt.text, &c.agents, COMPOSE_AGENTS, t, k, layer);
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
        |s: &mut State, v: &str, _: &mut Tx| {
            let c = compose_mut(s);
            c.model = TextEdit::new(v);
            c.picked = true;
        },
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
        .children(crate::browser_use::control(s, Place::Compose, "compose-browser", c.busy, k, layer));
    // In a workstream the pickers still choose the coordinator; the named agent gets a thread.
    let pickers = |tools: El| tools.child(row().gap(4.0).center_y().child(tool_key("Harness")).child(harness)).child(row().gap(6.0).center_y().child(tool_key("Model")).child(model));
    tools = match named {
        Some(p) if s.screen == Screen::Project => pickers(tools).child(crate::agent_command::line(p, "Starts a thread on", t)),
        Some(p) => tools.child(crate::agent_command::line(p, "Starts a session with", t)),
        None => pickers(tools),
    };
    tools = tools.child(spacer());
    if !alone {
        tools = tools.child(
            icons::button(&icons::CLOSE, "Cancel").disabled(c.busy).on_press(|s: &mut State| super::page!(s).compose = None).build(k).key("compose-cancel"),
        );
    }
    let missing = crate::pages::settings::agent_form::missing_tool_note(s, named.map_or(c.cli, |p| p.cli.as_str()), "compose", not_installed, t, k);
    tools = tools.child(icons::send("Start session", t, (c.ready() && missing.is_none()).then_some(start)).key("compose-start"));
    let edge = if crate::attach::dropping(s, Target::Compose) { t.focus } else { t.line };
    let mut card = col().key("compose-card").w_full().padding(12.0).gap(10.0).radius(12.0).fill(t.panel).border(1.0, edge).child(prompt);
    if let Some(chips) = crate::attach::chips(s, Target::Compose, "compose", t, k) {
        card = card.child(chips.px(0.0).pt(0.0));
    }
    if let Some(note) = missing {
        card = card.child(note);
    }
    if let Some(e) = &c.error {
        card = card.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("compose-error"));
    }
    card = crate::attach::drop_target(card.child(tools), Target::Compose, c.busy);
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
        (_, Some(id)) => s.lanes.iter().find(|l| l.kind == LaneKind::Stage(id.to_owned())).map_or_else(String::new, |l| l.name.clone()),
    };
    let agent = o.latest_agent().map(|a| (a.name.clone(), a.model.clone()));
    // Judge runs are left out, as the session list counts them.
    let runs: Vec<_> = d.runs.iter().filter(|r| r.role.as_deref() != Some("judge")).collect();
    let costs: Vec<f64> = runs.iter().filter_map(|r| r.cost_usd).collect();
    let cost = if costs.is_empty() { "Not reported".to_owned() } else { format!("${:.2}", costs.iter().sum::<f64>()) };
    let tokens = o.tokens + o.live_tokens;
    let tokens = if tokens == 0 { "Not reported".to_owned() } else { token_count(tokens) };
    let id = f.id.clone();
    let open_card = Button::new("Open card")
        .variant(ButtonVariant::Neutral)
        .on_press(move |s: &mut State| {
            pages::show(s, Screen::Board);
            data::select_card(s, &id);
        })
        .build(k)
        .key("session-open-card");
    let head = crate::theme::pane_head(row().gap(8.0).child(chip(o, t)).child(spacer()).child(open_card));
    let field = |name: &str, value: El| row().w_full().gap(12.0).items_start().child(label(name.to_owned(), 12.0, 400.0, t.faint).w(72.0)).child(value.grow(1.0).shrink());
    let text = |v: String| label(v, 12.5, 400.0, t.text).wrap();
    let figure = |key: &str, v: String| crate::screens::parts::rolling(key, v, rune::TextStyle::new(12.5, 400.0), t.text, t);
    let mut facts = col().key("session-facts").w_full().gap(10.0);
    facts = facts.child(field("Stage", text(stage)));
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
    if let Some(prs) = pull_requests(o, true, t, k) {
        body = body.child(prs);
    }
    if let Some(list) = o.artifacts.as_deref().filter(|l| !l.is_empty()) {
        body = body.child(artifacts(&f.id, list, t));
    }
    let body = body.child(files);
    Some(col().key("session-inspector").w_full().h_full().px(16.0).pb(16.0).gap(4.0).child(head).child(body).scroll(ScrollSpec { stick_bottom: false }))
}

/// What the conversation's agents saved: images open over the window, the rest where they read best.
fn artifacts(feature: &str, list: &[bento_client::RunArtifact], t: &Tokens) -> El {
    let shown = crate::screens::drawer::artifacts::newest(list);
    let mut c = col().key("session-artifacts").w_full().gap(2.0).child(label("Artifacts", 11.0, 500.0, t.faint).pb(4.0));
    for a in shown {
        let (feature, artifact) = (feature.to_owned(), a.clone());
        c = c.child(crate::screens::drawer::artifacts::artifact_row(a, t, move |s: &mut State, tx: &mut Tx| crate::media::show_artifact(s, &feature, &artifact, tx)));
    }
    c
}

/// The conversation's pull requests, and Create PR when nothing publishes its
/// branch for it.
fn pull_requests(o: &Open, publish: bool, t: &Tokens, k: &Kit) -> Option<El> {
    let d = o.detail.as_ref()?;
    let offer = publish && o.offers_publish();
    let current = &d.pull_requests;
    let mut urls = std::collections::HashSet::new();
    let prs: Vec<_> = current.iter().map(|pr| (&pr.name, pr.number, &pr.url))
        .chain(d.pull_request_history.iter().map(|pr| (&pr.name, pr.number, &pr.url)))
        .filter(|(_, _, url)| urls.insert(*url))
        .collect();
    if !offer && prs.is_empty() {
        return None;
    }
    let refusal = if offer { o.publish_refusal() } else { None };
    let mut publish_button = offer.then(|| {
        let name = match (o.publishing, !o.updates_pr()) {
            (true, _) => "Creating…",
            (false, true) => "Create PR",
            (false, false) => "Update PR",
        };
        let refusal = refusal.or(o.publishing.then_some("The pull request is on its way."));
        let help = if !o.updates_pr() {
            "Push this branch and open a pull request on GitHub"
        } else {
            "Push the newest commits to the pull request"
        };
        let b = Button::new(name).variant(ButtonVariant::Neutral).on_press(super::publish);
        crate::screens::card::pulls::explained(b, refusal, help).build(k).key("session-create-pr")
    });
    let mut p = col().key("session-pull-requests").w_full().gap(8.0).child(label("Pull requests", 11.0, 500.0, t.faint));
    for (n, (name, number, url)) in prs.into_iter().enumerate() {
        let (merged, closed) = (o.pr_merged(url), o.pr_is(url, "closed"));
        let url = url.clone();
        let open = Button::new(format!("#{number}"))
            .variant(ButtonVariant::Ghost)
            .help(format!("Open pull request #{number} in {name} on GitHub"))
            .on_press(move |s: &mut State, tx: &mut Tx| {
                crate::browser::open_link(s, tx, &url);
            })
            .build(k)
            .key(format!("session-pr-{n}"));
        let mut line = row().w_full().gap(8.0).center_y().child(label(name.clone(), 12.5, 500.0, t.text).truncate().shrink());
        if closed {
            line = line.child(crate::screens::card::pulls::chip("Closed", t.faint, t));
        }
        line = line.child(spacer());
        if n == 0 && !current.is_empty() && let Some(button) = publish_button.take() {
            line = line.child(button);
        }
        if merged {
            line = line.child(icons::merged(t));
        }
        p = p.child(line.child(open));
    }
    if let Some(button) = publish_button {
        p = p.child(row().w_full().child(button));
        if let Some(r) = refusal {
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
