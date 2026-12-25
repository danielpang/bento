//! The drawer's conversation: every run with its tool calls, earlier lines on
//! request, and a way back to the newest line.

use crate::view::Home;
use rune::{El, ScrollSpec, Tx, col, el, row};
use rune_kit::{IconButtonVariant, Kit};

use super::{RunPage, load_earlier, toggle, track_end, track_viewport};
use crate::icons;
use crate::metal::{self, orb};
use crate::model::{Entry, ToolCall, tools_line};
use crate::screens::inspector::{entry, headed, user};
use crate::screens::message::Days;
use crate::state::{Block, State};
use crate::theme::{Tokens, label, mono, Touch};

/// A call's input or output past this is cut, so one huge file read cannot stall a frame.
const SHOWN: usize = 16 * 1024;

fn cut(text: &str) -> String {
    if text.len() <= SHOWN {
        return text.to_owned();
    }
    format!("{}…", &text[..text.floor_char_boundary(SHOWN)])
}

fn state_word(call: &ToolCall, running: bool) -> &'static str {
    if call.failed {
        "Failed"
    } else if call.done {
        ""
    } else if !running {
        "Result not recorded"
    } else {
        "Running…"
    }
}

fn call_view(call: &ToolCall, key: &str, running: bool, open: bool, t: &Tokens, kit: &Kit) -> El {
    let k = key.to_owned();
    let word = state_word(call, running);
    let head = row()
        .key(key.to_owned())
        .w_full()
        .px(6.0)
        .py(4.0)
        .gap(8.0)
        .radius(6.0)
        .center_y()
        .hover_fill(t.raised)
        .role("button")
        .label(call.summary.clone())
        .focusable(true).pressable(t)
        .on_press(move |s: &mut State| toggle(s, &k))
        .child(crate::icons::chevron(open, 11.0, t.faint))
        .child(mono(call.summary.clone(), 11.5, t.dim).truncate().grow(1.0).shrink());
    let head = if word.is_empty() { head } else { head.child(label(word, 11.0, 450.0, if call.failed { t.failed } else { t.faint })) };
    let mut c = col().w_full().child(head);
    if !open {
        return c;
    }
    let section = |name: &str, text: &str| {
        col()
            .w_full()
            .gap(4.0)
            .child(label(name.to_owned(), 11.0, 600.0, t.faint))
            .child(col().w_full().padding(8.0).radius(6.0).fill(t.raised).child(mono(cut(text), 11.0, t.text).wrap().selectable(true).selection_color(kit.selection())))
    };
    let mut body = col().key(format!("{key}-body")).w_full().pl(22.0).pr(4.0).pt(2.0).pb(6.0).gap(8.0);
    if !call.input.is_empty() {
        body = body.child(section("Input", &call.input));
    }
    if !call.output.is_empty() {
        body = body.child(section("Output", &call.output));
    }
    if call.input.is_empty() && call.output.is_empty() {
        body = body.child(label("This agent did not record inputs or output for this call.", 11.5, 400.0, t.faint).wrap());
    }
    c = c.child(body);
    c
}

/// A run of consecutive tool calls: a line that opens to the calls, each
/// opening to its input and output.
pub(crate) fn tools(calls: &[ToolCall], key: &str, running: bool, s: &State, t: &Tokens, kit: &Kit) -> El {
    let open = s.review.open.contains(key);
    let active = running && calls.iter().any(|c| !c.done);
    let failed = calls.iter().filter(|c| c.failed).count();
    let k = key.to_owned();
    let n = calls.len();
    let mut head = row()
        .key(key.to_owned())
        .w_full()
        .gap(6.0)
        .center_y()
        .role("button")
        .label(if active { "Tool calling…" } else { "Tool calls" })
        .focusable(true).touch(t)
        .on_press(move |s: &mut State| toggle(s, &k))
        .child(crate::icons::chevron(open, 11.0, t.faint))
        .child(if active { crate::screens::parts::live_label("Tool calling…", 11.5, 500.0, t) } else { label("Tool calls", 11.5, 500.0, t.dim) })
        .child(label(n.to_string(), 11.5, 400.0, t.faint));
    if failed > 0 {
        head = head.child(label(format!("{failed} failed"), 11.5, 500.0, t.failed));
    }
    let mut c = col().key(format!("{key}-group")).w_full().gap(2.0).child(head);
    if !open {
        return c.child(mono(tools_line(calls), 11.0, t.faint).wrap().selectable(true).selection_color(kit.selection()).pl(16.0));
    }
    let mut list = col().w_full().pl(10.0).gap(1.0);
    for (j, call) in calls.iter().enumerate() {
        let ck = format!("{key}-{j}");
        list = list.child(call_view(call, &ck, running, s.review.open.contains(&ck), t, kit));
    }
    c = c.child(list);
    c
}

fn checklist(items: &[bento_client::ThreadTodo], key: String, t: &Tokens) -> El {
    let mut list = col().key(key).w_full().padding(10.0).gap(6.0).radius(10.0).fill(t.raised);
    for item in items {
        let status = if item.done { "Completed" } else { "Not completed" };
        let mark = if item.done {
            el().size(14.0, 14.0).radius(7.0).fill(t.dim).center().child(rune::icon(&icons::CHECK, 10.0).color(t.raised))
        } else {
            el().size(14.0, 14.0).radius(7.0).border(1.0, t.faint)
        };
        let mut text = label(item.text.clone(), 12.5, 400.0, if item.done { t.dim } else { t.text }).wrap_anywhere().min_w(0.0).shrink();
        if item.done {
            text = text.strikes([(0, item.text.len(), None)]);
        }
        list = list.child(row().w_full().gap(8.0).items_start().label(format!("{status}: {}", item.text)).child(mark.mt(2.0)).child(text));
    }
    list
}

fn entries(out: El, items: &[Entry], prefix: &str, running: bool, thread: bool, days: &mut Days, s: &State, t: &Tokens, k: &Kit) -> El {
    items.iter().enumerate().fold(out, |out, (n, e)| {
        let out = match days.before(e, &format!("{prefix}-{n}"), t) {
            Some(day) => out.child(day),
            None => out,
        };
        match e {
            // The live block's working line says it instead.
            Entry::Step(_) => out,
            Entry::ThreadTodos(items) if thread => out.child(checklist(items, format!("todos-{prefix}-{n}"), t)),
            Entry::ThreadTodos(_) => out,
            Entry::Tools(calls) => out.child(tools(calls, &format!("tools-{prefix}-{n}"), running, s, t, k)),
            other => out.child(entry(other, &format!("{prefix}-{n}"), Home::Card, s, t, k)),
        }
    })
}

/// A run's column, opening with the day it starts on when that is a new one, then its header.
fn opened(key: &str, b: &Block, lines: &[Entry], days: &mut Days, t: &Tokens) -> El {
    let c = col().key(key.to_owned()).w_full().gap(10.0);
    let c = match days.opening(lines, key, t) {
        Some(day) => c.child(day),
        None => c,
    };
    headed(c, b, t)
}

fn finished(s: &State, b: &Block, i: usize, page: Option<&RunPage>, thread: bool, days: &mut Days, t: &Tokens, k: &Kit) -> El {
    let lines = page.map_or(&b.entries[..], |p| &p.entries[..]);
    let mut c = opened(&format!("block-{i}"), b, lines, days, t);
    if let Some(p) = page {
        if p.earlier > 0 && p.first_seq.is_some() {
            let words = if p.loading {
                "Loading earlier output…".to_owned()
            } else {
                format!("Show {} earlier {}", p.earlier, if p.earlier == 1 { "line" } else { "lines" })
            };
            // The console's small outlined pill: plainly something to press, never a heading.
            let loading = p.loading;
            let mut pill = row()
                .key(format!("earlier-{i}"))
                .h(24.0)
                .px(10.0)
                .radius(12.0)
                .center()
                .border(1.0, t.line)
                .role("button")
                .label(words.clone())
                .child(label(words, 12.0, 400.0, t.dim));
            if !loading {
                pill = pill.focusable(true).hover_fill(t.raised).on_press(move |s: &mut State| load_earlier(s, i));
            }
            let more = row().w_full().center().child(pill);
            c = c.child(more);
        }
        if thread && let Some(todos) = &p.older_todos {
            c = c.child(checklist(&todos.items, format!("older-todos-{i}"), t));
        }
        return entries(c, &p.entries, &i.to_string(), false, thread, days, s, t, k);
    }
    entries(c, &b.entries, &i.to_string(), false, thread, days, s, t, k)
}

/// The agent is in its run and has nothing on the way yet. A boot step names where it is.
fn working(agent: &str, entries: &[Entry], t: &Tokens) -> El {
    let name = if agent.is_empty() { "The agent" } else { agent };
    let words = match Entry::trailing_step(entries) {
        Some(step) => step.to_owned(),
        None if entries.is_empty() => format!("{name} is getting started…"),
        None => format!("{name} is working"),
    };
    row().key("working").gap(8.0).center_y().child(orb(metal::CHROME, 1.0, 14.0)).child(crate::screens::parts::live_label(words, 12.0, 400.0, t))
}

/// The lines the open card's conversation draws, run by run: a run's page once its earlier
/// lines were asked for, the transcript's own otherwise.
pub fn shown_lines(s: &State) -> impl Iterator<Item = &[Entry]> {
    let tr = &s.transcript;
    let pages = s.review.of(&tr.feature).map_or(&[][..], |r| &r.pages[..]);
    let finished = tr.blocks.iter().enumerate().map(move |(i, b)| pages.get(i).map_or(&b.entries[..], |p| &p.entries[..]));
    finished.chain(tr.live.iter().map(|b| &b.entries[..]))
}

pub fn view(s: &State, card: &str, thread: bool, t: &Tokens, k: &Kit) -> El {
    let tr = &s.transcript;
    let pages = s.review.of(card).map_or(&[][..], |r| &r.pages[..]);
    let mut c = col().key("transcript").w_full().gap(16.0).pr(4.0).selection_group(true);
    let mut days = Days::new(shown_lines(s));
    for (i, b) in tr.blocks.iter().enumerate() {
        let page = pages.get(i);
        c = c.child(finished(s, b, i, page, thread, &mut days, t, k));
    }
    if let Some(live) = &tr.live {
        let head = opened("block-live", live, &live.entries, &mut days, t);
        let mut b = entries(head, &live.entries, "live", true, thread, &mut days, s, t, k);
        if !tr.draft.is_empty() {
            b = b.child(crate::view::draft(&tr.draft, Home::Card, s, t, k));
        } else if !s.card.held() {
            b = b.child(working(&live.agent, &live.entries, t));
        }
        c = c.child(b);
    }
    let waiting = tr.waiting();
    for (n, text) in waiting.iter().enumerate() {
        c = c.child(user(text, &format!("pending-{n}"), t, k).opacity(0.7));
    }
    if tr.loading && tr.blocks.is_empty() {
        c = c.child(label("Loading the conversation.", 12.0, 400.0, t.faint));
    } else if tr.blocks.is_empty() && tr.live.is_none() && waiting.is_empty() {
        c = c.child(label("No runs yet.", 12.0, 400.0, t.faint).wrap());
    }
    c = c.child(el().key("transcript-end").w_full().h(1.0).on_layout_tx(|s: &mut State, r: [f32; 4], tx: &mut Tx| {
        s.enter_window(tx);
        track_end(s, r[1], tx)
    }));
    let scroll = col()
        .key("transcript-scroll")
        .w_full()
        .grow(1.0)
        .shrink()
        .min_h(0.0)
        .scroll(ScrollSpec { stick_bottom: true })
        .on_layout_tx(|s: &mut State, r: [f32; 4], tx: &mut Tx| {
            s.enter_window(tx);
            track_viewport(s, r, tx)
        })
        .child(c);
    let mut pane = col().key("conversation").w_full().grow(1.0).shrink().min_h(0.0).child(scroll);
    if tr.follow_after_send {
        pane = pane.child(follow_after_send("transcript-scroll", |s| {
            s.transcript.follow_after_send = false;
            s.review.scrolled_up = false;
        }));
    }
    if s.review.of(card).is_some_and(|r| r.scrolled_up) {
        let jump = icons::button(&icons::DOWN, "Jump to latest")
            .variant(IconButtonVariant::Neutral)
            .on_press(|s: &mut State, tx: &mut Tx| {
                s.review.scrolled_up = false;
                tx.scroll_to_bottom("transcript-scroll");
            })
            .build(k)
            .key("jump-latest");
        pane = pane.child(row().w_full().pin(Some(0.0), None, Some(0.0), Some(8.0)).justify_center().child(jump));
    }
    pane
}

/// A one-shot mount lets the send acknowledgement scroll the window that rendered it.
pub fn follow_after_send(scroll: &'static str, consume: impl Fn(&mut State) + 'static) -> El {
    el().key("follow-after-send").size(0.0, 0.0).on_mount(move |s: &mut State, tx: &mut Tx| {
        s.enter_window(tx);
        consume(s);
        tx.scroll_to_bottom_instant(scroll);
    })
}
