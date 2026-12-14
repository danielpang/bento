use bento_client::{ChatThread, ProjectChat, ThreadState};
use rune::{Cx, El, ScrollSpec, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Kit, Select, TextArea};

use super::{Form, Pick, SAME_AGENT, THREADS_AT_ONCE, form_mut};
use crate::icons;
use crate::metal::{self, orb};
use crate::pages::sessions::view::{composer, harness_name, session};
use crate::pages::sessions::{HARNESSES, ago, now_unix};
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

const SIDE_W: f32 = 320.0;

fn centered(body: El) -> El {
    col().key("project").w_full().h_full().center().gap(10.0).padding(24.0).child(body)
}

fn note(text: &str, t: &Tokens) -> El {
    label(text.to_owned(), 12.5, 400.0, t.faint).wrap()
}

pub fn view(s: &State, _cx: &mut Cx<State>, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.chat;
    if p.hidden {
        return centered(
            col()
                .gap(6.0)
                .items_center()
                .max_w(440.0)
                .child(label("The project chat is a beta feature.", 14.0, 600.0, t.text))
                .child(note("Turn on \"Try beta and experimental features\" under Settings, Local server, and start Bento again.", t)),
        );
    }
    let Some(chat) = &p.chat else {
        return match &p.error {
            Some(e) => {
                let retry = Button::new("Try again").variant(ButtonVariant::Neutral).on_press(|s: &mut State| {
                    s.chat.error = None;
                    super::refresh(s);
                });
                centered(
                    col()
                        .gap(8.0)
                        .items_center()
                        .child(label("Could not load the project's chat.", 14.0, 600.0, t.text))
                        .child(label(e.clone(), 12.5, 400.0, t.dim).wrap().selectable(true).max_w(480.0))
                        .child(retry.build(k).key("project-retry")),
                )
            }
            None => centered(label("Loading the project's chat.", 13.0, 400.0, t.faint)),
        };
    };
    let main = match (&p.page.open, &p.page.compose) {
        (Some(o), _) => session(s, o, t, k),
        (None, Some(c)) => composer(s, c, true, "What are we working on?", t, k, layer),
        _ => centered(label("Loading the project's chat.", 13.0, 400.0, t.faint)),
    };
    let side = match &p.form {
        Some(f) => settings(s, f, chat, t, k, layer),
        None => threads(chat, t),
    };
    row()
        .key("project")
        .w_full()
        .h_full()
        .child(col().key("project-chat").grow(1.0).shrink().min_w(0.0).h_full().child(main))
        .child(side.w(SIDE_W).h_full().border_sides([0.0, 0.0, 0.0, 1.0], t.line))
}

/// The order a person reads the list in: what waits on them first.
const GROUPS: [(ThreadState, &str); 6] = [
    (ThreadState::NeedsYou, "Needs you"),
    (ThreadState::Working, "Working"),
    (ThreadState::ReviewReady, "Ready for review"),
    (ThreadState::Waiting, "Waiting for a message"),
    (ThreadState::Idle, "Idle"),
    (ThreadState::Done, "Done"),
];

fn threads(chat: &ProjectChat, t: &Tokens) -> El {
    let now = now_unix();
    let mut list = col().key("project-threads").w_full().gap(2.0).px(8.0).pt(12.0).pb(12.0);
    list = list.child(
        row()
            .w_full()
            .px(10.0)
            .pb(4.0)
            .center_y()
            .child(label("Threads", 13.0, 600.0, t.text))
            .child(spacer())
            .child(label(format!("up to {} at once", chat.max_threads), 11.5, 400.0, t.faint)),
    );
    if chat.waiting_for_person {
        list = list.child(
            col()
                .key("project-held")
                .w_full()
                .my(6.0)
                .padding(10.0)
                .radius(8.0)
                .fill(t.panel)
                .border(1.0, t.line)
                .child(note("The coordinator has taken many turns without you, so it is holding its threads' reports. Send it a message to hear them.", t)),
        );
    }
    if chat.threads.is_empty() {
        list = list.child(col().w_full().px(10.0).pt(8.0).child(note("No threads yet. Ask for a change and the coordinator starts a thread for it.", t)));
    }
    for (state, name) in GROUPS {
        let rows: Vec<&ChatThread> = chat.threads.iter().filter(|x| x.state == state).collect();
        if rows.is_empty() {
            continue;
        }
        list = list.child(
            el().key(format!("project-group-{name}")).pt(14.0).pb(4.0).px(10.0).child(label(format!("{name} · {}", rows.len()), 11.0, 500.0, t.faint)),
        );
        for thread in rows {
            list = list.child(thread_row(thread, now, t));
        }
    }
    col().key("project-side").scroll(ScrollSpec { stick_bottom: false }).child(list)
}

fn mark(state: ThreadState, t: &Tokens) -> El {
    let dot = |c| el().size(7.0, 7.0).radius(3.5).fill(c);
    match state {
        ThreadState::Working => orb(metal::CHROME, 1.0, 10.0),
        ThreadState::NeedsYou => orb(metal::GOLD, 0.0, 10.0),
        ThreadState::ReviewReady | ThreadState::Done => dot(t.succeeded),
        ThreadState::Waiting => dot(t.running),
        ThreadState::Idle => dot(t.idle),
    }
}

fn thread_row(x: &ChatThread, now: i64, t: &Tokens) -> El {
    let id = x.id.clone();
    let time = x.last_activity_at.as_deref().map(|at| ago(at, now)).unwrap_or_default();
    let top = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(el().w(12.0).center().child(mark(x.state, t)))
        .child(label(x.title.clone(), 13.0, 500.0, t.text).truncate().grow(1.0).shrink())
        .child(label(time, 11.5, 400.0, t.faint));
    let who = x.agent.as_ref().map_or("No agent yet".to_owned(), |a| harness_name(&a.cli).to_owned());
    let mut facts = vec![who];
    if let Some(pr) = x.pr_number {
        facts.push(format!("PR #{pr}"));
    }
    if !x.started_by_coordinator {
        facts.push("started by you".to_owned());
    }
    let mut body = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(top);
    // What it needs: the question it asked, or how it failed.
    if let Some(detail) = x.detail.as_ref().filter(|_| x.state == ThreadState::NeedsYou) {
        body = body.child(label(detail.clone(), 12.0, 400.0, t.text).wrap().max_lines(3).pl(20.0));
    }
    body = body.child(label(facts.join(" · "), 11.5, 400.0, t.dim).truncate().pl(20.0));
    row()
        .key(format!("project-thread-{}", x.id))
        .w_full()
        .px(10.0)
        .py(9.0)
        .radius(8.0)
        .role("button")
        .label(x.title.clone())
        .help("Open this thread's conversation")
        .focusable(true)
        .pressable(t)
        .hover_fill(t.text.alpha(0.04))
        .on_press(move |s: &mut State| super::open_thread(s, &id))
        .child(body)
}

fn field(name: &str, help: &str, control: El, t: &Tokens) -> El {
    let mut c = col().w_full().gap(6.0).child(label(name.to_owned(), 12.0, 550.0, t.text));
    if !help.is_empty() {
        c = c.child(note(help, t));
    }
    c.child(control)
}

#[allow(clippy::too_many_arguments, reason = "one agent picker of a form")]
fn agent(
    s: &State,
    key: &str,
    pick: &Pick,
    busy: bool,
    labels: &[&str],
    harness: (fn(&mut State) -> &mut bool, fn(&mut State, &str)),
    models: (fn(&mut State) -> &mut rune_kit::ComboboxState, fn(&mut State, &str)),
    k: &Kit,
    layer: &mut Vec<El>,
) -> El {
    let (open, choose) = harness;
    let (state, model) = models;
    let select = Select::new(format!("{key}-harness"), labels)
        .label("Harness")
        .current(Some(pick.label()))
        .open(pick.open)
        .width(SIDE_W - 32.0)
        .disabled(busy)
        .on_toggle(move |s: &mut State| *open(s) ^= true)
        .on_close(move |s: &mut State| *open(s) = false)
        .on_choose(move |s: &mut State, v: &str, _: &mut Tx| choose(s, v))
        .build(k, layer);
    let picker = crate::screens::model_picker::picker(
        &format!("{key}-model"),
        s,
        pick.cli,
        pick.model.text.trim(),
        &pick.models,
        state,
        SIDE_W - 32.0,
        busy,
        move |s: &mut State, v: &str, _: &mut Tx| model(s, v),
        k,
        layer,
    );
    col().w_full().gap(6.0).child(select).child(picker)
}

fn thread_pick(s: &mut State) -> &mut Pick {
    form_mut(s).thread.as_mut().expect("threads have an agent of their own")
}

fn settings(s: &State, f: &Form, chat: &ProjectChat, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let harnesses: Vec<&str> = HARNESSES.iter().map(|h| h.1).collect();
    let coordinator = agent(
        s,
        "chat-coordinator",
        &f.coordinator,
        f.busy,
        &harnesses,
        (|s| &mut form_mut(s).coordinator.open, super::pick_coordinator),
        (|s| &mut form_mut(s).coordinator.models, |s, v| form_mut(s).coordinator.model = TextEdit::new(v)),
        k,
        layer,
    );
    let with_same: Vec<&str> = std::iter::once(SAME_AGENT).chain(harnesses.iter().copied()).collect();
    let threads = match &f.thread {
        Some(pick) => agent(
            s,
            "chat-thread",
            pick,
            f.busy,
            &with_same,
            (|s| &mut thread_pick(s).open, super::pick_thread),
            (|s| &mut thread_pick(s).models, |s, v| thread_pick(s).model = TextEdit::new(v)),
            k,
            layer,
        ),
        None => Select::new("chat-thread-harness", &with_same)
            .label("Harness")
            .current(Some(SAME_AGENT))
            .open(f.thread_open)
            .width(SIDE_W - 32.0)
            .disabled(f.busy)
            .on_toggle(|s: &mut State| form_mut(s).thread_open ^= true)
            .on_close(|s: &mut State| form_mut(s).thread_open = false)
            .on_choose(|s: &mut State, v: &str, _: &mut Tx| super::pick_thread(s, v))
            .build(k, layer),
    };
    let count = f.max_threads.to_string();
    let at_once = Select::new("chat-max-threads", &THREADS_AT_ONCE)
        .label("Threads at once")
        .current(Some(count.as_str()))
        .open(f.max_open)
        .width(90.0)
        .disabled(f.busy)
        .on_toggle(|s: &mut State| form_mut(s).max_open ^= true)
        .on_close(|s: &mut State| form_mut(s).max_open = false)
        .on_choose(|s: &mut State, v: &str, _: &mut Tx| {
            let f = form_mut(s);
            f.max_open = false;
            f.max_threads = v.parse().unwrap_or(f.max_threads);
        })
        .build(k, layer);
    let instructions = TextArea::new(&f.instructions)
        .label("Instructions")
        .placeholder("How to split work, what to check before a pull request, when to ask you.")
        .width(None)
        .auto_grow(4, 10)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).instructions)
        .build(k)
        .key("chat-instructions");
    let save = Button::new(if f.busy { "Saving…" } else { "Save" }).variant(ButtonVariant::Neutral).disabled(!f.ready()).on_press(super::save);
    let cancel = Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(f.busy).on_press(super::toggle_form);
    // A started chat keeps its session, so a new agent cannot read what was said.
    let coordinator_help = if chat.feature_id.is_some() {
        "The agent you talk to. Changing it starts it fresh: it keeps the threads, and not what was said in the chat."
    } else {
        "The agent you talk to. It reads the code and hands work to threads."
    };
    let mut form = col()
        .key("project-settings")
        .w_full()
        .padding(16.0)
        .gap(18.0)
        .child(label("Chat settings", 13.0, 600.0, t.text))
        .child(field("Coordinator", coordinator_help, coordinator, t))
        .child(field("Threads", "The agent each new thread runs on.", threads, t))
        .child(field("Threads at once", "A thread past this number waits until another finishes.", at_once, t))
        .child(field("Instructions", "Standing rules the coordinator follows in every message.", instructions, t));
    if let Some(e) = &f.error {
        form = form.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("chat-settings-error"));
    }
    form = form.child(row().w_full().gap(8.0).child(spacer()).child(cancel.build(k).key("chat-cancel")).child(save.build(k).key("chat-save")));
    col().key("project-side").scroll(ScrollSpec { stick_bottom: false }).child(form)
}

pub fn toolbar(s: &State, _cx: &mut Cx<State>, _t: &Tokens, k: &Kit) -> Option<El> {
    s.chat.chat.as_ref()?;
    let name = if s.chat.form.is_some() { "Show threads" } else { "Chat settings" };
    Some(icons::button(&icons::SETTINGS, name).on_press(super::toggle_form).build(k).key("project-settings-toggle"))
}
