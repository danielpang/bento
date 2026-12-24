//! What pressing a part of a view does, and in which conversation.

use std::rc::Rc;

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

    /// Whether a message sent now would go anywhere.
    pub fn answers(self, s: &State) -> bool {
        match self {
            Home::Session => sessions::showing(s).open.as_ref().is_some_and(|o| !o.busy),
            Home::Card => s.selected.is_some() && !s.transcript.sending,
            Home::Elsewhere => false,
        }
    }

    /// Whether `text` is the last thing the agent said, with nothing arriving after it.
    pub fn ends_with(self, text: &str, s: &State) -> bool {
        let Some(tr) = self.transcript(s).filter(|tr| tr.draft.is_empty()) else { return false };
        let said = tr.blocks.iter().chain(&tr.live).flat_map(|b| &b.entries).filter_map(|e| match e {
            Entry::Agent(text, _) => Some(text.as_str()),
            _ => None,
        });
        said.last().is_some_and(|last| std::ptr::eq(last, text))
    }
}

/// Sends `words` as the person's own message, leaving what they are typing alone. `pick` is the
/// choice that was pressed, which is given back if the message is refused.
pub fn answer(s: &mut State, home: Home, words: String, pick: Option<(u64, usize)>) {
    if !home.answers(s) {
        return;
    }
    Rc::make_mut(&mut s.views).sending(pick);
    let sent = match home {
        Home::Session => sessions::answer(s, words),
        Home::Card => crate::data::answer(s, words),
        Home::Elsewhere => false,
    };
    if !sent {
        refused(s);
    }
}

/// The server did not take the message `answer` sent.
pub fn refused(s: &mut State) {
    Rc::make_mut(&mut s.views).unpick();
}

/// Opens a file of the conversation's work in the reader.
pub fn open(s: &mut State, home: Home, file: String, line: Option<usize>) {
    if let Some(feature) = home.feature(s).map(str::to_owned) {
        crate::reader::open_file(s, feature, file, line);
    }
}

/// What "Show as a view" asks for.
pub const SHOW_AS_VIEW: &str = "Show your last answer as a view.";

/// Whether a message is worth offering as a view: the agent's latest, long enough to have a
/// shape, and not one already.
pub fn offers_view(text: &str, home: Home, s: &State) -> bool {
    const WORTH_IT_CHARS: usize = 400;
    text.len() >= WORTH_IT_CHARS && super::lead(text).is_none() && home.answers(s) && home.ends_with(text, s)
}
