//! What every conversation draws around a message: a divider where a new day of it starts, and
//! the actions a pointer over a message reveals (when it was said, and a way to copy it).

use rune::{El, Tx, el, row};
use rune_kit::{ControlSize, Kit};

use crate::clock::{self, Local};
use crate::icons;
use crate::model::{Entry, Said};
use crate::state::State;
use crate::theme::{Tokens, label};

/// Seconds the copy button shows its check.
pub const COPIED_FOR: f64 = 1.5;

/// The day dividers of one conversation, handed each line in order. A conversation that all
/// happened on one day has none.
pub struct Days {
    spans: bool,
    last: Option<i64>,
    now: Local,
}

impl Days {
    pub fn new<'a>(lists: impl IntoIterator<Item = &'a [Entry]>) -> Days {
        let mut first = None;
        let mut spans = false;
        for day in lists.into_iter().flatten().filter_map(Entry::said).map(|at| clock::local(at).day_number) {
            match first {
                None => first = Some(day),
                Some(f) if f != day => {
                    spans = true;
                    break;
                }
                Some(_) => {}
            }
        }
        Days { spans, last: None, now: clock::local(crate::pages::sessions::now_unix()) }
    }

    /// The divider to draw above a run's header, when its first message opens a day.
    pub fn opening(&mut self, entries: &[Entry], key: &str, t: &Tokens) -> Option<El> {
        self.before(entries.iter().find(|e| e.said().is_some())?, key, t)
    }

    /// The divider to draw before `e`, when it is the first message of a day.
    pub fn before(&mut self, e: &Entry, key: &str, t: &Tokens) -> Option<El> {
        let at = clock::local(e.said()?);
        if self.last == Some(at.day_number) {
            return None;
        }
        self.last = Some(at.day_number);
        self.spans.then(|| divider(&clock::day_divider(&at, &self.now), key, t))
    }
}

fn divider(words: &str, key: &str, t: &Tokens) -> El {
    let rule = || el().h(1.0).grow(1.0).fill(t.line);
    row()
        .key(format!("day-{key}"))
        .w_full()
        .py(4.0)
        .gap(12.0)
        .center_y()
        .role("separator")
        .label(words.to_owned())
        .child(rule())
        .child(label(words.to_owned(), 11.5, 500.0, t.faint))
        .child(rule())
}

/// `message` with its actions over its top right corner while the pointer is on it: the time
/// it was said, the whole date on hover, and a copy of `text`.
/// A bubble's actions sit on its top edge; bare prose has no edge, so they rise into the gap above it.
/// `more` is a button of the message's own, before the copy button.
pub fn with_actions(message: El, bubble: bool, text: &str, said: Said, key: &str, more: Option<El>, s: &State, t: &Tokens, k: &Kit) -> El {
    message.hover_group().child(actions(text, said, if bubble { -14.0 } else { -22.0 }, key, more, s, t, k))
}

/// Asks the agent to draw its last answer as a view.
pub fn show_as_view(home: crate::view::Home, key: &str, k: &Kit) -> El {
    icons::button(&icons::VIEW, "Show as a view")
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut State| crate::view::answer(s, home, crate::view::SHOW_AS_VIEW.to_owned(), None))
        .build(k)
        .key(format!("{key}-as-view"))
}

fn actions(text: &str, said: Said, top: f32, key: &str, more: Option<El>, s: &State, t: &Tokens, k: &Kit) -> El {
    let copied = s.copied.as_ref().is_some_and(|(at, _)| at == key);
    let words = text.trim().to_owned();
    let what = key.to_owned();
    let copy = icons::button(if copied { &icons::CHECK } else { &icons::COPY }, if copied { "Copied" } else { "Copy message" })
        .control_size(ControlSize::Small)
        .on_press(move |s: &mut State, tx: &mut Tx| {
            tx.copy(words.clone());
            s.copied = Some((what.clone(), None));
        })
        .build(k)
        .key(format!("{key}-copy"));
    let mut bar = row()
        .key(format!("{key}-actions"))
        .h(26.0)
        .pl(4.0)
        .pr(2.0)
        .gap(2.0)
        .center_y()
        .radius(7.0)
        .fill(t.raised)
        .border(1.0, t.line)
        .pin(None, Some(top), Some(6.0), None)
        .group_opacity(0.0, 1.0);
    bar = crate::theme::elevation(t).into_iter().fold(bar, El::box_shadow);
    if let Some(at) = said.map(clock::local) {
        bar = bar.child(label(clock::time_of_day(&at), 11.0, 500.0, t.faint).px(4.0).help(clock::full(&at)).key(format!("{key}-time")));
    }
    more.into_iter().fold(bar, El::child).child(copy)
}

/// Clears the copy button's check once it has shown. Returns whether it went, and when to look again.
pub fn age_copied(s: &mut State, now: f64) -> (bool, Option<f64>) {
    let Some((_, until)) = s.copied.as_mut() else { return (false, None) };
    let until = *until.get_or_insert(now + COPIED_FOR);
    if until > now {
        return (false, Some(until - now));
    }
    s.copied = None;
    (true, None)
}
