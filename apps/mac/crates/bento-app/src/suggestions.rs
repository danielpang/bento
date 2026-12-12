//! The examples an empty message box shows, a different one every two seconds, so the
//! placeholder shows the range of what can be asked rather than one sentence read once and
//! never again. The web console's composer cycles through the same lists
//! (`apps/web/src/components/composer-suggestions.ts`).

use std::time::Duration;

use rune::Tx;

use crate::state::{Screen, State};

/// Seconds each example stays.
pub const PERIOD: f64 = 2.0;

/// Questions for a session: the code read and explained, nothing changed.
pub const SESSION: &[&str] = &[
    "Where does the login flow live, and why does it redirect twice?",
    "Why is the first load of the checkout page slow?",
    "Which tests cover the billing webhooks, and what do they miss?",
    "How does a request get from the router to the database?",
    "Where do we read the API key, and does any of them log it?",
    "What changed this week that could break sign up?",
];

/// Work for a new card: what to build, and where its edges are.
pub const CARD: &[&str] = &[
    "Add a rate limit to the public API. Which endpoints, the limits, and what to leave alone.",
    "Fix the double redirect after login, and add a test that would have caught it.",
    "Paginate the projects list at 50 rows, keeping the current sort and filters.",
    "Add dark mode to the settings page, using the existing color tokens.",
    "Replace the hand written date formatting with Intl, keeping the output the same.",
    "Show new teams a setup checklist until every step is done.",
];

/// The example `list` shows now.
pub fn pick(list: &'static [&'static str], s: &State) -> &'static str {
    list[s.suggestion % list.len()]
}

/// Whether an empty composer is on screen, so its example is showing. Nothing ticks
/// otherwise: a typed message hides the placeholder, and the app sleeps.
fn showing(s: &State) -> bool {
    match s.screen {
        Screen::Board => s.new_card.as_ref().is_some_and(|f| f.message.text.is_empty()),
        Screen::Sessions => s.sessions.compose.as_ref().is_some_and(|c| c.prompt.text.is_empty()),
        _ => false,
    }
}

/// Moves to the next example on every two second step of the frame clock, and wakes for the
/// next step while one is showing.
pub fn poll(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    let Some((changed, wait)) = advance(s, t) else { return false };
    tx.wake_after(Duration::from_secs_f64(wait.max(0.05)));
    changed
}

/// The step at `t`: whether the example changed, and the seconds until the next one. None
/// while no empty composer is on screen.
fn advance(s: &mut State, t: f64) -> Option<(bool, f64)> {
    if !showing(s) {
        return None;
    }
    let step = (t / PERIOD).floor().max(0.0) as usize;
    let changed = step != s.suggestion;
    s.suggestion = step;
    Some((changed, (step + 1) as f64 * PERIOD - t))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_every_two_seconds_only_while_a_box_is_empty() {
        let mut s = State::new();
        s.screen = Screen::Board;
        assert_eq!(advance(&mut s, 5.0), None, "no composer, nothing ticks");
        s.new_card = Some(crate::state::NewCard::new());
        assert_eq!(advance(&mut s, 5.0), Some((true, 1.0)));
        assert_eq!(pick(CARD, &s), CARD[2]);
        assert_eq!(advance(&mut s, 5.5), Some((false, 0.5)), "the same step");
        assert_eq!(advance(&mut s, 6.0), Some((true, 2.0)));
        assert_eq!(pick(CARD, &s), CARD[3]);
        s.new_card.as_mut().unwrap().message = rune::TextEdit::new("typed");
        assert_eq!(advance(&mut s, 9.0), None, "a typed message hides the example");
    }
}
