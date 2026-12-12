//! The board: one lane per stage between Backlog and Completed.

use rune::{El, col, row, spacer};

use crate::data;
use crate::metal::{self, ring};
use crate::model::{Card, Lane, LaneKind, Status};
use crate::screens::parts::{key, no_stage_chip, status_color};
use crate::state::State;
use crate::theme::{Tokens, label, mono};

const LANE_W: f32 = 248.0;
const LANE_GAP: f32 = 12.0;
const BOARD_PAD: f32 = 16.0;
/// How far the right edge fades when lanes run past it, the sign that the board scrolls.
const EDGE_FADE: f32 = 64.0;

pub fn board(s: &State, t: &Tokens) -> El {
    if !s.loaded {
        return col().key("board").w_full().h_full().center().child(label("Loading the board.", 13.0, 400.0, t.faint));
    }
    let n = s.lanes.len() as f32;
    let content = n * LANE_W + (n - 1.0).max(0.0) * LANE_GAP + 2.0 * BOARD_PAD;
    let overflows = s.board_w > 0.0 && content > s.board_w + 0.5;
    // Lanes past the edge fade out rather than end in a hard cut; the last lane gets room to
    // scroll clear of the fade.
    let pad_right = if overflows { BOARD_PAD + EDGE_FADE } else { BOARD_PAD };
    let lanes = s
        .lanes
        .iter()
        .fold(row().key("board").w_full().h_full().padding(BOARD_PAD).pr(pad_right).gap(LANE_GAP).items_start(), |b, l| b.child(lane(l, s, t)))
        .scroll_xy()
        .on_layout(|s: &mut State, r: [f32; 4]| {
            if (s.board_w - r[2]).abs() >= 1.0 {
                s.board_w = r[2];
            }
        });
    if overflows { lanes.clip_fade(0.0, 0.0, EDGE_FADE, 0.0) } else { lanes }
}

fn lane(l: &Lane, s: &State, t: &Tokens) -> El {
    let head = row()
        .gap(8.0)
        .center_y()
        .child(label(l.name.clone(), 13.0, 600.0, t.text).truncate().shrink())
        .child(mono(l.cards.len().to_string(), 11.0, t.faint));
    let mut lane = col().key(format!("lane-{}", l.key())).w(LANE_W).gap(10.0).child(head);
    if matches!(l.kind, LaneKind::Stage(_)) {
        let rule = col().key("rule").gap(2.0).child(label(l.rule.clone(), 11.5, 400.0, t.faint)).child(label(l.agent.clone(), 11.5, 400.0, t.dim));
        lane = lane.child(rule);
    }
    for c in &l.cards {
        lane = lane.child(card(c, l, s, t));
    }
    lane
}

fn card(c: &Card, l: &Lane, s: &State, t: &Tokens) -> El {
    let id = c.id.clone();
    let selected = s.selected.as_deref() == Some(&c.id);
    // Running and gated cards say so with metal, a failed one with its pill; a finished one's
    // border agrees. VoiceOver hears the state with the title.
    let edge = match c.status {
        Status::Failed => t.failed.mix(t.panel, 0.45),
        Status::Succeeded => t.succeeded.mix(t.panel, 0.45),
        _ if selected => t.dim,
        _ => t.line,
    };
    let mut card = col()
        .key(format!("card-{}", c.id))
        .w_full()
        .padding(12.0)
        .gap(8.0)
        .radius(10.0)
        .fill(if selected { t.raised } else { t.panel })
        .border(1.0, edge)
        .role("button")
        .label(spoken(c, s.card.asks(c)))
        .focusable(true)
        .on_press(move |s: &mut State| if s.selected.as_deref() == Some(&id) { s.selected = None } else { data::select_card(s, &id) });
    // Metal says the card is alive (chrome, flowing) or waiting on a person (gold, still).
    let asks = s.card.asks(c);
    match c.status {
        _ if asks => card = card.child(ring(metal::GOLD, 2.0, 0.0, 10.0)),
        Status::Running => card = card.child(ring(metal::CHROME, 2.0, 1.0, 10.0)),
        Status::Gated => card = card.child(ring(metal::GOLD, 2.0, 0.0, 10.0)),
        _ => {}
    }
    card = card.child(label(c.title.clone(), 13.0, 500.0, t.text).wrap());
    // A failed card says so with its pill and nothing more: the error is often long, and the
    // card is no place to read it. The drawer's details show the run's error in full.
    if !c.note.is_empty() && c.status != Status::Failed {
        let note = if c.status == Status::Running { mono(c.note.clone(), 11.5, t.dim) } else { label(c.note.clone(), 11.5, 400.0, t.faint) };
        card = card.child(note.wrap().max_h(48.0));
    }
    let mut foot = row().w_full().gap(8.0).center_y();
    let word = pill_word(c.status, c.run_status.is_some());
    let empty = word.is_none() && !c.stageless && (c.agent.is_empty() || c.agent == l.agent) && c.pr.is_none() && !(c.status == Status::Gated || asks);
    if let Some(word) = word {
        foot = foot.child(pill(word, c.status, t));
    }
    // A session's agent works with its card in the backlog; the chip says that is on purpose.
    if c.stageless {
        foot = foot.child(no_stage_chip(t));
    }
    // The lane header already names its agent; a card repeats it only when it differs.
    if !c.agent.is_empty() && c.agent != l.agent {
        foot = foot.child(label(c.agent.clone(), 11.5, 400.0, t.faint).truncate().shrink());
    }
    if let Some((number, url)) = &c.pr {
        foot = foot.child(spacer()).child(pr_chip(*number, url.clone(), t));
    }
    if c.status == Status::Gated || asks {
        let id = c.id.clone();
        let name = if asks { "Answer" } else { "Review" };
        let review = key(name, metal::KEY_GOLD, t, Some(move |s: &mut State, _: &mut rune::Tx| data::select_card(s, &id)));
        if c.pr.is_none() {
            foot = foot.child(spacer());
        }
        foot = foot.child(review.key("review"));
    }
    if empty { card } else { card.child(foot) }
}

/// The pill a card carries: idle and failed say so in words. Running and gated cards carry
/// metal and a Review key, and a finished one sits in Completed, so a pill would repeat them.
pub fn pill_word(st: Status, has_run: bool) -> Option<&'static str> {
    match st {
        Status::Idle if has_run => Some("Idle"),
        Status::Idle => Some("Not started"),
        Status::Failed => Some("Failed"),
        Status::Running | Status::Gated | Status::Succeeded => None,
    }
}

/// What VoiceOver reads for a card: its title and its state, which the board shows by colour
/// and metal as much as by words.
pub fn spoken(c: &Card, asks: bool) -> String {
    let state = match c.status {
        _ if asks => "waiting for your answer",
        Status::Idle if c.run_status.is_some() => "idle",
        Status::Idle => "not started",
        Status::Running => "running",
        Status::Gated => "ready for review",
        Status::Failed => "failed",
        Status::Succeeded => "finished",
    };
    if c.stageless { format!("{}, {state}, no stage", c.title) } else { format!("{}, {state}", c.title) }
}

fn pill(word: &str, st: Status, t: &Tokens) -> El {
    row()
        .key("status-pill")
        .h(20.0)
        .px(8.0)
        .gap(6.0)
        .radius(10.0)
        .center_y()
        .border(1.0, t.line)
        .child(rune::el().size(7.0, 7.0).radius(3.5).fill(status_color(st, t)))
        .child(label(word.to_owned(), 11.0, 450.0, t.dim))
}

/// The card's pull request: a link when its address is known.
fn pr_chip(number: u64, url: Option<String>, t: &Tokens) -> El {
    let chip = label(format!("PR #{number}"), 11.0, 500.0, t.dim).px(7.0).py(2.0).radius(9.0).border(1.0, t.line).key("pr-chip");
    match url {
        Some(url) => chip.role("link").label(format!("PR #{number}")).focusable(true).on_press_tx(move |s: &mut State, tx: &mut rune::Tx| {
            if let Err(e) = tx.open_url(&url) {
                s.toast(e.to_string());
            }
        }),
        None => chip,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn idle_and_failed_cards_say_so_in_words() {
        assert_eq!(pill_word(Status::Idle, false), Some("Not started"));
        assert_eq!(pill_word(Status::Idle, true), Some("Idle"));
        assert_eq!(pill_word(Status::Failed, true), Some("Failed"));
        for st in [Status::Running, Status::Gated, Status::Succeeded] {
            assert_eq!(pill_word(st, true), None);
        }
    }
}
