//! The board: one lane per stage between Backlog and Completed.

use rune::{El, col, row, spacer};

use crate::data;
use crate::icons;
use crate::metal::{self, ring};
use crate::model::{Card, Lane, LaneKind, Status};
use crate::screens::parts::{key, no_stage_chip, pill, status_color};
use crate::state::State;
use crate::theme::{Tokens, label, mono, Touch};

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
    // Lanes past the edge fade out. The last lane gets room to scroll clear
    // of the fade.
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
    let mut head = row()
        .gap(8.0)
        .center_y()
        .child(label(l.name.clone(), 13.0, 600.0, t.text).truncate().shrink())
        .child(mono(l.cards.len().to_string(), 11.0, t.faint));
    if let Some(m) = &l.machine {
        let name = s.machines.name(m).to_owned();
        head = head.child(spacer()).child(machine_mark(&format!("Only on {name}"), &format!("This stage is in the pipeline on {name} and not on this Mac"), t).key("lane-machine"));
    }
    let lane = col().key(format!("lane-{}", l.key())).w(LANE_W).gap(10.0).child(head);
    let mut lane = lane;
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
    // Running and gated cards say so with metal, a failed one with its pill.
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
        .label(match &c.machine {
            Some(m) => format!("{}, on {}", spoken(c, s.card.asks(c)), s.machines.name(m)),
            None => spoken(c, s.card.asks(c)),
        })
        .focusable(true).touch(t)
        .on_press(move |s: &mut State| if s.selected.as_deref() == Some(&id) { s.selected = None } else { data::select_card(s, &id) });
    // Metal says the card is alive (chrome, flowing) or waiting on a person (gold, still).
    let asks = s.card.asks(c);
    match c.status {
        _ if asks => card = card.child(ring(metal::GOLD, 2.0, 0.0, 10.0)),
        Status::Running if c.held => {}
        Status::Running => card = card.child(ring(metal::CHROME, 2.0, 1.0, 10.0)),
        Status::Gated => card = card.child(ring(metal::GOLD, 2.0, 0.0, 10.0)),
        _ => {}
    }
    // The title and a status in words. What the agent said is in the drawer.
    card = card.child(label(c.title.clone(), 13.0, 500.0, t.text).wrap());
    let mut foot = row().w_full().gap(8.0).center_y();
    let pill_status = if asks { Status::Gated } else { c.status };
    let word = if c.held && !asks { crate::screens::inspector::HELD } else { pill_word(c.status, c.run_status.is_some(), asks) };
    foot = foot.child(pill(word, status_color(pill_status, t), t));
    // A session's agent works with its card in the backlog; the chip says that is on purpose.
    if c.stageless {
        foot = foot.child(no_stage_chip(t));
    }
    // The lane header already names its agent; a card repeats it only when it differs.
    if !c.agent.is_empty() && c.agent != l.agent {
        foot = foot.child(label(c.agent.clone(), 11.5, 400.0, t.faint).truncate().shrink());
    }
    if let Some(m) = &c.machine {
        let name = s.machines.name(m).to_owned();
        foot = foot.child(machine_mark(&name, &format!("On {name}"), t).key("card-machine"));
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
    card.child(foot)
}

/// Which machine a card or a lane lives on, when it is not this Mac.
pub fn machine_mark(text: &str, help: &str, t: &Tokens) -> El {
    row()
        .gap(4.0)
        .center_y()
        .shrink()
        .child(rune::icon(&icons::SERVER, 11.0).color(t.faint))
        .child(label(text.to_owned(), 11.5, 450.0, t.faint).truncate().shrink())
        .help(help.to_owned())
}

/// The card's status in words.
pub fn pill_word(st: Status, has_run: bool, asks: bool) -> &'static str {
    match st {
        _ if asks => "Waiting for input",
        Status::Idle if has_run => "Idle",
        Status::Idle => "Not started",
        Status::Running => "Running",
        Status::Gated => "Waiting for input",
        Status::Failed => "Failed",
        Status::Succeeded => "Done",
    }
}

/// What VoiceOver reads for a card: its title and its state.
pub fn spoken(c: &Card, asks: bool) -> String {
    let state = match c.status {
        _ if asks => "waiting for your answer",
        Status::Idle if c.run_status.is_some() => "idle",
        Status::Idle => "not started",
        Status::Running if c.held => "waiting for a message",
        Status::Running => "running",
        Status::Gated => "ready for review",
        Status::Failed => "failed",
        Status::Succeeded => "finished",
    };
    if c.stageless { format!("{}, {state}, no stage", c.title) } else { format!("{}, {state}", c.title) }
}

fn pr_chip(number: u64, url: Option<String>, t: &Tokens) -> El {
    let chip = label(format!("PR #{number}"), 11.0, 500.0, t.dim).px(7.0).py(2.0).radius(9.0).border(1.0, t.line).key("pr-chip");
    match url {
        Some(url) => chip.role("link").label(format!("PR #{number}")).focusable(true).touch(t).on_press_tx(move |s: &mut State, tx: &mut rune::Tx| {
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
    fn every_card_says_its_status_in_words() {
        assert_eq!(pill_word(Status::Idle, false, false), "Not started");
        assert_eq!(pill_word(Status::Idle, true, false), "Idle");
        assert_eq!(pill_word(Status::Running, true, false), "Running");
        assert_eq!(pill_word(Status::Running, true, true), "Waiting for input");
        assert_eq!(pill_word(Status::Gated, true, false), "Waiting for input");
        assert_eq!(pill_word(Status::Failed, true, false), "Failed");
        assert_eq!(pill_word(Status::Succeeded, true, false), "Done");
    }
}
