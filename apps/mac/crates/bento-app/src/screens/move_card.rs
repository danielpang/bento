//! The Move to machine sheet: where the card or workstream goes, what that
//! machine refuses, then the move's steps. One confirm;
//! cancellable until the destination has everything.

use bento_client::{CheckStatus, HandoffCheck, HandoffPlan};
use rune::{El, ScrollSpec, Tx, col, el, row};
use rune_kit::{Button, ButtonVariant, Dialog, Kit, Spinner};

use crate::handoff::{self, Phase, Sheet, Step};
use crate::icons;
use crate::placement;
use crate::screens::parts::{primary, tx};
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

/// The header's button: "Move to machine" for this Mac's card, "Move to this Mac" for another machine's.
pub fn button(s: &State, machine: Option<&str>, feature: &str, title: &str, key: &str, k: &Kit) -> Option<El> {
    if !placement::active(s) {
        return None;
    }
    let name = if machine.is_some() { "Move to this Mac" } else { "Move to machine" };
    let (machine, feature, title) = (machine.map(str::to_owned), feature.to_owned(), title.to_owned());
    Some(icons::button(&icons::MOVE, name).on_press(move |s: &mut State| handoff::open(s, machine.as_deref(), &feature, &title)).build(k).key(key.to_owned()))
}

/// What moves, in words: "card" or "workstream".
fn noun(m: &Sheet) -> &'static str {
    if m.workstream.is_some() {
        "workstream"
    } else if matches!(&m.plan, Some(Ok(p)) if !p.standalone) {
        "card"
    } else {
        "session"
    }
}

pub fn sheet(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let Some(m) = &s.moving else { return };
    let to = m.to.as_ref().map(|to| handoff::place_name(s, to.as_deref()));
    let dest = to.clone().unwrap_or_else(|| "another machine".into());
    let what = noun(m);
    let (title, description, body, buttons) = match &m.phase {
        Phase::Choosing => (format!("Move to {dest}"), None, choosing(s, m, &dest, t, k), choosing_buttons(m, &dest, t, k)),
        Phase::Waiting { stopping } => (
            "Moves when this turn ends".to_owned(),
            Some(format!("{} in the middle of a turn. The {what} moves to {dest} as soon as the turn ends.", who_is_working(m))),
            waiting(*stopping, t, k),
            waiting_buttons(*stopping, t, k),
        ),
        Phase::Moving(step) => (format!("Moving to {dest}"), Some(m.title.clone()), steps(Some(*step), m.cloning.as_deref(), &dest, t, k), moving_buttons(Some(*step), k)),
        Phase::Cancelling => (format!("Moving to {dest}"), Some(format!("Cancelling. The {what} stays where it was.")), steps(None, m.cloning.as_deref(), &dest, t, k), moving_buttons(None, k)),
        Phase::Failed(why) => (format!("Could not move to {dest}"), Some(format!("The {what} is still where it was, and works as before.")), failed(why, t), failed_buttons("Retry", t, k)),
        Phase::Unfinished(why) => (
            format!("Almost on {dest}"),
            Some(format!("The {what} is set up on {dest}, but {} could not be told it moved. Finish the move so only one copy takes work.", handoff::place_name(s, m.from.as_deref()))),
            failed(why, t),
            failed_buttons("Finish move", t, k),
        ),
    };
    let busy = matches!(m.phase, Phase::Moving(_) | Phase::Cancelling);
    let mut dialog = Dialog::new("move-card", title);
    if let Some(description) = description {
        dialog = dialog.description(description);
    }
    dialog
        .width(crate::theme::dialog::FORM)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(handoff::close)
        .child(body)
        .child(buttons)
        .build(k, layer);
}

/// Whose turn a move waits for, as the start of a sentence.
fn who_is_working(m: &Sheet) -> String {
    match &m.plan {
        Some(Ok(p)) if p.is_workstream() => match p.working_thread.as_deref() {
            Some("the chat") | None => "The chat's agent is".to_owned(),
            Some(thread) => format!("The agent of {thread} is"),
        },
        _ => "The agent is".to_owned(),
    }
}

fn plural(n: usize, one: &str, many: &str) -> String {
    if n == 1 { format!("1 {one}") } else { format!("{n} {many}") }
}

/// What moves, named first and set apart, then what the move carries.
fn subject(s: &State, m: &Sheet, dest: &str, t: &Tokens) -> El {
    let from = handoff::place_name(s, m.from.as_deref());
    let what = noun(m);
    let mut about = format!("{}{} on {from}", what[..1].to_uppercase(), &what[1..]);
    match &m.plan {
        Some(Ok(p)) if m.workstream.is_some() && !p.threads.is_empty() => about.push_str(&format!(" · {}", plural(p.threads.len(), "thread", "threads"))),
        Some(Ok(p)) if m.workstream.is_none() && p.turns > 0 => about.push_str(&format!(" · {}", plural(p.turns as usize, "run", "runs"))),
        _ => {}
    }
    let carries = if m.workstream.is_some() {
        format!("Moving this workstream to {dest} will transfer its chat, every thread, their files, the repository, and each branch with its uncommitted changes.")
    } else {
        format!("Moving this {what} to {dest} will transfer its conversation, files, repository, and branch with its uncommitted changes.")
    };
    col()
        .key("move-subject")
        .w_full()
        .gap(10.0)
        .child(
            row()
                .key("move-subject-name")
                .w_full()
                .radius(8.0)
                .fill(t.text.alpha(0.06))
                .clip_rounded(8.0)
                .child(el().w(3.0).h_full().fill(t.brand))
                .child(
                    col()
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .px(12.0)
                        .py(9.0)
                        .gap(2.0)
                        .child(label(m.title.clone(), 14.0, 600.0, t.text).wrap().selectable(true))
                        .child(label(about, 11.5, 400.0, t.faint)),
                ),
        )
        .child(label(carries, 12.5, 400.0, t.dim).wrap())
}

fn choosing(s: &State, m: &Sheet, dest: &str, t: &Tokens, k: &Kit) -> El {
    let mut body = col().key("move-body").w_full().px(16.0).gap(14.0).child(subject(s, m, dest, t)).child(places(s, m, t));
    let answer = match (&m.plan, &m.check) {
        (None, _) => waiting_line("move-reading", &format!("Reading the {} on {}", noun(m), handoff::place_name(s, m.from.as_deref())), t, k),
        (Some(Err(e)), _) => item_row("move-plan-error", CheckStatus::Refused, e, t),
        (Some(Ok(p)), _) if p.refusal.is_some() => item_row("move-plan-refusal", CheckStatus::Refused, p.refusal.as_deref().unwrap_or_default(), t),
        (Some(Ok(_)), None) if m.to.is_some() => waiting_line("move-asking", &format!("Asking {}", handoff::place_name(s, m.to.clone().flatten().as_deref())), t, k),
        (Some(Ok(_)), None) => el(),
        (Some(Ok(_)), Some(Err(e))) => item_row("move-check-error", CheckStatus::Refused, e, t),
        (Some(Ok(p)), Some(Ok(c))) => refusals(p, c, t),
    };
    if let Some(Ok(p)) = &m.plan
        && p.is_workstream()
        && p.refusal.is_none()
        && !p.threads.is_empty()
    {
        body = body.child(threads(p, t));
    }
    body = body.child(answer);
    col().key("move-scroll").w_full().shrink().min_h(0.0).scroll(ScrollSpec::default()).child(body)
}

/// The threads that go with a workstream, a few by name.
fn threads(plan: &HandoffPlan, t: &Tokens) -> El {
    const SHOWN: usize = 4;
    let mut list = col().key("move-threads").w_full().gap(6.0).padding(10.0).radius(8.0).fill(t.text.alpha(0.03));
    for (i, th) in plan.threads.iter().take(SHOWN).enumerate() {
        let (state, color) = if th.working {
            ("Working", t.running)
        } else if th.finished {
            ("Finished", t.faint)
        } else {
            ("Open", t.dim)
        };
        list = list.child(
            row()
                .key(format!("move-thread-{i}"))
                .w_full()
                .gap(8.0)
                .center_y()
                .child(label(th.title.clone(), 12.5, 450.0, t.text).truncate().grow(1.0).shrink().min_w(0.0))
                .child(label(state, 11.5, 450.0, color)),
        );
    }
    if plan.threads.len() > SHOWN {
        list = list.child(label(format!("and {} more", plan.threads.len() - SHOWN), 11.5, 400.0, t.faint).key("move-threads-more"));
    }
    list
}

/// Every place the card can go, one row each; a place that cannot take it says why.
fn places(s: &State, m: &Sheet, t: &Tokens) -> El {
    let mut list = col().key("move-places").w_full().gap(2.0).padding(4.0).radius(8.0).border(1.0, t.line);
    for (i, (place, name, why)) in handoff::destinations(s, m.from.as_deref()).into_iter().enumerate() {
        let picked = m.to.as_ref() == Some(&place);
        let glyph = if place.is_some() { &icons::SERVER } else { &icons::LAPTOP };
        let note = why.clone().unwrap_or_else(|| match &place {
            Some(id) => s.machines.version_note(id).unwrap_or_else(|| match s.project.as_deref().and_then(|p| placement::counterpart(s, id, p)) {
                Some(_) => "Has this project".into(),
                None => "Clones the project there first".into(),
            }),
            None => "Your own Bento".into(),
        });
        let mut line = row()
            .key(format!("move-place-{i}"))
            .w_full()
            .px(10.0)
            .py(8.0)
            .gap(10.0)
            .radius(6.0)
            .center_y()
            .child(rune::icon(glyph, 14.0).color(if why.is_some() { t.faint } else { t.dim }))
            .child(
                col()
                    .grow(1.0)
                    .shrink()
                    .min_w(0.0)
                    .gap(2.0)
                    .child(label(name.clone(), 13.0, 500.0, if why.is_some() { t.faint } else { t.text }).truncate())
                    .child(label(note, 11.5, 400.0, if why.is_some() { t.failed } else { t.faint }).wrap()),
            );
        if picked {
            line = line.child(rune::icon(&icons::CHECK, 13.0).color(t.text)).fill(t.text.alpha(0.07));
        }
        line = line.role("radio").label(name).help(why.clone().unwrap_or_default());
        if why.is_none() && !picked {
            line = line.focusable(true).pressable(t).hover_fill(t.text.alpha(0.04)).on_press(move |s: &mut State| handoff::pick(s, place.clone()));
        } else if why.is_some() {
            line = line.opacity(0.7);
        }
        list = list.child(line);
    }
    list
}

/// Only what stops the move is said here: the rest it simply does.
fn refusals(plan: &HandoffPlan, check: &HandoffCheck, t: &Tokens) -> El {
    let mut items = col().key("move-check").w_full().gap(8.0);
    for (n, i) in check.items.iter().filter(|i| i.status == CheckStatus::Refused).enumerate() {
        items = items.child(item_row(&format!("move-item-{n}"), i.status, &i.message, t));
    }
    if check.already_here {
        let words = if plan.is_workstream() { "The workstream is already there." } else { "The card is already there." };
        items = items.child(item_row("move-already", CheckStatus::Ok, words, t));
    }
    items
}

fn item_row(key: &str, status: CheckStatus, message: &str, t: &Tokens) -> El {
    let mark = match status {
        CheckStatus::Ok => rune::icon(&icons::CHECK, 12.0).color(t.succeeded),
        CheckStatus::Warning => el().size(7.0, 7.0).radius(3.5).fill(t.gated),
        CheckStatus::Refused => rune::icon(&icons::CLOSE, 12.0).color(t.failed),
    };
    let color = if status == CheckStatus::Refused { t.failed } else { t.text };
    row()
        .key(key.to_owned())
        .w_full()
        .gap(10.0)
        .child(col().w(14.0).h(18.0).center().child(mark))
        .child(label(message.to_owned(), 12.5, 400.0, color).wrap().selectable(true).grow(1.0).shrink())
}

fn waiting_line(key: &str, words: &str, t: &Tokens, k: &Kit) -> El {
    row()
        .key(key.to_owned())
        .w_full()
        .gap(10.0)
        .center_y()
        .child(Spinner::new().size(12.0).color(t.dim).build(k).key(format!("{key}-spinner")))
        .child(label(words.to_owned(), 12.5, 400.0, t.dim))
}

fn choosing_buttons(m: &Sheet, dest: &str, t: &Tokens, k: &Kit) -> El {
    let ready = handoff::ready(m);
    footer()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).on_press(handoff::close).build(k).key("move-cancel"))
        .child(primary(&format!("Move to {dest}"), t, ready, tx(handoff::confirm)).key("move-confirm"))
}

fn footer() -> El {
    row().w_full().padding(16.0).gap(8.0).center_y().justify_end()
}

fn waiting(stopping: bool, t: &Tokens, k: &Kit) -> El {
    let words = if stopping { "Stopping the agent" } else { "Waiting for the turn to end" };
    col().key("move-body").w_full().px(16.0).child(waiting_line("move-waiting", words, t, k))
}

fn waiting_buttons(stopping: bool, t: &Tokens, k: &Kit) -> El {
    footer()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).on_press(handoff::cancel).build(k).key("move-cancel"))
        .child(primary("Stop and move now", t, !stopping, tx(handoff::stop_and_move)).key("move-stop"))
}

/// The move's steps, the current one spinning. None is a move being cancelled.
fn steps(step: Option<Step>, cloning: Option<&str>, dest: &str, t: &Tokens, k: &Kit) -> El {
    // A move that cloned keeps the clone as its first step.
    let cloned = usize::from(cloning.is_some() || step == Some(Step::Cloning));
    let at = match step {
        Some(Step::Cloning) => 0,
        Some(Step::Saving) => cloned,
        Some(Step::Sending(_)) => cloned + 1,
        Some(Step::SettingUp | Step::HandingOver) => cloned + 2,
        None => cloned + 3,
    };
    let sending = match step {
        Some(Step::Sending(n)) => format!("Sending, {} so far", handoff::size_words(n)),
        _ => "Sending".to_owned(),
    };
    let mut names = vec!["Saving work".to_owned(), sending, format!("Setting up on {dest}")];
    if cloned == 1 {
        let words = if step == Some(Step::Cloning) { cloning.map(str::to_owned) } else { None };
        names.insert(0, words.unwrap_or_else(|| format!("Cloning the project on {dest}")));
    }
    let mut list = col().key("move-body").w_full().px(16.0).gap(10.0);
    for (i, name) in names.into_iter().enumerate() {
        let key = format!("move-step-{i}");
        let (mark, color) = if step.is_none() {
            (el().size(7.0, 7.0).radius(3.5).fill(t.idle), t.faint)
        } else if i < at {
            (rune::icon(&icons::CHECK, 12.0).color(t.succeeded), t.dim)
        } else if i == at {
            (Spinner::new().size(12.0).color(t.text).build(k).key(format!("{key}-spinner")), t.text)
        } else {
            (el().size(7.0, 7.0).radius(3.5).fill(t.line), t.faint)
        };
        list = list.child(row().key(key).w_full().gap(10.0).center_y().child(col().w(14.0).h(18.0).center().child(mark)).child(label(name, 13.0, if i == at { 500.0 } else { 400.0 }, color)));
    }
    list
}

fn moving_buttons(step: Option<Step>, k: &Kit) -> El {
    let can = step.is_some_and(Step::cancellable);
    let mut cancel = Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(!can).on_press(handoff::cancel).build(k).key("move-cancel");
    if !can {
        cancel = cancel.help("The other machine has everything it needs. It finishes in a moment.");
    }
    footer().child(cancel)
}

fn failed(why: &str, t: &Tokens) -> El {
    col().key("move-body").w_full().px(16.0).child(item_row("move-error", CheckStatus::Refused, why, t))
}

fn failed_buttons(again: &str, t: &Tokens, k: &Kit) -> El {
    footer()
        .child(Button::new("Close").variant(ButtonVariant::Ghost).on_press(handoff::close).build(k).key("move-close"))
        .child(primary(again, t, true, |s: &mut State, _: &mut Tx| handoff::retry(s)).key("move-retry"))
}

pub const SCENES: &[crate::pages::Scene] = &[
    ("move/check-clean", |s| scene(s, Phase::Choosing, clean())),
    ("move/check-warnings", |s| scene(s, Phase::Choosing, warnings())),
    ("move/refused", |s| scene(s, Phase::Choosing, refused())),
    ("move/cloning", |s| {
        scene(s, Phase::Moving(Step::Cloning), clean());
        if let Some(m) = s.moving.as_mut() {
            m.cloning = Some("Cloning bento on devbox: receiving objects 45%".into());
        }
    }),
    ("move/clone-failed", |s| {
        let why = "This machine has no git credentials that can read the repository. Check the address, then give the machine access: sign in with gh auth login, or add its SSH key to your git host.";
        scene(s, Phase::Failed(handoff::clone_failed("devbox", why)), clean())
    }),
    ("move/moving", |s| scene(s, Phase::Moving(Step::Sending(18_400_000)), clean())),
    ("move/setting-up", |s| scene(s, Phase::Moving(Step::SettingUp), clean())),
    ("move/failed", |s| {
        scene(s, Phase::Failed("devbox refused the archive: the bundle for bento does not hold the commit the card is on. (HTTP 400)".into()), clean())
    }),
    ("move/unfinished", |s| scene(s, Phase::Unfinished("Bento cannot reach this Mac's server right now.".into()), clean())),
    ("move/waiting", |s| scene(s, Phase::Waiting { stopping: false }, clean())),
    ("move/to-this-mac", |s| {
        crate::pages::sessions::scenes::moved_list(s);
        let mut check = clean();
        for i in &mut check.items {
            i.message = i.message.replace("on devbox", "on this Mac");
        }
        handoff::fixture(s, Some("devbox"), None, Phase::Choosing, plan(), Some(check));
    }),
    ("move/after", crate::pages::sessions::scenes::moved_list),
    ("move/workstream-check", |s| workstream_scene(s, Phase::Choosing)),
    ("move/workstream-waiting", |s| workstream_scene(s, Phase::Waiting { stopping: false })),
    ("move/workstream-moving", |s| workstream_scene(s, Phase::Moving(Step::Sending(6_300_000)))),
    ("move/workstream-stale", |s| {
        workstream_scene(
            s,
            Phase::Failed(
                "The workstream was used again where it was before the move finished, so it stays there. The copy on devbox was set aside, and only points here now."
                    .into(),
            ),
        )
    }),
    ("move/pointer", |s| {
        crate::pages::sessions::scenes::machines_open(s);
        if let Some(d) = s.sessions.open.as_mut().and_then(|o| o.detail.as_mut()) {
            d.feature.moved_to = Some("devbox".into());
        }
    }),
];

fn workstream_scene(s: &mut State, phase: Phase) {
    crate::pages::project::scenes::workstreams_on_machines(s);
    let mut plan = workstream_plan();
    if matches!(phase, Phase::Waiting { .. }) {
        plan.agent_working = true;
        plan.working_thread = Some("Retry failed webhook deliveries".into());
    }
    handoff::fixture(s, None, Some("devbox"), phase, plan, Some(workstream_check()));
}

fn workstream_plan() -> HandoffPlan {
    let thread = |id: &str, title: &str, finished: bool, working: bool| {
        serde_json::json!({"featureId": id, "title": title, "status": if finished { "done" } else { "active" }, "finished": finished, "working": working,
            "agent": {"name": "Codex", "cli": "codex", "model": "gpt-5-codex"}, "carriesBranch": !finished})
    };
    serde_json::from_value(serde_json::json!({
        "kind": "workstream", "sessionId": "s1", "featureId": "coordinator", "title": "Public API launch", "standalone": true, "stage": null,
        "refusal": null, "agentWorking": false, "workingThread": null, "version": "0.9.4", "migrations": 91, "format": 2,
        "agent": {"name": "Claude Code", "cli": "claude-code", "model": "claude-fable-5-2"},
        "profiles": [{"name": "Claude Code", "cli": "claude-code"}, {"name": "Codex", "cli": "codex"}], "stages": [], "mcpServers": [],
        "sessionRecord": true, "turns": 6,
        "threads": [
            thread("t1", "Rate limit the public API", false, false),
            thread("t2", "Retry failed webhook deliveries", false, true),
            thread("t3", "Paginate the projects list", false, false),
            thread("t4", "Fix the double redirect after login", false, false),
            thread("t6", "Rename stage gate copy", true, false),
        ],
        "context": {"goal": "0a1b", "instructions": null, "memory": "2c3d", "links": 2, "files": []},
        "repositories": [{"name": "bento", "key": "github.com/acme/bento", "branch": "bento/coordinator-1f2a", "head": "a1b2c3", "base": "d4e5f6",
            "bundleBytes": 6_300_000, "fullBundleBytes": 312_000_000u64, "dirtyFiles": 3, "bases": ["d4e5f6"], "cards": []}]
    }))
    .expect("fixture shape")
}

fn workstream_check() -> HandoffCheck {
    check(true, 6_300_000, &[
        ("ok", "The project is on devbox."),
        ("ok", "bento is on devbox."),
        ("ok", "3 uncommitted files travel as they are."),
        ("ok", "5 threads move with the chat, 1 of them finished."),
        ("warning", "devbox has its own project memory, which this workstream will use there."),
        ("ok", "Claude Code is installed and signed in on devbox."),
        ("ok", "Codex is installed and signed in on devbox."),
        ("ok", "The chat's agent session moves too, so it remembers the conversation."),
    ])
}

fn scene(s: &mut State, phase: Phase, check: HandoffCheck) {
    crate::pages::sessions::scenes::machines_open(s);
    handoff::fixture(s, None, Some("devbox"), phase, plan(), Some(check));
}

fn plan() -> HandoffPlan {
    serde_json::from_value(serde_json::json!({
        "featureId": "webhooks", "title": "Retry failed webhook deliveries", "standalone": true, "stage": null, "refusal": null,
        "agentWorking": false, "version": "0.9.4", "migrations": 90, "format": 1,
        "agent": {"name": "Software Engineer", "cli": "claude-code", "model": "claude-sonnet-5"},
        "profiles": [{"name": "Software Engineer", "cli": "claude-code"}], "stages": [], "mcpServers": ["linear"],
        "sessionRecord": true, "turns": 2,
        "repositories": [{"name": "bento", "key": "github.com/acme/bento", "branch": "bento/retry-failed-webhook-deliveries-1f2a", "head": "a1b2c3", "base": "d4e5f6", "bundleBytes": 41_200, "fullBundleBytes": 312_000_000u64, "dirtyFiles": 2}]
    }))
    .expect("fixture shape")
}

fn check(ok: bool, bytes: u64, items: &[(&str, &str)]) -> HandoffCheck {
    let items: Vec<_> = items.iter().map(|(status, message)| serde_json::json!({"kind": "card", "status": status, "message": message})).collect();
    serde_json::from_value(serde_json::json!({"ok": ok, "projectId": "devbox-bento", "fullBundle": [], "bytes": bytes, "alreadyHere": false, "replacesPointer": false, "items": items}))
        .expect("fixture shape")
}

fn clean() -> HandoffCheck {
    check(true, 41_200, &[
        ("ok", "The project is on devbox."),
        ("ok", "bento is on devbox."),
        ("ok", "2 uncommitted files in bento travel as they are."),
        ("ok", "Claude Code is installed and signed in on devbox."),
        ("ok", "The agent's own session moves too, so it remembers the conversation."),
    ])
}

fn warnings() -> HandoffCheck {
    check(true, 312_000_000, &[
        ("ok", "The project is on devbox."),
        ("warning", "bento on devbox lacks the commit the branch starts from, so its whole history travels (297.5 MB)."),
        ("warning", "linear is not set up on devbox, so the agent works without it."),
        ("ok", "Claude Code is installed and signed in on devbox."),
        ("warning", "The agent starts a new session on devbox, given the conversation so far."),
    ])
}

fn refused() -> HandoffCheck {
    check(false, 41_200, &[
        ("ok", "The project is on devbox."),
        ("ok", "bento is on devbox."),
        ("refused", "Claude Code is not signed in on devbox. Sign in there, then try again."),
    ])
}
