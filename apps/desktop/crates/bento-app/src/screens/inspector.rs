//! The inspector: the selected card, what can be done with it, and its review tabs.

use crate::view::Home;
use bento_client::RunStatus;
use rune::{El, Tx, col, row, spacer};
use rune_kit::{Kit, TextArea};

use crate::data;
use crate::icons;
use crate::metal::orb;
use crate::model::{Entry, Status, tools_line};
use crate::screens::card;
use crate::screens::drawer::{self, Tab};
use crate::screens::message::{self, Days};
use crate::screens::parts::{metal_of, pill, status_color, tool_summary};
use crate::state::{Block, State};
use crate::theme::{Tokens, Touch, label, linked_label, mix, pane_head, prose};

pub fn inspector(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    pane(s, t, k, Some(layer), Surface::Board)
}

/// A project's thread in place of the thread list: the card drawer without the board's lane
/// actions, since a thread has no stage, and with a way back to the list.
pub fn thread(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    pane(s, t, k, Some(layer), Surface::WorkstreamThread)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Surface {
    Board,
    WorkstreamThread,
}

fn pane(s: &State, t: &Tokens, k: &Kit, mut layer: Option<&mut Vec<El>>, surface: Surface) -> El {
    let Some(c) = s.selected.as_deref().and_then(|id| s.card(id)) else {
        return col().key("inspector").w_full().h_full().center().child(label("Select a card", 13.0, 400.0, t.faint));
    };
    // The open drawer hears each turn; the board's word stands in until its detail loads.
    let open = s.card.detail.as_ref().is_some_and(|d| d.feature.id == c.id);
    let held = c.status == Status::Running && if open { s.card.held() } else { c.held };
    let (material, flow) = if held { metal_of(Status::Idle) } else { metal_of(c.status) };
    // On the board the lane picker below names the lane.
    let lane = if surface == Surface::WorkstreamThread { s.lane_of(&c.id).map(|l| l.name.clone()).unwrap_or_default() } else { String::new() };
    let asks = s.card.asks(c);
    let word = if held && !asks { HELD } else { crate::screens::board::pill_word(c.status, c.run_status.is_some(), asks) };
    let place = row().gap(8.0).center_y().child(pill(
        word,
        status_color(if asks { crate::model::Status::Gated } else { c.status }, t),
        t,
    ));
    let mut title = row().gap(10.0).center_y();
    if surface == Surface::WorkstreamThread {
        title = title.child(icons::button(&icons::BACK, "Back to threads").on_press(crate::pages::project::close_thread).build(k).key("thread-back"));
    }
    title = title.child(orb(material, flow, 18.0)).child(label(c.title.clone(), 14.0, 600.0, t.text).wrap().selectable(true).shrink());
    if surface == Surface::Board {
        title = title.child(spacer()).child(icons::button(&icons::CLOSE, "Close").on_press(|s: &mut State| s.selected = None).build(k).key("drawer-close"));
    }
    let mut head = col().key("inspector-head").w_full().gap(10.0).child(place.child(label(lane, 11.5, 400.0, t.faint)));
    if !c.description.trim().is_empty() {
        head = head.child(description(&c.id, &c.description, s.card.description_open.as_deref() == Some(c.id.as_str()), t));
    }
    if !c.note.is_empty() && c.status != Status::Running {
        head = head.child(label(c.note.clone(), 12.5, 400.0, t.dim).wrap());
    }
    if let Some(layer) = layer.as_deref_mut()
        && surface == Surface::Board
    {
        head = head.child(card::actions(s, c, k, layer));
    }
    let conversation = s.review.of(&c.id).is_none_or(|r| r.tab == Tab::Conversation);
    let mut pane = col()
        .key("inspector")
        .w_full()
        .h_full()
        .px(16.0)
        .pb(16.0)
        .gap(14.0)
        .child(col().w_full().child(pane_head(title)).child(head))
        .child(card::panels(s, t, k))
        .child(drawer::tabs(s, &c.id, t))
        .child(drawer::body(s, &c.id, surface == Surface::WorkstreamThread, t, k));
    if conversation {
        let mut scratch = Vec::new();
        pane = pane.child(composer(s, t, k, layer.unwrap_or(&mut scratch)));
    }
    pane
}

/// A held agent's state, in the thread list's words.
pub const HELD: &str = "Waiting for a message";

/// Lines of a description shown before it is opened.
const DESCRIPTION_LINES: usize = 3;

/// Whether a description runs past its first lines at the drawer's width. A guess from its
/// length, since layout is not known here: about sixty characters fill a line.
fn long_description(text: &str) -> bool {
    let lines: usize = text.trim().lines().map(|l| l.chars().count().div_ceil(60).max(1)).sum();
    lines > DESCRIPTION_LINES
}

/// A card's description: its first lines, and a disclosure for the rest.
fn description(id: &str, text: &str, open: bool, t: &Tokens) -> El {
    let body = linked_label(text.trim().to_owned(), 12.5, 400.0, t.dim, t).wrap().selectable(true).key("description");
    if !long_description(text) {
        return body;
    }
    let id = id.to_owned();
    let toggle = row()
        .key("description-toggle")
        .gap(4.0)
        .py(2.0)
        .center_y()
        .role("button")
        .label(if open { "Show less of the description" } else { "Show the whole description" })
        .focusable(true)
        .pressable(t)
        .on_press(move |s: &mut State| {
            let open = &mut s.card.description_open;
            *open = if open.as_deref() == Some(id.as_str()) { None } else { Some(id.clone()) };
        })
        .child(label(if open { "Show less" } else { "Show more" }, 11.5, 500.0, t.faint))
        .child(icons::chevron(open, 9.0, t.faint).rotate(if open { -std::f32::consts::FRAC_PI_2 } else { std::f32::consts::FRAC_PI_2 }));
    let body = if open { body } else { body.max_lines(DESCRIPTION_LINES) };
    col().key("description-box").w_full().gap(4.0).items_start().child(body).child(toggle)
}

/// One transcript line, the same on every page that shows a conversation.
pub(crate) fn entry(e: &Entry, n: &str, home: Home, s: &State, t: &Tokens, k: &Kit) -> El {
    match e {
        Entry::User(text, said) => {
            let key = format!("user-{n}");
            let report = text.strip_prefix(THREAD_REPORT);
            let words = report.unwrap_or_else(|| crate::media::split_attached(text).0);
            let drawn = report.map_or_else(|| user(text, &key, t, k), |report| thread_report(report, &key, s, t, k));
            message::with_actions(drawn, true, words, *said, &key, None, s, t, k)
        }
        Entry::Media(files) => crate::media::strip(s, files, &format!("media-{n}"), t),
        Entry::Agent(text, said) => {
            let key = format!("agent-{n}");
            let more = crate::view::offers_view(text, home, s).then(|| message::show_as_view(home, &key, k));
            message::with_actions(col().key(key.clone()).w_full().child(crate::view::prose(text, home, s, t, k).w_full()), false, text, *said, &key, more, s, t, k)
        }
        Entry::System(text) => linked_label(text.clone(), 11.5, 400.0, t.faint, t).wrap_anywhere().selectable(true).selection_color(k.selection()).key(format!("system-{n}")),
        Entry::Tools(calls) => tool_summary(calls.len(), tools_line(calls), t, k).key(format!("tools-{n}")),
        Entry::Failed(text) => linked_label(text.clone(), 12.0, 450.0, t.failed, t).wrap_anywhere().selectable(true).selection_color(k.selection()).key(format!("failed-{n}")),
        Entry::Step(words) => crate::screens::parts::live_label(words.clone(), 12.0, 400.0, t).key(format!("step-{n}")),
        Entry::ThreadTodos(_) => rune::el(),
    }
}

/// How the server opens what a project's threads report to its coordinator (`tellCoordinator`).
/// Whether a user line is Bento's report of a workstream's threads, which no person wrote.
pub(crate) fn is_thread_report(text: &str) -> bool {
    text.starts_with(THREAD_REPORT)
}

const THREAD_REPORT: &str = "Report from Bento about your threads. No person wrote this.";

pub(crate) mod scenes {
    pub fn report(words: &str) -> String {
        format!("{}\n\n{words}", super::THREAD_REPORT)
    }
}

/// Bento's report of a workstream's threads. No person wrote it, so it is not drawn as one of
/// their messages. A thread's words may hold a view, which is drawn and not answered from here.
fn thread_report(report: &str, key: &str, s: &State, t: &Tokens, k: &Kit) -> El {
    let report = report.trim();
    col()
        .key(key)
        .w_full()
        .padding(10.0)
        .gap(6.0)
        .radius(8.0)
        .border(1.0, t.line)
        .child(label("From your threads", 11.0, 500.0, t.faint))
        .child(crate::view::document(crate::theme::prose_markdown(report), report, None, s, t, k).selection_group(false).w_full().opacity(0.8))
}

/// A person's message: on the right, in a bubble tinted with the brand, as the web console draws
/// it, so who said what reads at a glance down a long conversation. The agent's replies stay on
/// the left, full width.
pub(crate) fn user(text: &str, key: &str, t: &Tokens, k: &Kit) -> El {
    let (words, files) = crate::media::split_attached(text);
    let mut c = col().key(key).w_full().pl(48.0).gap(6.0).items_end();
    if !words.trim().is_empty() {
        c = c.child(
            col()
                .padding(10.0)
                .radius(8.0)
                .fill(mix(t.raised, t.brand, 0.08))
                .border(1.0, mix(t.line, t.brand, 0.28))
                .shrink()
                .min_w(0.0)
                // A person's tags are what they typed, not markup to drop.
                .child(crate::theme::prose_markdown(words).html_as_text(true).build(k).selection_group(false)),
        );
    }
    if !files.is_empty() {
        c = c.child(crate::media::sent_files(&files, &format!("{key}-files"), t));
    }
    c
}

pub(crate) fn block_head(b: &Block, t: &Tokens) -> El {
    let word = match b.status {
        RunStatus::Queued | RunStatus::Starting | RunStatus::Running => "running",
        RunStatus::Succeeded => "succeeded",
        RunStatus::Failed => "failed",
        RunStatus::Cancelled => "cancelled",
        RunStatus::Unknown => "",
    };
    row().gap(8.0).child(label(b.agent.clone(), 11.5, 600.0, t.dim)).child(label(word, 11.5, 400.0, t.faint))
}

/// A block's column under its header. A run that carries on the one before it
/// has no header.
pub(crate) fn headed(c: El, b: &Block, t: &Tokens) -> El {
    if b.continues { c } else { c.child(block_head(b, t)) }
}

/// A run's lines, its tool calls opening to their input and output. `scope` keeps one
/// conversation's open rows apart from another's.
pub(crate) fn block(b: &Block, i: usize, scope: &str, home: Home, days: &mut Days, s: &State, t: &Tokens, k: &Kit) -> El {
    let running = matches!(b.status, RunStatus::Queued | RunStatus::Starting | RunStatus::Running);
    let mut c = col().key(format!("block-{i}")).w_full().gap(10.0);
    if let Some(day) = days.opening(&b.entries, &format!("{scope}-{i}"), t) {
        c = c.child(day);
    }
    c = headed(c, b, t);
    for (n, e) in b.entries.iter().enumerate() {
        if let Some(day) = days.before(e, &format!("{scope}-{i}-{n}"), t) {
            c = c.child(day);
        }
        if let Some(started) = crate::pages::project::started_thread(s, &b.entries, n, t) {
            if let Some(el) = started {
                c = c.child(el.key(format!("started-{scope}-{i}-{n}")));
            }
            continue;
        }
        if matches!(e, Entry::ThreadTodos(_)) || (matches!(e, Entry::Step(_)) && !running) {
            continue;
        }
        c = c.child(match e {
            Entry::Tools(calls) => drawer::conversation::tools(calls, &format!("tools-{scope}-{i}-{n}"), running, s, t, k),
            other => entry(other, &n.to_string(), home, s, t, k),
        });
    }
    c
}

fn composer(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let send = |s: &mut State, _: &mut Tx| data::send_message(s);
    let empty = s.composer.text.trim().is_empty() && !crate::attach::has_files(s, crate::attach::Target::Card);
    let field = TextArea::new(&s.composer)
        .label("Send a message")
        .placeholder("Send a message…")
        .width(None)
        .auto_grow(1, 6)
        .on_edit(|s: &mut State| &mut s.composer)
        .on_submit(send)
        .plain()
        .build(k);
    let attach = crate::attach::control(s, crate::attach::Target::Card, "attach", s.transcript.sending, k, layer);
    let browser = crate::browser_use::control(s, crate::browser_use::Place::Card, "card-browser", s.transcript.sending, k, layer);
    let attach = row().gap(2.0).center_y().child(attach).children(browser);
    let chips = crate::attach::chips(s, crate::attach::Target::Card, "composer", t, k);
    let keys = icons::send("Send", t, (!empty).then_some(send)).key("send");
    let field = crate::screens::parts::chat_box(attach, field, keys, chips, k, s.composer.focused || crate::attach::dropping(s, crate::attach::Target::Card)).key("composer");
    let field = crate::attach::drop_target(field, crate::attach::Target::Card, s.transcript.sending);
    col().key("composer-box").w_full().child(field)
}
