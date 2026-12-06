//! The New card chat: Bento asks what the card should do, and one message answers. Its first
//! line names the card. The card goes to the backlog, or an agent starts on it now; either way
//! the board comes back with the new card open.

use bento_client::{NewSession, StartedSession};
use rune::{El, KeyEvent, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Kit, SegmentedControl, Select, TextArea, TextInput};

use crate::data::{self, err};
use crate::metal;
use crate::pages::sessions::{HARNESSES, starting_model};
use crate::screens::card::{Msg, StartNow};
use crate::screens::parts::key;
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
    !form.busy && !form.parts().0.is_empty() && (!now.on || !now.model.text.trim().is_empty())
}

pub fn close(s: &mut State) {
    if s.new_card.as_ref().is_some_and(|f| !f.busy) {
        s.new_card = None;
    }
}

fn submit(s: &mut State) {
    if !ready(s) {
        return;
    }
    if !s.card.start_now.on {
        data::create_card(s);
        return;
    }
    let Some(project) = s.project.clone() else { return };
    let Some(form) = s.new_card.as_mut() else { return };
    let (title, _) = form.parts();
    // The agent works from everything that was written, the title line included.
    let prompt = form.message.text.trim().to_owned();
    form.busy = true;
    form.error = None;
    let now = &s.card.start_now;
    let input = NewSession { cli: now.cli.to_owned(), model: now.model.text.trim().to_owned(), prompt, title: Some(title) };
    if !s.conn.spawn(move |c| Msg::SessionStarted(c.start_session(&project, &input).map_err(err)))
        && let Some(form) = s.new_card.as_mut()
    {
        form.busy = false;
    }
}

pub fn session_started(s: &mut State, result: Result<StartedSession, String>) {
    match result {
        Ok(started) => {
            s.new_card = None;
            data::refetch_board(s);
            data::select_card(s, &started.feature_id);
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

/// The card the message makes, drawn as it will sit on the board.
fn preview(title: &str, place: &str, t: &Tokens) -> El {
    col()
        .key("new-card-preview")
        .w(248.0)
        .padding(12.0)
        .gap(8.0)
        .radius(10.0)
        .border(1.0, t.line)
        .child(label(title.to_owned(), 13.0, 500.0, t.text).wrap())
        .child(row().child(
            row()
                .h(20.0)
                .px(8.0)
                .gap(6.0)
                .radius(10.0)
                .center_y()
                .border(1.0, t.line)
                .child(el().size(7.0, 7.0).radius(3.5).fill(t.idle))
                .child(label(place.to_owned(), 11.0, 450.0, t.dim)),
        ))
}

pub fn view(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(form) = &s.new_card else { return el() };
    let go = |s: &mut State, _: &mut Tx| submit(s);
    let now = &s.card.start_now;
    let question = row()
        .key("new-card-question")
        .w_full()
        .gap(12.0)
        .items_start()
        .child(avatar(t))
        .child(col().gap(4.0).child(label("Bento", 11.5, 600.0, t.dim)).child(label("What should this card do?", 20.0, 600.0, t.text)));
    let message = TextArea::new(&form.message)
        .label("What should this card do?")
        .placeholder("Add a rate limit to the public API")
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
        let model = TextInput::new(&now.model)
            .label("Model")
            .placeholder("Model id")
            .width(Some(190.0))
            .disabled(form.busy)
            .on_edit(|s: &mut State| &mut start_now(s).model)
            .on_submit(go)
            .build(k)
            .key("new-card-model");
        controls = controls.child(harness).child(model);
    }
    let send = if now.on { "Start" } else { "Add card" };
    controls = controls.child(spacer()).child(key(send, metal::KEY, t, ready(s).then_some(go)).key("new-card-add"));
    let composer = col()
        .key("new-card-composer")
        .w_full()
        .padding(12.0)
        .gap(10.0)
        .radius(12.0)
        .fill(t.bg)
        .border(1.0, t.line)
        .child(message)
        .child(controls);
    let (title, _) = form.parts();
    let mut column = col().key("new-card-column").w_full().max_w(680.0).gap(18.0).child(question);
    if !title.is_empty() {
        column = column.child(preview(&title, if now.on { now_label(now) } else { "Backlog" }, t));
    }
    column = column.child(composer);
    if let Some(e) = &form.error {
        column = column.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("new-card-error"));
    }
    let hint = if form.busy { "Adding the card…" } else { "⌘↩ to send" };
    column = column.child(row().w_full().justify_end().child(label(hint, 11.5, 400.0, t.faint)));
    col().key("new-card").w_full().h_full().center().padding(24.0).child(column)
}

fn now_label(now: &StartNow) -> &'static str {
    HARNESSES.iter().find(|h| h.0 == now.cli).map_or(now.cli, |h| h.1)
}
