//! Tear models of the app's state, served to `tear test --host` (see `scripts/tear.sh`).
//! Each drives the real reducers with the messages a server sends, in an order tear picks.

use bento_client::{AgentDelta, AgentEvent, Client, Conversation, EventsPage, FeatureDetail, MessageRole, RunUpdate};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tear_host::{Choice, Failure, Host, HostCtx, Hosts, Sent, Test, TestInfo, World, expect_eq, serve_tests};

use crate::data::{self, Msg};
use crate::screens::drawer;
use crate::state::{Desk, Phase, State, Transcript};

const CARD: &str = "f";
const RUN: &str = "r1";

/// A state with card `f` open and a client nothing answers, so every read the app starts is
/// answered by the model instead.
fn on_card() -> State {
    let mut s = State::new();
    s.phase = Phase::Ready;
    s.conn.client = Some(Client::new("http://127.0.0.1:1").expect("a client"));
    s.selected = Some(CARD.into());
    s.transcript = Transcript { feature: CARD.into(), ..Transcript::default() };
    drawer::selected(&mut s);
    s
}

fn detail(run_status: &str) -> FeatureDetail {
    serde_json::from_value(json!({
        "id": CARD, "projectId": "p", "title": "Card", "status": "active",
        "runs": [{"id": RUN, "featureId": CARD, "agentProfileId": "a", "status": run_status}],
    }))
    .expect("a card")
}

fn conversation(blocks: Value) -> Conversation {
    serde_json::from_value(json!({"blocks": blocks, "pending": []})).expect("a conversation")
}

/// Answers the card's newest conversation read.
fn answer_detail(s: &mut State, run_status: &str, blocks: Value) {
    let read = s.transcript.ask();
    data::apply(s, Msg::Detail { feature: CARD.into(), read, result: Ok((detail(run_status), conversation(blocks))) });
}

fn info(id: &str, description: &str, host: &str, max_steps: u32) -> TestInfo {
    TestInfo {
        id: id.to_owned(),
        description: Some(description.to_owned()),
        max_steps: Some(max_steps),
        bug: None,
        services: None,
        hosts: vec![host.to_owned()],
        concurrency: None,
        allow_pending: None,
        processes: None,
        cover: None,
    }
}

// The typing draft: what a live run's stream leaves under its last line.

#[derive(Clone, Debug, Serialize, Deserialize)]
enum StreamAction {
    /// A fragment, at the offset the server counts: UTF-16 units of this message streamed so far.
    Delta { text: String, offset: u64 },
    /// The finished assistant line, which the fragments were for.
    Message { text: String },
    /// The turn ended with no assistant line: an interrupt or a failure mid message.
    TurnEnded,
}

struct DraftHost;

impl Host for DraftHost {
    type App = State;
    type Action = StreamAction;
    type Reply = String;
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<State, Failure> {
        let mut s = on_card();
        answer_detail(&mut s, "running", json!([]));
        if s.conn.streaming_run() != Some(RUN) {
            return Err(Failure::assert("follows-the-run", "the open card's active run is not streamed"));
        }
        Ok(s)
    }

    fn act(&self, s: &mut State, action: StreamAction, _ctx: &HostCtx) -> Result<String, Failure> {
        let update = match action {
            StreamAction::Delta { text, offset } => RunUpdate::Delta(AgentDelta { channel: "text".into(), text, offset }),
            StreamAction::Message { text } => {
                RunUpdate::Event { seq: 0, event: AgentEvent::Message { role: MessageRole::Assistant, text }, recorded_at: None }
            }
            StreamAction::TurnEnded => RunUpdate::Event {
                seq: 0,
                event: AgentEvent::Result {
                    ok: false,
                    session_id: None,
                    cost_usd: None,
                    input_tokens: None,
                    output_tokens: None,
                    num_turns: None,
                    error: Some("interrupted".into()),
                    interrupted: true,
                },
                recorded_at: None,
            },
        };
        data::apply(s, Msg::RunStream { run: RUN.into(), update });
        Ok(shown_draft(s))
    }

    fn observe(&self, s: &State, _ctx: &HostCtx) -> Option<Value> {
        Some(json!({ "draft": shown_draft(s) }))
    }
}

/// The draft as the transcript draws it: under the live block only.
fn shown_draft(s: &State) -> String {
    if s.transcript.live.is_some() { s.transcript.draft.clone() } else { String::new() }
}

/// What the server has streamed of the message being written, which only the sender knows.
#[derive(Clone, Debug, Default, Serialize)]
struct Streamed {
    text: String,
}

struct DraftTest {
    id: &'static str,
    fragments: &'static [&'static str],
    turn_ends: bool,
}

impl Test for DraftTest {
    type State = Streamed;
    type Action = StreamAction;

    fn info(&self) -> TestInfo {
        info(self.id, "a live run's typing draft is the text streamed so far", "card", 8)
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("card", DraftHost)
    }

    fn state(&self) -> Streamed {
        Streamed::default()
    }

    fn choices(&self, w: &World<'_, Streamed>) -> Vec<Choice<StreamAction>> {
        let offset = w.state.text.encode_utf16().count() as u64;
        let mut out: Vec<Choice<StreamAction>> =
            self.fragments.iter().map(|f| Choice::exact(StreamAction::Delta { text: (*f).to_owned(), offset }).weight(2)).collect();
        out.push(Choice::exact(StreamAction::Message { text: w.state.text.clone() }));
        if self.turn_ends {
            out.push(Choice::exact(StreamAction::TurnEnded));
        }
        out
    }

    fn act(&self, w: &mut World<'_, Streamed>, action: StreamAction) -> Result<(), Failure> {
        match &action {
            StreamAction::Delta { text, .. } => w.state.text.push_str(text),
            StreamAction::Message { .. } | StreamAction::TurnEnded => w.state.text.clear(),
        }
        w.send("card", action);
        Ok(())
    }

    fn reply(&self, w: &mut World<'_, Streamed>, sent: &Sent, reply: Value) -> Result<(), Failure> {
        let name = match sent.decode::<StreamAction>() {
            Ok(StreamAction::TurnEnded) => "draft-gone-when-the-turn-ends",
            _ => "draft-is-what-was-streamed",
        };
        expect_eq!(name, reply, json!(w.state.text));
        Ok(())
    }
}

// Earlier lines of a finished run, paged in above its tail.

/// The run's whole transcript on the server: lines 1 to `LINES`, the conversation carrying the last `TAIL`.
const LINES: u64 = 6;
const TAIL: u64 = 2;

fn line(seq: u64) -> Value {
    json!({"type": "message", "role": "assistant", "text": format!("line {seq}")})
}

fn finished_run() -> Value {
    let first = LINES - TAIL + 1;
    json!([{
        "runId": RUN, "agentName": "Engineer", "status": "succeeded",
        "events": (first..=LINES).map(line).collect::<Vec<_>>(),
        "firstSeq": first, "earlier": first - 1,
    }])
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
enum PageAction {
    /// The person presses "Show earlier".
    ShowEarlier,
    /// The card's conversation is read again, as after any run, move or message.
    Reread,
    /// The oldest request for earlier lines still out is answered.
    Answer,
}

/// The app, and the requests for earlier lines it has out: each the seq it asked for lines before.
struct Paging {
    s: State,
    out: Vec<u64>,
}

struct PagingHost;

impl Host for PagingHost {
    type App = Paging;
    type Action = PageAction;
    type Reply = ();
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<Paging, Failure> {
        let mut s = on_card();
        answer_detail(&mut s, "succeeded", finished_run());
        Ok(Paging { s, out: Vec::new() })
    }

    fn act(&self, app: &mut Paging, action: PageAction, _ctx: &HostCtx) -> Result<(), Failure> {
        let Paging { s, out } = app;
        match action {
            PageAction::ShowEarlier => {
                let asked = |s: &State| s.review.pages.first().filter(|p| p.loading).and_then(|p| p.first_seq);
                let before = asked(s);
                drawer::load_earlier(s, 0);
                if before.is_none() && let Some(seq) = asked(s) {
                    out.push(seq);
                }
            }
            PageAction::Reread => answer_detail(s, "succeeded", finished_run()),
            PageAction::Answer => {
                if out.is_empty() {
                    return Ok(());
                }
                let before = out.remove(0);
                let events = (1..before).map(|seq| AgentEvent::from_value(line(seq))).collect();
                let page = EventsPage { events, recorded_at: Vec::new(), first_seq: Some(1), earlier: 0 };
                data::apply(s, Msg::Review(drawer::Msg::Earlier { feature: CARD.into(), run: RUN.into(), result: Ok(page) }));
            }
        }
        Ok(())
    }

    fn observe(&self, app: &Paging, _ctx: &HostCtx) -> Option<Value> {
        let lines: Vec<&str> = app
            .s
            .review
            .pages
            .iter()
            .flat_map(|p| &p.events)
            .filter_map(|e| match e {
                AgentEvent::Message { text, .. } => Some(text.as_str()),
                _ => None,
            })
            .collect();
        Some(json!({ "lines": lines, "out": app.out.len() }))
    }
}

struct PagingTest;

impl Test for PagingTest {
    type State = ();
    type Action = PageAction;

    fn info(&self) -> TestInfo {
        info("earlier-lines", "paging a finished run's earlier lines shows each line once", "drawer", 8)
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("drawer", PagingHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<PageAction>> {
        let mut out = vec![Choice::exact(PageAction::ShowEarlier).weight(2), Choice::exact(PageAction::Reread)];
        if w.snapshot("drawer").and_then(|s| s["out"].as_u64()).unwrap_or(0) > 0 {
            out.push(Choice::exact(PageAction::Answer).weight(2));
        }
        out
    }

    fn act(&self, w: &mut World<'_, ()>, action: PageAction) -> Result<(), Failure> {
        w.send("drawer", action);
        Ok(())
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        let Some(lines) = w.snapshot("drawer").and_then(|s| s["lines"].as_array()) else { return Ok(()) };
        let mut seen = std::collections::HashSet::new();
        for l in lines {
            if !seen.insert(l.as_str().unwrap_or_default()) {
                return Err(Failure::assert("each-line-shown-once", format!("{l} is in the run twice: {lines:?}")));
            }
        }
        Ok(())
    }
}

// The board card's composer: a message is sent to the card that was open when it was sent.

#[derive(Clone, Debug, Serialize, Deserialize)]
enum ComposeAction {
    /// The person writes a new message in the composer.
    Type,
    Send,
    /// The person opens a card.
    Open { card: String },
    /// The server takes the oldest message still on its way.
    Answer,
}

/// The app, the messages on their way (card, text) and the ones the server has taken.
struct Composing {
    s: State,
    typed: u32,
    out: Vec<(String, String)>,
    delivered: Vec<String>,
}

struct ComposerHost;

impl Host for ComposerHost {
    type App = Composing;
    type Action = ComposeAction;
    type Reply = ();
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<Composing, Failure> {
        Ok(Composing { s: on_card(), typed: 0, out: Vec::new(), delivered: Vec::new() })
    }

    fn act(&self, app: &mut Composing, action: ComposeAction, _ctx: &HostCtx) -> Result<(), Failure> {
        let Composing { s, typed, out, delivered } = app;
        match action {
            ComposeAction::Type => {
                *typed += 1;
                s.composer = rune::TextEdit::new(format!("message {typed}"));
            }
            ComposeAction::Send => {
                let was = s.transcript.sending;
                data::send_message(s);
                if !was && s.transcript.sending {
                    out.push((s.selected.clone().unwrap_or_default(), s.composer.text.trim().to_owned()));
                }
            }
            ComposeAction::Open { card } => data::select_card(s, &card),
            ComposeAction::Answer => {
                if out.is_empty() {
                    return Ok(());
                }
                let (feature, text) = out.remove(0);
                delivered.push(text.clone());
                let result = serde_json::from_value(json!({"queued": true})).map_err(|e| e.to_string());
                data::apply(s, Msg::Sent { feature, text, result });
            }
        }
        Ok(())
    }

    fn observe(&self, app: &Composing, _ctx: &HostCtx) -> Option<Value> {
        Some(json!({ "composer": app.s.composer.text.trim(), "card": app.s.selected, "out": app.out.len(), "delivered": app.delivered }))
    }
}

struct ComposerTest;

impl Test for ComposerTest {
    type State = ();
    type Action = ComposeAction;

    fn info(&self) -> TestInfo {
        info("card-composer", "a message the server took does not stay in the composer to be sent again", "board", 8)
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("board", ComposerHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<ComposeAction>> {
        let mut out = vec![
            Choice::exact(ComposeAction::Type),
            Choice::exact(ComposeAction::Send).weight(2),
            Choice::exact(ComposeAction::Open { card: CARD.into() }),
            Choice::exact(ComposeAction::Open { card: "g".into() }),
        ];
        if w.snapshot("board").and_then(|s| s["out"].as_u64()).unwrap_or(0) > 0 {
            out.push(Choice::exact(ComposeAction::Answer).weight(2));
        }
        out
    }

    fn act(&self, w: &mut World<'_, ()>, action: ComposeAction) -> Result<(), Failure> {
        w.send("board", action);
        Ok(())
    }

    fn check(&self, w: &World<'_, ()>) -> Result<(), Failure> {
        let Some(snap) = w.snapshot("board") else { return Ok(()) };
        let composer = &snap["composer"];
        if snap["delivered"].as_array().is_some_and(|d| d.contains(composer)) {
            let message = format!("{composer} was delivered and is still in the composer, on card {}", snap["card"]);
            return Err(Failure::assert("delivered-message-leaves-the-composer", message));
        }
        Ok(())
    }
}

// Windows: work started in one window answers in that window.

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
enum WindowAction {
    Open,
    Close { window: u32 },
    /// An input event in a window, which enters it.
    Focus { window: u32 },
    /// Work started from a window finishes and posts its answer, which says whose it is.
    Ask { window: u32 },
    Drain,
}

struct WindowsHost;

impl Host for WindowsHost {
    type App = State;
    type Action = WindowAction;
    type Reply = ();
    type Snap = Value;

    fn open(&self, _ctx: &HostCtx) -> Result<State, Failure> {
        let mut s = State::new();
        s.phase = Phase::Ready;
        Ok(s)
    }

    fn act(&self, s: &mut State, action: WindowAction, _ctx: &HostCtx) -> Result<(), Failure> {
        match action {
            WindowAction::Open => {
                s.add_window(Desk::new());
            }
            WindowAction::Close { window } => s.remove_window(window),
            WindowAction::Focus { window } => {
                s.enter(window);
            }
            WindowAction::Ask { window } => {
                if s.enter(window) {
                    let bus = s.conn.bus.clone();
                    bus.send(Msg::Acted { feature: "x".into(), result: Err(format!("for window {window}")) });
                }
            }
            WindowAction::Drain => {
                let before = s.window();
                data::drain(s);
                if s.window() != before {
                    return Err(Failure::assert("drain-keeps-the-window", format!("window {before} was current, now {}", s.window())));
                }
            }
        }
        let mut wrong = None;
        s.each_window(|s| {
            let mine = format!("for window {}", s.window());
            if let Some(t) = s.toasts.iter().find(|t| t.text != mine) {
                wrong = Some(format!("window {} shows the answer {:?}", s.window(), t.text));
            }
        });
        wrong.map_or(Ok(()), |message| Err(Failure::assert("answer-goes-to-the-window-that-asked", message)))
    }

    fn observe(&self, s: &State, _ctx: &HostCtx) -> Option<Value> {
        Some(json!({ "windows": s.windows(), "current": s.window() }))
    }
}

struct WindowsTest;

impl Test for WindowsTest {
    type State = ();
    type Action = WindowAction;

    fn info(&self) -> TestInfo {
        info("windows", "an answer lands in the window whose work it was, and nowhere once that window closed", "app", 12)
    }

    fn hosts(&self) -> Hosts {
        Hosts::new().host("app", WindowsHost)
    }

    fn state(&self) {}

    fn choices(&self, w: &World<'_, ()>) -> Vec<Choice<WindowAction>> {
        let windows: Vec<u32> = w.snapshot("app").and_then(|s| serde_json::from_value(s["windows"].clone()).ok()).unwrap_or_else(|| vec![0]);
        let mut out = vec![Choice::exact(WindowAction::Drain).weight(2)];
        if windows.len() < 3 {
            out.push(Choice::exact(WindowAction::Open));
        }
        for window in windows {
            out.push(Choice::exact(WindowAction::Focus { window }));
            out.push(Choice::exact(WindowAction::Ask { window }).weight(2));
            if window != 0 {
                out.push(Choice::exact(WindowAction::Close { window }));
            }
        }
        out
    }

    fn act(&self, w: &mut World<'_, ()>, action: WindowAction) -> Result<(), Failure> {
        w.send("app", action);
        Ok(())
    }
}

pub fn serve() {
    let tests: Vec<Box<dyn tear_host::ErasedTest>> = vec![
        Box::new(DraftTest { id: "draft-ascii", fragments: &["a", "b ", "c"], turn_ends: false }),
        Box::new(DraftTest { id: "draft-unicode", fragments: &["a", "é", "😀"], turn_ends: false }),
        Box::new(DraftTest { id: "draft-turn-ends", fragments: &["a", "b"], turn_ends: true }),
        Box::new(PagingTest),
        Box::new(ComposerTest),
        Box::new(WindowsTest),
    ];
    if let Err(err) = serve_tests(tests) {
        eprintln!("bento tear models: {err}");
        std::process::exit(1);
    }
}
