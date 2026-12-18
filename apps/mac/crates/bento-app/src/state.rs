use bento_client::RunStatus;
use rune::TextEdit;
use rune_kit::shell::PaneState;

use crate::data::Conn;
use crate::model::{Card, Entry, Lane};
use crate::pages::{analytics, artifacts, project, sessions, settings, swarms};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Screen {
    Board,
    /// The project's chat with its coordinator.
    Project,
    Sessions,
    Artifacts,
    Swarms,
    Analytics,
    Settings,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Phase {
    /// The server is starting; the sidecar's latest progress line.
    Booting(String),
    Failed(String),
    Ready,
}

#[derive(Clone, Debug)]
pub struct ProjectRow {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug)]
pub struct Block {
    pub agent: String,
    pub status: RunStatus,
    /// It carries on the run before it: drawn without a header of its own.
    pub continues: bool,
    pub entries: Vec<Entry>,
}

#[derive(Clone, Debug, Default)]
pub struct Transcript {
    pub feature: String,
    pub loading: bool,
    pub blocks: Vec<Block>,
    pub live: Option<Block>,
    /// What the agent is typing, until its message lands.
    pub draft: String,
    /// Messages queued behind a working agent.
    pub pending: Vec<String>,
    /// Sent from this window and not yet in a fetched conversation.
    pub sent: Vec<String>,
    /// A message is on its way to the server.
    pub sending: bool,
    /// The newest conversation read asked for; an answer to an older one is stale.
    pub asked: u64,
}

impl Transcript {
    /// Numbers a conversation read, so `current` can drop the answers it overtook.
    pub fn ask(&mut self) -> u64 {
        self.asked += 1;
        self.asked
    }

    pub fn current(&self, read: u64) -> bool {
        read == self.asked
    }

    /// The messages to draw as waiting: pending and sent, less any the live run has already
    /// written as a user line. A run that takes several messages writes them as one line.
    pub fn waiting(&self) -> Vec<&str> {
        let mut said: Vec<&str> = self
            .live
            .iter()
            .flat_map(|b| &b.entries)
            .filter_map(|e| match e {
                Entry::User(text) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        // The server joins the messages one run takes with a newline.
        let joined = |line: &str, wanted: &str| {
            let line = line.trim();
            line.starts_with(&format!("{wanted}\n")) || line.ends_with(&format!("\n{wanted}")) || line.contains(&format!("\n{wanted}\n"))
        };
        let mut out = Vec::new();
        for text in self.pending.iter().chain(&self.sent) {
            let wanted = text.trim();
            if let Some(i) = said.iter().position(|line| line.trim() == wanted) {
                said.remove(i);
            } else if !said.iter().any(|line| joined(line, wanted)) {
                out.push(text.as_str());
            }
        }
        out
    }
}

/// The New card chat: one message, whose first line names the card.
pub struct NewCard {
    pub message: TextEdit,
    pub busy: bool,
    pub error: Option<String>,
}

impl NewCard {
    pub fn new() -> NewCard {
        let mut message = TextEdit::new("");
        message.focused = true;
        NewCard { message, busy: false, error: None }
    }

    pub fn parts(&self) -> (String, String) {
        split_message(&self.message.text)
    }
}

/// A title longer than this is cut to its first sentence, or failing that, at a word.
pub const TITLE_MAX: usize = 80;

/// The first line is the title and the rest the description. A long first
/// line is cut to its first sentence. When that is still too long the title
/// is cut at a word and the description keeps the whole message.
pub fn split_message(text: &str) -> (String, String) {
    let text = text.trim();
    let (first, rest) = text.split_once('\n').map_or((text, ""), |(a, b)| (a.trim(), b.trim()));
    if first.chars().count() <= TITLE_MAX {
        return (first.to_owned(), rest.to_owned());
    }
    let sentence = first.char_indices().find_map(|(i, ch)| {
        let end = i + ch.len_utf8();
        let ends = matches!(ch, '.' | '!' | '?') && first[end..].starts_with(char::is_whitespace);
        ends.then(|| (&first[..end], first[end..].trim()))
    });
    if let Some((title, more)) = sentence.filter(|(title, _)| title.chars().count() <= TITLE_MAX) {
        let description = [more, rest].iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join("\n\n");
        return (title.to_owned(), description);
    }
    let mut cut = first.char_indices().nth(TITLE_MAX).map_or(first.len(), |(i, _)| i);
    if let Some(space) = first[..cut].rfind(char::is_whitespace) {
        cut = space;
    }
    (format!("{}…", first[..cut].trim_end()), text.to_owned())
}

pub struct Toast {
    pub id: u64,
    pub text: String,
    /// Clock seconds at which it goes; set on the first poll that sees it.
    pub until: Option<f64>,
}

pub struct State {
    pub screen: Screen,
    pub sidebar: PaneState,
    /// The board's card drawer. Every page but Sessions shares it.
    pub inspector: PaneState,
    /// The Sessions page's side pane, sized on its own: it holds less than a card drawer.
    pub session_inspector: PaneState,
    /// The window's width in points, from its last layout (0 before the first).
    pub window_w: f32,
    /// The person opened the sidebar while the window was narrow, which otherwise shows the rail.
    pub narrow_sidebar: bool,
    /// The board's visible width, from its last layout, to tell whether its lanes overflow.
    pub board_w: f32,
    pub phase: Phase,
    pub projects: Vec<ProjectRow>,
    pub project: Option<String>,
    pub picking_project: bool,
    pub creating_project: bool,
    /// The board for the open project has arrived at least once.
    pub loaded: bool,
    pub lanes: Vec<Lane>,
    /// This Mac's board as last read, which `lanes` merges with the machines'.
    pub local_board: Option<(bento_client::Board, Vec<bento_client::AgentProfile>)>,
    /// This Mac's lanes alone: what a card on this Mac can move to.
    pub local_lanes: Vec<crate::model::Lane>,
    pub selected: Option<String>,
    /// The machine the selected card lives on; None for this Mac.
    pub selected_machine: Option<String>,
    pub transcript: Transcript,
    pub new_card: Option<NewCard>,
    pub composer: TextEdit,
    /// Files waiting in each composer, and the plus's menu.
    pub attach: crate::attach::Attach,
    pub busy: bool,
    pub toasts: Vec<Toast>,
    next_toast: u64,
    /// Which example an empty composer shows (`suggestions.rs`).
    pub suggestion: usize,
    pub conn: Conn,
    pub sessions: sessions::PageState,
    pub chat: project::PageState,
    /// Counts the board stream's events, for a page that follows what the board does not show.
    pub board_tick: u64,
    pub artifacts: artifacts::PageState,
    pub swarms: swarms::PageState,
    pub analytics: analytics::PageState,
    pub settings: settings::PageState,
    pub card: crate::screens::card::CardState,
    pub review: crate::screens::drawer::Review,
    pub updates: crate::updates::Updates,
    pub onboarding: crate::screens::onboarding::Onboarding,
    /// The Send feedback dialog, while it is open.
    pub feedback: Option<crate::screens::feedback::Form>,
    /// The Move to machine sheet.
    pub moving: Option<crate::handoff::Sheet>,
    /// Other computers' Bento, with beta features on.
    pub machines: crate::machines::Machines,
}

impl State {
    /// The side pane the current page draws, so resizing one page's pane leaves the others alone.
    pub fn inspector_mut(&mut self) -> &mut PaneState {
        match self.screen {
            Screen::Project => crate::pages::project::side_pane_mut(self),
            Screen::Sessions => &mut self.session_inspector,
            _ => &mut self.inspector,
        }
    }

    /// Below this width the sidebar shows as its rail and the side pane at
    /// its narrowest (the window's minimum is 900).
    pub const NARROW_BELOW: f32 = 1180.0;

    pub fn narrow(&self) -> bool {
        self.window_w > 0.0 && self.window_w < Self::NARROW_BELOW
    }

    /// The sidebar shows its words: open, and in a narrow window only once the person asked.
    pub fn sidebar_shown(&self) -> bool {
        self.sidebar.is_open() && (!self.narrow() || self.narrow_sidebar)
    }

    pub fn show_sidebar(&mut self) {
        self.sidebar.set_open(true);
        self.narrow_sidebar = true;
    }

    /// ⌘B and the menu: hides the sidebar showing, shows the one hidden (or railed).
    pub fn toggle_sidebar(&mut self) {
        if !self.sidebar_shown() {
            self.show_sidebar();
        } else if self.narrow() {
            self.narrow_sidebar = false;
        } else {
            self.sidebar.set_open(false);
        }
    }

    pub fn new() -> State {
        State {
            screen: Screen::Board,
            sidebar: PaneState::new(232.0).range(180.0, 360.0),
            inspector: PaneState::new(480.0).range(320.0, 760.0),
            session_inspector: PaneState::new(360.0).range(280.0, 760.0),
            window_w: 0.0,
            narrow_sidebar: false,
            board_w: 0.0,
            phase: Phase::Booting("Starting Bento.".into()),
            projects: Vec::new(),
            project: None,
            picking_project: false,
            creating_project: false,
            loaded: false,
            lanes: Vec::new(),
            local_board: None,
            local_lanes: Vec::new(),
            selected: None,
            selected_machine: None,
            transcript: Transcript::default(),
            new_card: None,
            composer: TextEdit::new(""),
            attach: Default::default(),
            busy: false,
            toasts: Vec::new(),
            next_toast: 0,
            suggestion: 0,
            conn: Conn::default(),
            sessions: Default::default(),
            chat: Default::default(),
            board_tick: 0,
            artifacts: Default::default(),
            swarms: Default::default(),
            analytics: Default::default(),
            settings: Default::default(),
            card: Default::default(),
            review: Default::default(),
            updates: crate::updates::Updates::new(crate::sparkle::policy()),
            onboarding: Default::default(),
            feedback: None,
            moving: None,
            machines: Default::default(),
        }
    }

    pub fn card(&self, id: &str) -> Option<&Card> {
        self.lanes.iter().flat_map(|l| &l.cards).find(|c| c.id == id)
    }

    pub fn lane_of(&self, id: &str) -> Option<&Lane> {
        self.lanes.iter().find(|l| l.cards.iter().any(|c| c.id == id))
    }

    pub fn project_name(&self) -> Option<&str> {
        let id = self.project.as_deref()?;
        self.projects.iter().find(|p| p.id == id).map(|p| p.name.as_str())
    }

    pub fn toast(&mut self, text: impl Into<String>) {
        self.next_toast += 1;
        self.toasts.push(Toast { id: self.next_toast, text: text.into(), until: None });
        // Three at most; the oldest goes first.
        if self.toasts.len() > 3 {
            self.toasts.remove(0);
        }
    }

    pub fn dismiss(&mut self, id: u64) {
        self.toasts.retain(|t| t.id != id);
    }

    /// Ages toasts on the frame clock. Returns whether any went, and when to look again.
    pub fn age_toasts(&mut self, now: f64) -> (bool, Option<f64>) {
        const SHOWN_FOR: f64 = 6.0;
        for t in &mut self.toasts {
            t.until.get_or_insert(now + SHOWN_FOR);
        }
        let before = self.toasts.len();
        self.toasts.retain(|t| t.until.is_some_and(|u| u > now));
        let next = self.toasts.iter().filter_map(|t| t.until).fold(None, |a: Option<f64>, u| Some(a.map_or(u, |a| a.min(u))));
        (self.toasts.len() != before, next.map(|u| u - now))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_line_names_the_card() {
        let parts = split_message;
        assert_eq!(parts("  Add a rate limit  "), ("Add a rate limit".into(), String::new()));
        assert_eq!(parts("Add a rate limit\n\n100 a minute.\nLeave webhooks."), ("Add a rate limit".into(), "100 a minute.\nLeave webhooks.".into()));
        let long = "Add a rate limit to the public API. Limit each API key to 100 requests a minute and leave the webhooks alone.";
        assert_eq!(parts(long), ("Add a rate limit to the public API.".into(), "Limit each API key to 100 requests a minute and leave the webhooks alone.".into()));
        let run_on = "word ".repeat(30);
        let (title, description) = parts(&run_on);
        assert!(title.ends_with('…') && title.chars().count() <= TITLE_MAX + 1, "{title}");
        assert_eq!(description, run_on.trim());
        // A decimal point is not the end of a sentence.
        let (title, _) = parts(&format!("Bump to 2.5 {}", "x".repeat(90)));
        assert!(title.starts_with("Bump to 2.5"), "{title}");
    }

    fn live(lines: &[&str]) -> Option<Block> {
        let entries = lines.iter().map(|l| Entry::User((*l).to_owned())).collect();
        Some(Block { agent: "Engineer".into(), status: RunStatus::Running, continues: false, entries })
    }

    #[test]
    fn a_message_the_live_run_has_written_is_not_also_waiting() {
        let mut t = Transcript { pending: vec!["fix the header".into()], sent: vec!["and the footer".into()], ..Transcript::default() };
        assert_eq!(t.waiting(), ["fix the header", "and the footer"]);
        t.live = live(&["fix the header"]);
        assert_eq!(t.waiting(), ["and the footer"]);
        // Two messages a run took together arrive as one line.
        t.live = live(&["fix the header\nand the footer"]);
        assert!(t.waiting().is_empty());
        // The same words sent twice are shown until each is written.
        t.pending = vec!["yes".into(), "yes".into()];
        t.sent.clear();
        t.live = live(&["yes"]);
        assert_eq!(t.waiting(), ["yes"]);
        // Words inside an earlier message are not that message.
        t.pending = vec!["ok".into()];
        t.live = live(&["ok, but keep the old API"]);
        assert_eq!(t.waiting(), ["ok"]);
    }

    #[test]
    fn an_answer_to_an_older_read_is_stale() {
        let mut t = Transcript::default();
        let first = t.ask();
        let second = t.ask();
        assert!(!t.current(first));
        assert!(t.current(second));
    }

    #[test]
    fn toasts_age_out_and_cap_at_three() {
        let mut s = State::new();
        for n in 0..4 {
            s.toast(format!("t{n}"));
        }
        assert_eq!(s.toasts.iter().map(|t| t.text.as_str()).collect::<Vec<_>>(), ["t1", "t2", "t3"]);
        assert_eq!(s.age_toasts(10.0), (false, Some(6.0)));
        s.toast("later");
        assert_eq!(s.toasts.len(), 3);
        assert!(!s.age_toasts(12.0).0);
        let (gone, next) = s.age_toasts(16.5);
        assert!(gone);
        assert_eq!(s.toasts.len(), 1);
        assert_eq!(next, Some(1.5));
    }
}
