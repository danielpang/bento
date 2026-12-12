//! The drawer's actions bar and the dialogs behind Reject, Delete, Undo and Move.

use bento_client::{CardRunRow, Client, RunStatus};
use rune::{El, TextEdit, Tx, col, row};
use rune_kit::{Button, ButtonVariant, Dialog as KitDialog, Field, IconButtonVariant, Kit, TextArea};

use super::stop::{StopDoes, stop_help};
use super::{Dialog, Msg, pulls};
use crate::data::{self, Action, err};
use crate::icons;
use crate::metal;
use crate::model::{Card, Lane, LaneKind, Status};
use crate::screens::menu;
use crate::screens::parts::key;
use crate::state::{Screen, State};
use crate::theme::{Tokens, label};

fn button(name: impl Into<String>, k: &Kit, busy: bool, f: impl Fn(&mut State, &mut Tx) + 'static) -> El {
    Button::new(name).variant(ButtonVariant::Neutral).disabled(busy).on_press_tx(f).build(k)
}

fn action(id: &str, a: Action) -> impl Fn(&mut State, &mut Tx) + 'static {
    let id = id.to_owned();
    move |s: &mut State, _: &mut Tx| data::act(s, &id, a.clone())
}

fn open(d: fn() -> Dialog) -> impl Fn(&mut State, &mut Tx) + 'static {
    move |s: &mut State, _: &mut Tx| s.card.dialog = Some(d())
}

/// Runs `work` against the server like any card action: the board refetches and the
/// conversation reloads when it answers.
fn act(s: &mut State, work: impl FnOnce(&Client) -> bento_client::Result<()> + Send + 'static) {
    let Some(feature) = s.card.feature.clone() else { return };
    s.busy = true;
    s.card.dialog = None;
    if !s.conn.spawn(move |c| data::Msg::Acted { result: work(&c).map_err(err), feature }) {
        s.busy = false;
    }
}


/// The most text buttons the bar holds before the rest move into the ⋯ menu: fewer in a narrow
/// window, where the drawer is at its narrowest. The icons stay on the first line, at its end.
fn bar_room(s: &State) -> usize {
    if s.narrow() { 2 } else { 3 }
}

pub fn actions(s: &State, c: &Card, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let busy = s.busy;
    let mut buttons: Vec<El> = Vec::new();
    let Some(index) = s.lanes.iter().position(|l| l.cards.iter().any(|x| x.id == c.id)) else { return row().key("actions").w_full() };
    let lane = &s.lanes[index];
    let no_repos = s.card.no_repositories();
    match &lane.kind {
        LaneKind::Backlog => {
            let mut b = Button::new("Start pipeline").variant(ButtonVariant::Neutral).disabled(busy || no_repos).on_press_tx(action(&c.id, Action::Advance));
            if no_repos {
                b = b.help(pulls::REPOSITORY_SETUP_MESSAGE);
            }
            buttons.push(b.build(k).key("advance"));
        }
        LaneKind::Completed => buttons.push(button("Reopen", k, busy, action(&c.id, Action::Back)).key("reopen")),
        LaneKind::Stage(_) => {
            if c.status == Status::Gated {
                let approve = (!busy).then(|| action(&c.id, Action::Approve));
                buttons.push(key("Approve", metal::KEY_GOLD, t, approve).key("approve"));
                buttons.push(button("Reject", k, busy, open(|| Dialog::Reject(Box::new(TextEdit::new(""))))).key("reject"));
            } else if let Some(next) = s.lanes.get(index + 1).filter(|l| matches!(l.kind, LaneKind::Stage(_))) {
                buttons.push(button(format!("Move to {}", next.name), k, busy, action(&c.id, Action::Advance)).key("advance"));
            }
        }
    }
    // Create PR and Run, each as a button and as the menu row it becomes when the bar is full.
    // Running the stage's agent is how work starts, so it keeps its place longest.
    let mut extra: Vec<(El, menu::Action)> = Vec::new();
    if s.card.feature.as_deref() == Some(&c.id)
        && let Some(pr) = pulls::create_pr_action(s, k)
    {
        let refusal = s.card.publish_refusal();
        let item = menu::Action::new("create-pr", "Create PR", |s: &mut State, _: &mut Tx| pulls::publish(s)).disabled(busy || refusal.is_some()).note(refusal);
        extra.push((pr, item));
    }
    let active = c.run_status.is_some_and(RunStatus::is_active);
    if !active
        && let (LaneKind::Stage(_), Some(profile)) = (&lane.kind, lane.agent_profile_id.clone())
    {
        let mut run = Button::new(format!("Run {}", lane.agent)).variant(ButtonVariant::Neutral).disabled(busy || no_repos).on_press_tx(action(&c.id, Action::Run { profile: profile.clone() }));
        if no_repos {
            run = run.help(pulls::REPOSITORY_SETUP_MESSAGE);
        }
        let item = menu::Action::new("run", format!("Run {}", lane.agent), action(&c.id, Action::Run { profile }))
            .disabled(busy || no_repos)
            .note(no_repos.then_some(pulls::REPOSITORY_SETUP_MESSAGE));
        extra.push((run.build(k).key("run"), item));
    }
    let room = bar_room(s).saturating_sub(buttons.len());
    let overflow = extra.len().saturating_sub(room);
    let mut moved = Vec::new();
    for (n, (el, item)) in extra.into_iter().enumerate() {
        if n < overflow { moved.push(item) } else { buttons.push(el) }
    }
    let group = buttons.into_iter().fold(row().key("action-buttons").gap(8.0).flex_wrap().center_y().grow(1.0).shrink().min_w(0.0), |g, b| g.child(b));
    let mut icon_row = row().key("action-icons").gap(4.0).center_y();
    if active {
        icon_row = icon_row.child(stop_button(s, k));
    }
    if let LaneKind::Stage(_) = lane.kind {
        icon_row = icon_row.child(icons::button(&icons::BACK, "Send back a stage").variant(IconButtonVariant::Ghost).disabled(busy).on_press_tx(action(&c.id, Action::Back)).build(k).key("back"));
    }
    let mut items = moved;
    items.extend(more_actions(s, c, lane));
    let menu = menu::more("card-more", s.card.more, |s, open| s.card.more = open, items, k, layer);
    row().key("actions").w_full().gap(8.0).items_start().child(group).child(icon_row.child(menu))
}

fn stop_button(s: &State, k: &Kit) -> El {
    // Until the card's runs are read, Stop ends the run, which is always safe to offer.
    let does = if s.card.detail.is_some() { s.card.stop_does() } else { StopDoes::End };
    icons::button(&icons::STOP, "Stop")
        .variant(IconButtonVariant::Neutral)
        .disabled(s.busy || s.card.stopping || does == StopDoes::None)
        .help(stop_help(does, &s.card.turn))
        .on_press_tx(|s: &mut State, tx: &mut Tx| super::stop(s, tx.clock()))
        .build(k)
        .key("stop")
}

/// What the ⋯ menu holds: the moves a person makes by hand, undoing the last run, and deleting
/// the card last.
fn more_actions(s: &State, c: &Card, lane: &Lane) -> Vec<menu::Action> {
    let busy = s.busy;
    let finished = lane.kind == LaneKind::Completed;
    let mut more = Vec::new();
    if !finished {
        let id = c.id.clone();
        more.push(
            menu::Action::new("finish", "Mark completed", move |s: &mut State, _: &mut Tx| {
                let id = id.clone();
                act(s, move |c| c.finish_feature(&id).map(drop));
            })
            .disabled(busy),
        );
        more.push(menu::Action::new("move", "Move to…", open(|| Dialog::Move)).disabled(busy));
    }
    if !finished && s.card.latest_run().is_some_and(|r| r.checkpoint_id.is_some()) {
        more.push(menu::Action::new("rollback", "Undo this run", open(|| Dialog::Rollback)).disabled(busy));
    }
    // An agent on the card does not block a delete: the dialog says so, and Delete ends the run
    // first. After Stop, a live agent waits for the next message and its run stays active for
    // that window, so blocking here left a stopped card undeletable for a minute and a half.
    let blocked = if s.card.load_failed {
        Some("Reopen the card first. This cannot be done while its details are missing.")
    } else {
        None
    };
    let loaded = s.card.detail.as_ref().is_some_and(|d| d.feature.id == c.id);
    more.push(menu::Action::new("delete", "Delete card…", open(|| Dialog::Delete)).danger().disabled(busy || !loaded || blocked.is_some()).note(blocked));
    more
}

/// Ends the card's active run, then deletes the card. The server refuses to delete a card with an
/// active run, and cancelling marks the run cancelled before it answers. A run that ended on its
/// own in between answers 409, which is what we wanted anyway.
fn delete_card(c: &Client, feature: &str, active: Option<&str>) -> bento_client::Result<()> {
    if let Some(run) = active {
        match c.cancel_run(run) {
            Ok(_) => {}
            Err(e) if e.status() == Some(409) || e.is_not_found() => {}
            Err(e) => return Err(e),
        }
    }
    c.delete_feature(feature)
}

/// What goes with the card, and what does not, in the console's words.
pub fn delete_consequences(branch: Option<&str>, runs: &[CardRunRow], prs: &[u64]) -> String {
    let finished: Vec<&CardRunRow> = runs.iter().filter(|r| r.status.is_terminal() && r.role.as_deref() != Some("judge")).collect();
    let measured: Vec<f64> = finished.iter().filter_map(|r| r.cost_usd).collect();
    let mut out = vec![match (runs.len(), measured.is_empty()) {
        (0, _) => "Deletes the card.".to_owned(),
        (1, true) => "Deletes the card and its run.".to_owned(),
        (n, true) => format!("Deletes the card and its {n} runs."),
        (1, false) => format!("Deletes the card and its run (${:.2}).", measured.iter().sum::<f64>()),
        (n, false) => format!("Deletes the card and its {n} runs (${:.2}).", measured.iter().sum::<f64>()),
    }];
    // A branch Bento never pushed lives only in the sandbox, so the dialog never says it stays.
    let (pronoun, verb) = if prs.len() > 1 { ("them", "stay") } else { ("it", "stays") };
    let prs = prs.iter().map(|n| format!("PR #{n}")).collect::<Vec<_>>().join(", ");
    if !prs.is_empty() {
        out.push(format!("{prs} {verb} open on GitHub, and Bento stops tracking {pronoun}."));
    }
    // A card nothing ran on has no sandbox.
    if !runs.is_empty() {
        out.push(match branch {
            Some(b) => format!("Its sandbox goes too, with any commits on {b} that were never pushed."),
            None => "Its sandbox goes too.".to_owned(),
        });
    }
    out.push("This cannot be undone.".into());
    out.join(" ")
}

fn close(s: &mut State) {
    s.card.dialog = None;
}

fn buttons(k: &Kit, busy: bool, confirm: El) -> El {
    row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(close).build(k).key("dialog-cancel"))
        .child(confirm)
}

pub fn dialogs(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let (Some(d), Some(feature)) = (&s.card.dialog, &s.card.detail) else { return };
    if s.screen != Screen::Board || s.selected.as_deref() != Some(&feature.feature.id) {
        return;
    }
    let busy = s.busy;
    let dialog = |key: &str, title: String| KitDialog::new(key.to_owned(), title).width(440.0).fit().open(true).close_disabled(busy).on_close(close);
    match d {
        Dialog::Reject(reason) => {
            let submit = |s: &mut State, _: &mut Tx| reject(s);
            let field = Field::new()
                .label("Reason (optional)")
                .control(
                    TextArea::new(reason)
                        .label("Reason (optional)")
                        .placeholder("The API shape does not match the design")
                        .width(None)
                        .rows(3)
                        .on_edit(reason_mut)
                        .on_submit(submit)
                        .build(k)
                        .key("reject-reason"),
                )
                .build(k);
            let confirm = Button::new("Reject").variant(ButtonVariant::Contrast).disabled(busy).on_press_tx(submit).build(k).key("reject-confirm");
            dialog("reject-dialog", "Reject this card".into())
                .child(col().w_full().px(16.0).child(field))
                .child(buttons(k, busy, confirm))
                .build(k, layer);
        }
        Dialog::Delete => {
            let prs: Vec<u64> = feature.pull_requests.iter().map(|p| p.number).collect();
            let mut text = delete_consequences(feature.feature.branch_name.as_deref(), &feature.runs, &prs);
            // The board may know of a run the drawer's read predates.
            let on_board = s.card(&feature.feature.id).filter(|c| c.run_status.is_some_and(RunStatus::is_active)).and_then(|c| c.run_id.clone());
            let active = feature.runs.iter().find(|r| r.status.is_active()).map(|r| r.id.clone()).or(on_board);
            if active.is_some() {
                text = format!("Stops the agent working this card. {text}");
            }
            let (id, title) = (feature.feature.id.clone(), feature.feature.title.clone());
            let confirm = Button::new("Delete")
                .variant(ButtonVariant::Danger)
                .disabled(busy)
                .on_press(move |s: &mut State| {
                    s.busy = true;
                    s.card.dialog = None;
                    let (feature, title, active) = (id.clone(), title.clone(), active.clone());
                    s.conn.spawn(move |c| Msg::Deleted { result: delete_card(&c, &feature, active.as_deref()), feature, title });
                })
                .build(k)
                .key("delete-confirm");
            dialog("delete-dialog", format!("Delete “{}”?", super::clip_title(&feature.feature.title)))
                .description(text)
                .child(buttons(k, busy, confirm))
                .build(k, layer);
        }
        Dialog::Rollback => {
            let Some(run) = feature.runs.first().map(|r| r.id.clone()) else { return };
            let confirm = Button::new("Undo")
                .variant(ButtonVariant::Danger)
                .disabled(busy)
                .on_press(move |s: &mut State| {
                    let run = run.clone();
                    act(s, move |c| c.rollback_run(&run));
                })
                .build(k)
                .key("rollback-confirm");
            dialog("rollback-dialog", "Undo this run?".into())
                .description("The sandbox goes back to how it was before the agent started. Anything it wrote since is lost.")
                .child(buttons(k, busy, confirm))
                .build(k, layer);
        }
        Dialog::Move => {
            let here = s.lane_of(&feature.feature.id).map(|l| l.key());
            let mut list = col().w_full().px(16.0).gap(6.0);
            for lane in &s.lanes {
                let dest = lane.kind.clone();
                let current = here.as_deref() == Some(lane.key().as_str());
                let name = if current { format!("{} (here now)", lane.name) } else { lane.name.clone() };
                let mut b = Button::new(name)
                    .variant(ButtonVariant::Outline)
                    .disabled(busy || current)
                    .on_press(move |s: &mut State| move_to(s, dest.clone()));
                if let LaneKind::Stage(_) = lane.kind {
                    b = b.help(format!("{} · {}", lane.rule, lane.agent));
                }
                list = list.child(b.build(k).w_full().key(format!("move-{}", lane.key())));
            }
            // Moving is how a run starts by hand, so the dialog says so before anyone picks.
            let note = label("Entering a stage with an assigned agent starts that agent.", 12.0, 400.0, t.faint).wrap();
            dialog("move-dialog", "Move this card".into())
                .child(list.child(note))
                .child(row().w_full().padding(16.0).justify_end().child(Button::new("Cancel").variant(ButtonVariant::Ghost).on_press(close).build(k).key("dialog-cancel")))
                .build(k, layer);
        }
    }
}

fn reason_mut(s: &mut State) -> &mut TextEdit {
    match &mut s.card.dialog {
        Some(Dialog::Reject(r)) => r,
        _ => &mut s.card.scratch,
    }
}

fn reject(s: &mut State) {
    let Some(Dialog::Reject(reason)) = &s.card.dialog else { return };
    let reason = reason.text.trim().to_owned();
    let Some(id) = s.card.feature.clone() else { return };
    if reason.is_empty() {
        s.card.dialog = None;
        data::act(s, &id, Action::Reject);
    } else {
        act(s, move |c| c.reject_feature(&id, Some(&reason)).map(drop));
    }
}

fn move_to(s: &mut State, dest: LaneKind) {
    let Some(id) = s.card.feature.clone() else { return };
    act(s, move |c| match dest {
        LaneKind::Backlog => c.move_feature(&id, None).map(drop),
        LaneKind::Stage(stage) => c.move_feature(&id, Some(&stage)).map(drop),
        LaneKind::Completed => c.finish_feature(&id).map(drop),
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deleting_never_says_an_unpushed_branch_survives() {
        assert_eq!(delete_consequences(None, &[], &[]), "Deletes the card. This cannot be undone.");
        let run: CardRunRow = serde_json::from_value(serde_json::json!({"id": "r1", "status": "succeeded", "agentProfileId": "p1", "costUsd": 0.5})).unwrap();
        let text = delete_consequences(Some("feat/x"), std::slice::from_ref(&run), &[]);
        assert!(text.contains("Its sandbox goes too, with any commits on feat/x that were never pushed."), "{text}");
        assert!(!text.contains("stays") && !text.contains("stay on"), "{text}");
        let text = delete_consequences(Some("feat/x"), &[run], &[7, 8]);
        assert!(text.contains("PR #7, PR #8 stay open on GitHub, and Bento stops tracking them."), "{text}");
    }
}
