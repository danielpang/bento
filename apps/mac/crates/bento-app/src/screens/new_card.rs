//! The New card chat: one message makes the card, and its first line names
//! it. The card goes to the backlog, or an agent starts on it now.

use bento_client::{NewSession, StartedSession};
use rune::{El, KeyEvent, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Kit, SegmentedControl, Select, TextArea};

use crate::data::{self, err};
use crate::icons;
use crate::metal;
use crate::pages::sessions::{HARNESSES, starting_model};
use crate::pages::settings::agent_form;
use crate::screens::card::{Msg, StartNow};
use crate::screens::model_picker;
use crate::state::State;
use crate::theme::{Tokens, label};

fn start_now(s: &mut State) -> &mut StartNow {
    &mut s.card.start_now
}

fn message_mut(s: &mut State) -> &mut TextEdit {
    &mut s.new_card.as_mut().expect("the chat is open").message
}

fn ready(s: &State) -> bool {
    let Some(form) = &s.new_card else { return false };
    let now = &s.card.start_now;
    !form.busy && !form.parts().0.is_empty() && (!now.on || (!now.model.text.trim().is_empty() && (crate::placement::chosen(s).is_some() || !agent_form::tool_missing(s, now.cli))))
}

/// Opens the new card chat, and asks which agent CLIs are installed so a
/// missing one is said before sending.
pub fn open(s: &mut State) {
    s.new_card = Some(crate::state::NewCard::new());
    crate::pages::settings::agents::load_tools(s);
}

pub fn close(s: &mut State) {
    if s.new_card.as_ref().is_some_and(|f| !f.busy) {
        s.new_card = None;
    }
}

pub(crate) fn submit(s: &mut State) {
    if !ready(s) {
        return;
    }
    let now = &s.card.start_now;
    let cli = now.on.then_some(now.cli);
    let Some(target) = crate::placement::target(s, cli) else { return };
    let (machine, project) = match target {
        crate::placement::Target::On { machine, project } => (machine, project),
        crate::placement::Target::Refused(why) => {
            if let Some(form) = s.new_card.as_mut() {
                form.error = Some(why);
            }
            return;
        }
        crate::placement::Target::Provision(machine) => {
            let started = crate::placement::provision(s, &machine, crate::placement::After::Card);
            if let Some(form) = s.new_card.as_mut() {
                form.busy = started;
                form.error = (!started).then(|| "Could not start setting up the project there.".to_owned());
            }
            return;
        }
    };
    if !s.card.start_now.on {
        data::create_card(s, machine, project);
        return;
    }
    let Some(form) = s.new_card.as_mut() else { return };
    let (title, _) = form.parts();
    // The agent works from everything that was written, the title line included.
    let prompt = form.message.text.trim().to_owned();
    form.busy = true;
    form.error = None;
    let now = &s.card.start_now;
    let input = NewSession { cli: now.cli.to_owned(), model: now.model.text.trim().to_owned(), prompt, title: Some(title), attachments: Vec::new() };
    let client = crate::placement::client_for(s, machine.as_deref());
    if !s.conn.spawn_on(client, move |c| Msg::SessionStarted(machine, c.start_session(&project, &input).map_err(err)))
        && let Some(form) = s.new_card.as_mut()
    {
        form.busy = false;
    }
}

/// Setting the project up on the chosen machine failed: the form says so under the message.
pub fn provision_failed(s: &mut State) {
    if let Some(form) = s.new_card.as_mut() {
        form.busy = false;
    }
}

pub fn session_started(s: &mut State, machine: Option<String>, result: Result<StartedSession, String>) {
    match result {
        Ok(started) => {
            s.new_card = None;
            data::refetch_board(s);
            crate::placement::refresh_boards(s);
            data::select_card_on(s, machine.as_deref(), &started.feature_id);
        }
        Err(e) => {
            if let Some(form) = s.new_card.as_mut() {
                form.busy = false;
                form.error = Some(e);
            }
        }
    }
}

fn pick_harness(s: &mut State, name: &str) {
    let now = start_now(s);
    now.harness_open = false;
    if let Some(h) = HARNESSES.iter().find(|h| h.1 == name) {
        now.cli = h.0;
        now.model = TextEdit::new(starting_model(h.0, None));
        crate::pages::settings::agents::load_tools(s);
    }
}

fn escape(s: &mut State, ev: &KeyEvent, _: &mut Tx) -> bool {
    if ev.key != rune::Key::Escape {
        return false;
    }
    close(s);
    true
}

/// Bento's face: the orange square from the logo, with two eyes.
fn avatar(t: &Tokens) -> El {
    let eye = || el().size(5.0, 5.0).radius(2.5).fill(t.on_brand);
    row().size(30.0, 30.0).radius(9.0).gap(5.0).center().child(metal::face(metal::KEY, 0.0, 9.0)).child(eye()).child(eye())
}

pub(crate) fn question(text: &str, key: &str, t: &Tokens) -> El {
    row().key(key.to_owned()).w_full().gap(12.0).center_y().child(avatar(t)).child(label(text.to_owned(), 20.0, 600.0, t.text))
}

pub(crate) fn composer(key: &str, t: &Tokens) -> El {
    col().key(key.to_owned()).w_full().padding(12.0).gap(10.0).radius(12.0).fill(t.bg).border(1.0, t.line)
}

pub(crate) fn screen(key: &str, column: El) -> El {
    col().key(key.to_owned()).w_full().h_full().center().padding(24.0).child(column)
}

pub fn view(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(form) = &s.new_card else { return el() };
    let go = |s: &mut State, _: &mut Tx| submit(s);
    let now = &s.card.start_now;
    let message = TextArea::new(&form.message)
        .label("What should this card do?")
        .placeholder(crate::suggestions::pick(crate::suggestions::CARD, s))
        .plain()
        .width(None)
        .auto_grow(3, 12)
        .disabled(form.busy)
        .on_edit(message_mut)
        .on_submit(go)
        .on_key(escape)
        .build(k)
        .key("new-card-message");
    let mode = SegmentedControl::new(&["Add to backlog", "Start agent"], Some(usize::from(now.on)))
        .label("When the card is added")
        .fit()
        .on_pick(|s: &mut State, i: usize, _: &mut Tx| start_now(s).on = i == 1)
        .build(k)
        .key("new-card-start-now");
    let mut controls = row().w_full().gap(8.0).center_y().flex_wrap().child(mode);
    if now.on {
        let labels: Vec<&str> = HARNESSES.iter().map(|h| h.1).collect();
        let harness = Select::new("new-card-harness", &labels)
            .label("Harness")
            .current(Some(now_label(now)))
            .open(now.harness_open)
            .width(170.0)
            .disabled(form.busy)
            .on_toggle(|s: &mut State| start_now(s).harness_open = !start_now(s).harness_open)
            .on_close(|s: &mut State| start_now(s).harness_open = false)
            .on_choose(|s: &mut State, v: &str, _: &mut Tx| pick_harness(s, v))
            .build(k, layer);
        let model = model_picker::picker(
            "new-card-model",
            s,
            now.cli,
            now.model.text.trim(),
            &now.models,
            |s: &mut State| &mut start_now(s).models,
            170.0,
            form.busy,
            |s: &mut State, v: &str, _: &mut Tx| start_now(s).model = TextEdit::new(v),
            k,
            layer,
        );
        controls = controls.child(harness).child(model);
    }
    let machine = crate::screens::machine_picker::picker(s, "new-card-machine", now.on.then_some(now.cli), form.busy, t, k, layer);
    let missing = if now.on && crate::placement::chosen(s).is_none() { agent_form::missing_tool_note(s, now.cli, "new-card", crate::pages::sessions::not_installed, t, k) } else { None };
    let send = if now.on { "Start agent" } else { "Add card" };
    controls = controls.child(spacer()).child(icons::send(send, t, ready(s).then_some(go)).key("new-card-add"));
    let mut composer = composer("new-card-composer", t).child(message);
    if let Some(note) = missing {
        composer = composer.child(note);
    }
    if let Some(machine) = machine {
        composer = composer.child(row().key("new-card-where").w_full().gap(8.0).center_y().child(label("Runs on", 12.5, 450.0, t.faint)).child(machine));
    }
    if let Some(line) = crate::screens::machine_picker::progress(s, "new-card-machine-progress", now.on.then_some(now.cli), t, k) {
        composer = composer.child(line);
    }
    let composer = composer.child(controls);
    let mut column = col().w_full().max_w(680.0).gap(18.0).child(question("What should this card do?", "new-card-question", t)).child(composer);
    if let Some(e) = &form.error {
        column = column.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("new-card-error"));
    }
    column = column.child(row().w_full().justify_end().child(crate::screens::parts::send_hint(form.busy.then_some("Adding the card…"), t)));
    screen("new-card", column)
}

fn now_label(now: &StartNow) -> &'static str {
    HARNESSES.iter().find(|h| h.0 == now.cli).map_or(now.cli, |h| h.1)
}
