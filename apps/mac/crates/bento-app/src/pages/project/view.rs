use bento_client::{ChatFile, ChatLink, ChatThread, ProjectChat, ThreadState};
use rune::{Cx, El, ScrollSpec, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Kit, Select, TextArea, TextInput};

use super::{Form, Peek, Pick, SAME_AGENT, THREADS_AT_ONCE, form_mut};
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
        None => threads(chat, p.peek.as_ref(), p.closed_open, t, k),
    };
    row()
        .key("project")
        .w_full()
        .h_full()
        .child(col().key("project-chat").grow(1.0).shrink().min_w(0.0).h_full().child(main))
        .child(side.w(SIDE_W).h_full().border_sides([0.0, 0.0, 0.0, 1.0], t.line))
}

/// The order a person reads the list in: what waits on them first.
const GROUPS: [(ThreadState, &str); 5] = [
    (ThreadState::NeedsYou, "Needs you"),
    (ThreadState::Working, "Working"),
    (ThreadState::ReviewReady, "Ready for review"),
    (ThreadState::Waiting, "Waiting for a message"),
    (ThreadState::Idle, "Idle"),
];

fn threads(chat: &ProjectChat, peek: Option<&Peek>, closed_open: bool, t: &Tokens, k: &Kit) -> El {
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
    if let Some(c) = context(chat, t) {
        list = list.child(c);
    }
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
            list = list.child(thread_row(thread, peek.filter(|p| p.thread == thread.id), now, t, k));
        }
    }
    let closed: Vec<&ChatThread> = chat.threads.iter().filter(|x| x.state == ThreadState::Done).collect();
    if !closed.is_empty() {
        list = list.child(
            row()
                .key("project-closed")
                .w_full()
                .mt(14.0)
                .px(10.0)
                .py(6.0)
                .radius(6.0)
                .gap(6.0)
                .center_y()
                .role("button")
                .label(format!("Closed threads, {}", closed.len()))
                .help(if closed_open { "Hide closed threads" } else { "Show closed threads" })
                .focusable(true)
                .pressable(t)
                .hover_fill(t.text.alpha(0.04))
                .on_press(|s: &mut State| s.chat.closed_open ^= true)
                .child(icons::chevron(closed_open, 10.0, t.faint))
                .child(label(format!("Closed · {}", closed.len()), 11.0, 500.0, t.faint)),
        );
        if closed_open {
            for thread in closed {
                list = list.child(thread_row(thread, peek.filter(|p| p.thread == thread.id), now, t, k));
            }
        }
    }
    col().key("project-side").scroll(ScrollSpec { stick_bottom: false }).child(list)
}

/// What the project's agents were given: the goal, and how much reference material.
fn context(chat: &ProjectChat, t: &Tokens) -> Option<El> {
    let count = |n: usize, one: &str| match n {
        0 => None,
        1 => Some(format!("1 {one}")),
        n => Some(format!("{n} {one}s")),
    };
    let refs: Vec<String> = [count(chat.files.len(), "file"), count(chat.links.len(), "link")].into_iter().flatten().collect();
    if chat.goal.is_none() && refs.is_empty() {
        return None;
    }
    let mut c = col().key("project-context").w_full().my(6.0).padding(10.0).radius(8.0).gap(4.0).fill(t.panel).border(1.0, t.line);
    c = c.child(label("Goal", 11.0, 500.0, t.faint));
    c = c.child(match &chat.goal {
        Some(goal) => label(goal.clone(), 12.5, 400.0, t.text).wrap().max_lines(4),
        None => note("No goal yet. Add one in the chat's settings.", t),
    });
    if !refs.is_empty() {
        c = c.child(label(refs.join(" · "), 11.5, 400.0, t.dim));
    }
    Some(c)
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

fn thread_row(x: &ChatThread, peek: Option<&Peek>, now: i64, t: &Tokens, k: &Kit) -> El {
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
    let mut head = col().w_full().gap(4.0).child(top);
    // What it needs: the question it asked, or how it failed.
    if let Some(detail) = x.detail.as_ref().filter(|_| x.state == ThreadState::NeedsYou) {
        let line = label(detail.clone(), 12.0, 400.0, t.text).wrap().pl(20.0);
        head = head.child(if peek.is_some() { line.selectable(true) } else { line.max_lines(3) });
    }
    head = head.child(label(facts.join(" · "), 11.5, 400.0, t.dim).truncate().pl(20.0));
    let head = head
        .key(format!("project-thread-head-{}", x.id))
        .role("button")
        .label(x.title.clone())
        .help(if peek.is_some() { "Close this thread's actions" } else { "Message, stop or open this thread" })
        .focusable(true)
        .pressable(t)
        .on_press(move |s: &mut State| super::peek(s, &id));
    let mut body = col().key(format!("project-thread-{}", x.id)).w_full().px(10.0).py(9.0).radius(8.0).gap(8.0).child(head);
    match peek {
        Some(p) => body = body.fill(t.text.alpha(0.05)).child(actions(x, p, t, k)),
        None => body = body.hover_fill(t.text.alpha(0.04)),
    }
    body
}

/// The open row: a message to the thread, and what else can be done with it.
fn actions(x: &ChatThread, p: &Peek, t: &Tokens, k: &Kit) -> El {
    let send = |s: &mut State, _: &mut Tx| super::tell(s);
    let ready = !p.busy && !p.reply.text.trim().is_empty();
    let done = x.state == ThreadState::Done;
    let reply = TextArea::new(&p.reply)
        .label(format!("Message the thread {}", x.title))
        .placeholder(if x.state == ThreadState::Working { "Message this thread while it works…" } else { "Message this thread…" })
        .width(None)
        .auto_grow(1, 5)
        .disabled(p.busy)
        .on_edit(|s: &mut State| &mut super::peek_mut(s).reply)
        .on_submit(send)
        .trailing(icons::send("Send to this thread", t, ready.then_some(send)).key("thread-send"))
        .build(k)
        .key("thread-reply");
    let (open_id, stop_id) = (x.id.clone(), x.id.clone());
    let open = Button::new("Open conversation").variant(ButtonVariant::Ghost).on_press(move |s: &mut State| super::open_thread(s, &open_id));
    let mut buttons = row().w_full().gap(8.0).center_y().child(open.build(k).key("thread-open")).child(spacer());
    if x.state == ThreadState::Working && x.run_id.is_some() {
        let stop = Button::new(if p.busy { "Stopping…" } else { "Stop" })
            .variant(ButtonVariant::Neutral)
            .disabled(p.busy)
            .on_press(move |s: &mut State| super::stop_thread(s, &stop_id));
        buttons = buttons.child(stop.build(k).key("thread-stop"));
    }
    let mut c = col().key("thread-actions").w_full().gap(8.0);
    if !done {
        c = c.child(reply);
    }
    if let Some(e) = &p.error {
        c = c.child(label(e.clone(), 12.0, 450.0, t.failed).wrap().selectable(true).key("thread-error"));
    }
    c.child(buttons)
}

/// The question of a thread that waits on the person, answered without leaving the chat.
pub fn thread_questions(s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    let q = &s.chat.asked;
    let thread = s.chat.chat.as_ref()?.threads.iter().find(|x| x.id == q.feature)?;
    let agent = thread.agent.as_ref().map_or("The thread", |a| harness_name(&a.cli));
    let panel = crate::screens::card::thread_questions(q, agent, t, k)?;
    Some(
        col()
            .w_full()
            .gap(6.0)
            .child(label(format!("The thread \"{}\" asks", thread.title), 12.0, 550.0, t.dim).truncate())
            .child(panel),
    )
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

fn size(bytes: u64) -> String {
    if bytes >= 1024 * 1024 { format!("{:.1} MB", bytes as f64 / 1_048_576.0) } else { format!("{} KB", bytes.div_ceil(1024).max(1)) }
}

/// One link or file of the settings, with its remove button.
fn item(key: String, text: String, detail: Option<String>, remove: El, t: &Tokens) -> El {
    let mut r = row().key(key).w_full().gap(8.0).center_y().child(label(text, 12.5, 450.0, t.text).truncate().grow(1.0).shrink().min_w(0.0));
    if let Some(d) = detail {
        r = r.child(label(d, 11.5, 400.0, t.faint));
    }
    r.child(remove)
}

fn links(f: &Form, t: &Tokens, k: &Kit) -> El {
    let add = |s: &mut State, _: &mut Tx| super::add_link(s);
    let mut c = col().w_full().gap(6.0);
    for ChatLink { title, url } in &f.links {
        let u = url.clone();
        let remove = icons::button(&icons::CLOSE, "Remove this link").disabled(f.busy).on_press(move |s: &mut State| super::remove_link(s, &u)).build(k);
        let shown = if title.is_empty() || title == url { url.trim_start_matches("https://").trim_start_matches("http://").to_owned() } else { title.clone() };
        c = c.child(item(format!("chat-link-{url}"), shown, None, remove, t));
    }
    let input = TextInput::new(&f.link)
        .label("Add a link")
        .placeholder("Paste a link and press Return")
        .width(None)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).link)
        .on_submit(add)
        .build(k)
        .key("chat-link");
    c.child(input)
}

fn files(f: &Form, files: &[ChatFile], t: &Tokens, k: &Kit) -> El {
    let mut c = col().w_full().gap(6.0);
    for file in files {
        let id = file.id.clone();
        let remove = icons::button(&icons::CLOSE, "Remove this file").disabled(f.files_busy).on_press(move |s: &mut State| super::remove_file(s, &id)).build(k);
        c = c.child(item(format!("chat-file-{}", file.id), file.name.clone(), Some(size(file.size_bytes)), remove, t));
    }
    let add = Button::new(if f.files_busy { "Working…" } else { "Add files" })
        .variant(ButtonVariant::Neutral)
        .disabled(f.files_busy)
        .on_press_tx(|s: &mut State, tx: &mut Tx| super::choose_files(s, tx));
    c.child(row().w_full().child(add.build(k).key("chat-add-files")))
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
    let goal = TextArea::new(&f.goal)
        .label("Goal")
        .placeholder("What this project is for, and what done looks like.")
        .width(None)
        .auto_grow(3, 8)
        .disabled(f.busy)
        .on_edit(|s: &mut State| &mut form_mut(s).goal)
        .build(k)
        .key("chat-goal");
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
        .child(field("Goal", "The coordinator and every thread it starts are told this.", goal, t))
        .child(field("Links", "Pages for the agents to open when a task calls for them. A page behind a sign in will not load.", links(f, t, k), t))
        .child(field("Files", "PDFs, images and notes copied into each agent's workspace. Up to 5 MB each, saved as you add them.", files(f, &chat.files, t, k), t))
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
