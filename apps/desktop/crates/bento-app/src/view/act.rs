//! What pressing a part of a view does, and in which conversation.

use crate::model::Entry;
use crate::pages::sessions;
use crate::state::{State, Transcript};

/// The conversation a message is drawn in.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Home {
    /// The open session, or a workstream's chat.
    Session,
    /// The card or thread open in the side pane.
    Card,
    /// Where nobody answers from: a swarm's drawer.
    Elsewhere,
}

/// Where a message stands in its conversation. What a choice shows comes from here, so it is
/// the same after a restart and in every window.
#[derive(Clone, Default, PartialEq, Eq, Debug)]
pub struct Turn {
    /// What the person said to it, sent or on its way.
    pub answered: Option<String>,
    /// The agent has said nothing since.
    pub latest: bool,
    /// Nothing at all has followed it.
    pub quiet: bool,
}

impl Home {
    /// The card whose work the conversation is about.
    pub fn feature(self, s: &State) -> Option<&str> {
        match self {
            Home::Session => sessions::showing(s).open.as_ref().map(|o| o.feature.as_str()),
            Home::Card => s.selected.as_deref(),
            Home::Elsewhere => None,
        }
    }

    fn transcript(self, s: &State) -> Option<&Transcript> {
        match self {
            Home::Session => sessions::showing(s).open.as_ref().map(|o| &o.transcript),
            Home::Card => s.selected.as_ref().map(|_| &s.transcript),
            Home::Elsewhere => None,
        }
    }

    fn transcript_mut(self, s: &mut State) -> Option<&mut Transcript> {
        match self {
            Home::Session => sessions::page!(s).open.as_mut().map(|o| &mut o.transcript),
            Home::Card => s.selected.is_some().then_some(&mut s.transcript),
            Home::Elsewhere => None,
        }
    }

    /// Whether a message sent now would go anywhere.
    pub fn answers(self, s: &State) -> bool {
        match self {
            Home::Session => sessions::showing(s).open.as_ref().is_some_and(|o| !o.busy),
            Home::Card => s.selected.is_some() && !s.transcript.sending,
            Home::Elsewhere => false,
        }
    }

    /// Where the message `text` stands. It is found by where it is kept, not by what it says,
    /// since an agent can say the same thing twice.
    pub fn turn(self, text: &str, s: &State) -> Turn {
        let Some(tr) = self.transcript(s) else { return Turn::default() };
        let mut lines: Box<dyn Iterator<Item = &Entry>> = match self {
            Home::Card => Box::new(crate::screens::drawer::conversation::shown_lines(s).flat_map(|lines| lines.iter())),
            _ => Box::new(tr.blocks.iter().chain(&tr.live).flat_map(|b| &b.entries)),
        };
        if !lines.any(|e| matches!(e, Entry::Agent(said, _) if std::ptr::eq(said.as_str(), text))) {
            return Turn::default();
        }
        let mut turn = Turn { answered: None, latest: true, quiet: tr.draft.is_empty() };
        for e in lines {
            match e {
                Entry::Media(_) | Entry::ThreadTodos(_) => continue,
                Entry::Agent(..) => turn.latest = false,
                Entry::User(said, _) if turn.latest && !crate::screens::inspector::is_thread_report(said) => {
                    turn.answered = Some(said.clone());
                    turn.quiet = false;
                    return turn;
                }
                _ => {}
            }
            turn.quiet = false;
        }
        if turn.latest {
            turn.answered = tr.answering.clone().or_else(|| tr.waiting().first().map(|w| (*w).to_owned()));
            turn.quiet &= turn.answered.is_none();
        }
        turn
    }
}

impl Turn {
    /// Whether the person's answer was `words`.
    pub fn chose(&self, words: &str) -> bool {
        self.answered.as_deref().is_some_and(|said| Transcript::says(said, words))
    }

    /// Whether the message can still be answered.
    pub fn open(&self) -> bool {
        self.latest && self.answered.is_none()
    }
}

/// Sends `words` as the person's own message, leaving what they are typing alone.
pub fn answer(s: &mut State, home: Home, words: String) {
    if !home.answers(s) {
        return;
    }
    let sent = match home {
        Home::Session => sessions::answer(s, words.clone()),
        Home::Card => crate::data::answer(s, words.clone()),
        Home::Elsewhere => false,
    };
    if sent && let Some(tr) = home.transcript_mut(s) {
        tr.answering = Some(words);
    }
}

/// Opens a file of a card's work in the reader.
pub fn open(s: &mut State, feature: String, file: String, line: Option<usize>) {
    crate::reader::open_file(s, feature, file, line);
}

/// What "Show as a view" asks for.
pub const SHOW_AS_VIEW: &str = "Show your last answer as a view.";

/// Whether a message is worth offering as a view: the agent's latest with nothing after it,
/// long enough to have a shape, and not one already.
pub fn offers_view(text: &str, home: Home, s: &State) -> bool {
    const WORTH_IT_CHARS: usize = 400;
    text.len() >= WORTH_IT_CHARS && super::lead(text).is_none() && home.answers(s) && {
        let turn = home.turn(text, s);
        turn.open() && turn.quiet
    }
}
