//! The drawer's actions bar and the dialogs behind Delete and Undo.

use bento_client::{CardRunRow, Client, RunStatus};
use rune::{El, Tx, row};
use rune_kit::{Button, ButtonVariant, Dialog as KitDialog, IconButtonVariant, Kit, Select};

use super::stop::{StopDoes, stop_help};
use super::{Dialog, Msg, pulls};
use crate::data::{self, Action, err};
use crate::icons;
use crate::model::{Card, Lane, LaneKind};
use crate::screens::menu;
use crate::state::State;

fn button(name: impl Into<String>, k: &Kit, busy: bool, f: impl Fn(&mut State, &mut Tx) + 'static) -> El {
    Button::new(name).variant(ButtonVariant::Neutral).disabled(busy).on_press(f).build(k)
}

fn action(id: &str, a: Action) -> impl Fn(&mut State, &mut Tx) + 'static {
    let id = id.to_owned();
    move |s: &mut State, _: &mut Tx| data::act(s, &id, a.clone())
}

fn open(d: fn() -> Dialog) -> impl Fn(&mut State, &mut Tx) + 'static {
    move |s: &mut State, _: &mut Tx| s.card.dialog = Some(d())
}

/// Runs `work` like any card action: the board refetches and the conversation
/// reloads when it answers.
fn act(s: &mut State, work: impl FnOnce(&Client) -> bento_client::Result<()> + Send + 'static) {
    let Some(feature) = s.card.feature.clone() else { return };
    s.busy = true;
    s.card.dialog = None;
    if !s.conn.spawn(move |c| data::Msg::Acted { result: work(&c).map_err(err), feature }) {
        s.busy = false;
    }
}


const LANE_SELECT: &str = "card-lane";

/// Files the card under the lane with this name. A label only: nothing starts.
fn file_under(s: &mut State, name: &str) {
    s.card.lane_open = false;
    let Some(dest) = s.lanes.iter().find(|l| l.name == name).map(|l| l.kind.clone()) else { return };
    let Some(id) = s.card.feature.clone() else { return };
    act(s, move |c| match dest {
        LaneKind::Backlog => c.set_lane(&id, None).map(drop),
        LaneKind::Stage(stage) => c.set_lane(&id, Some(&stage)).map(drop),
        LaneKind::Completed => c.finish_feature(&id).map(drop),
    });
}

pub fn actions(s: &State, c: &Card, k: &Kit, layer: &mut Vec<El>) -> El {
    let busy = s.busy;
    let Some(lane) = s.lane_of(&c.id) else { return row().key("actions").w_full() };
    let mut group = row().key("action-buttons").gap(8.0).flex_wrap().center_y().grow(1.0).shrink().min_w(0.0);
    if lane.kind == LaneKind::Completed {
        group = group.child(button("Reopen", k, busy, action(&c.id, Action::Reopen)).key("reopen"));
    } else {
        let names: Vec<&str> = s.lanes.iter().map(|l| l.name.as_str()).collect();
        let picker = Select::new(LANE_SELECT, &names)
            .label("Lane")
            .current(Some(lane.name.as_str()))
            .open(s.card.lane_open)
            .width(170.0)
            .disabled(busy)
            .on_toggle(|s: &mut State| s.card.lane_open = !s.card.lane_open)
            .on_close(|s: &mut State| s.card.lane_open = false)
            .on_choose(|s: &mut State, v: &str, _: &mut Tx| file_under(s, v))
            .build(k, layer);
        group = group.child(picker);
    }
    if s.card.feature.as_deref() == Some(&c.id)
        && let Some(pr) = pulls::create_pr_action(s, k)
    {
        group = group.child(pr);
    }
    let mut icon_row = row().key("action-icons").gap(4.0).center_y();
    if c.run_status.is_some_and(RunStatus::is_active) {
        icon_row = icon_row.child(stop_button(s, k));
    }
    let menu = menu::more("card-more", s.card.more, |s, open| s.card.more = open, more_actions(s, c, lane), k, layer);
    row().key("actions").w_full().gap(8.0).items_start().child(group).child(icon_row.child(menu))
}

fn stop_button(s: &State, k: &Kit) -> El {
    // Until the card's runs are read, Stop ends the run, which is always safe to offer.
    let does = if s.card.detail.is_some() { s.card.stop_does() } else { StopDoes::End };
    icons::button(&icons::STOP, "Stop")
        .variant(IconButtonVariant::Neutral)
        .disabled(s.busy || s.card.stopping || does == StopDoes::None)
        .help(stop_help(does, &s.card.turn))
        .on_press(|s: &mut State, tx: &mut Tx| super::stop(s, tx.clock()))
        .build(k)
        .key("stop")
}

/// The menu: undoing the last run, and deleting the card last.
fn more_actions(s: &State, c: &Card, lane: &Lane) -> Vec<menu::Action> {
    let busy = s.busy;
    let finished = lane.kind == LaneKind::Completed;
    let mut more = Vec::new();
    if !finished && s.card.latest_run().is_some_and(|r| r.checkpoint_id.is_some()) {
        more.push(menu::Action::new("rollback", "Undo this run", open(|| Dialog::Rollback)).disabled(busy));
    }
    // An agent on the card does not block a delete: Delete ends the run
    // first. A stopped live agent keeps its run active while it waits for a
    // message.
    let blocked = if s.card.load_failed {
        Some("Reopen the card first. This cannot be done while its details are missing.")
    } else {
        None
    };
    let loaded = s.card.detail.as_ref().is_some_and(|d| d.feature.id == c.id);
    more.push(menu::Action::new("delete", "Delete card…", open(|| Dialog::Delete)).danger().disabled(busy || !loaded || blocked.is_some()).note(blocked));
    more
}

/// Ends the card's active run, then deletes the card, because the server
/// refuses to delete a card with an active run. A run that ended meanwhile
/// answers 409, which is fine.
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

pub fn dialogs(s: &State, k: &Kit, layer: &mut Vec<El>) {
    let (Some(d), Some(feature)) = (&s.card.dialog, &s.card.detail) else { return };
    if !super::shows_drawer(s) || s.selected.as_deref() != Some(&feature.feature.id) {
        return;
    }
    let busy = s.busy;
    let dialog = |key: &str, title: String| KitDialog::new(key.to_owned(), title).width(crate::theme::dialog::CONFIRM).fit().open(true).close_disabled(busy).on_close(close);
    match d {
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
    }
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
