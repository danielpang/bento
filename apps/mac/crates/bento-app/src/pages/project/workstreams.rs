//! The open project's workstreams, as the sidebar's Workstreams opens on them:
//! what each coordinator is doing and what its threads need, a click from its
//! conversation.

use bento_client::{ChatSession, ChatThread, ProjectChat, ThreadState};
use rune::{El, ScrollSpec, col, row, spacer};
use rune_kit::Kit;

use crate::icons;
use crate::metal::{self, orb};
use crate::pages::sessions::{ago, now_unix};
use crate::state::{Screen, State};
use crate::theme::{Tokens, Touch, label};

/// The sidebar's Workstreams: the list first, from any page and from a workstream too.
pub fn open(s: &mut State) {
    s.chat.listing = true;
    s.chat.chats_open = false;
    if s.screen == Screen::Project {
        super::leave(s);
        super::refresh(s);
    } else {
        crate::pages::show(s, Screen::Project);
    }
}

/// Whether the list shows. A project with no workstream opens on the composer for its first.
pub fn showing(p: &super::PageState) -> bool {
    p.listing && (p.chat.as_ref().is_none_or(|c| !c.sessions.is_empty()) || p.remote.iter().any(|(_, c)| !c.sessions.is_empty()))
}

pub fn view(s: &State, chat: &ProjectChat, t: &Tokens, k: &Kit) -> El {
    let new = icons::button(&icons::NEW_CHAT, "New workstream").on_press(super::new_chat).build(k).key("workstreams-new");
    let all = super::listed(s);
    let count = match all.len() {
        1 => "1 workstream".to_owned(),
        n => format!("{n} workstreams"),
    };
    let head = row()
        .key("workstreams-head")
        .w_full()
        .center_y()
        .gap(10.0)
        .child(label("Workstreams", 20.0, 650.0, t.text))
        .child(label(count, 12.5, 450.0, t.faint).mt(4.0))
        .child(spacer())
        .child(new);
    let mut top = col().w_full().gap(6.0).child(head);
    if let Some(goal) = chat.goal.as_deref().map(str::trim).filter(|g| !g.is_empty()) {
        top = top.child(label(goal.to_owned(), 13.0, 400.0, t.dim).wrap().max_lines(2).max_w(640.0));
    }
    let now = now_unix();
    let list = all.into_iter().fold(col().key("workstreams-list").w_full().gap(10.0), |c, (m, x, threads)| c.child(card(s, m, x, threads, now, t, k)));
    let page = col().key("workstreams-page").w_full().max_w(860.0).gap(20.0).px(32.0).pt(28.0).pb(32.0).child(top).child(list);
    col().key("workstreams").w_full().h_full().items_center().scroll(ScrollSpec { stick_bottom: false }).child(page)
}

pub fn loading(t: &Tokens) -> El {
    col().key("workstreams-loading").w_full().h_full().center().child(label("Loading workstreams.", 13.0, 400.0, t.faint))
}

fn chip(text: String, color: rune::color::Color, t: &Tokens) -> El {
    row().px(7.0).py(2.0).radius(5.0).fill(t.raised).child(label(text, 11.5, 500.0, color))
}

fn plural(n: usize, one: &str, many: &str) -> String {
    if n == 1 { format!("1 {one}") } else { format!("{n} {many}") }
}

fn card(s: &State, machine: Option<&str>, x: &ChatSession, threads: &[ChatThread], now: i64, t: &Tokens, k: &Kit) -> El {
    if let Some(place) = x.moved_to.as_deref() {
        return pointer(s, machine, x, place, t);
    }
    let mine: Vec<&ChatThread> = threads.iter().filter(|th| th.session_id.as_deref() == Some(x.id.as_str())).collect();
    let count = |state: ThreadState| mine.iter().filter(|th| th.state == state).count();
    let (needs, working, review) = (count(ThreadState::NeedsYou), count(ThreadState::Working), count(ThreadState::ReviewReady));
    let open = mine.iter().filter(|th| th.state != ThreadState::Done).count();
    let running = x.run.as_ref().is_some_and(|r| !r.status.is_terminal());
    let (material, flow) = if needs > 0 || x.waiting_for_person {
        (metal::GOLD, 0.0)
    } else if running || working > 0 {
        (metal::CHROME, 1.0)
    } else {
        (metal::GUNMETAL, 0.0)
    };
    let current = !s.chat.new_chat && s.chat.machine.as_deref() == machine && super::shown(&s.chat).is_some_and(|c| c.id == x.id);
    let mut name = row().w_full().gap(8.0).center_y().child(label(x.title.clone(), 14.5, 600.0, t.text).truncate().shrink().min_w(40.0));
    if current {
        name = name.child(label("Open", 11.0, 500.0, t.faint));
    }
    name = name.child(spacer());
    if let Some(mark) = place_mark(s, machine, t) {
        name = name.child(mark);
    }
    if let Some(at) = x.last_activity_at.as_deref() {
        name = name.child(label(ago(at, now), 11.5, 400.0, t.faint));
    }
    let mut text = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(name);
    if let Some(a) = &x.agent {
        let mark = match crate::agent_marks::mark(&a.cli) {
            Some(m) => rune::icon(m, 12.0).color(t.faint),
            None => label(crate::agent_marks::letters(&a.cli), 9.5, 650.0, t.faint),
        };
        let model = crate::screens::model_picker::model_name(s, &a.cli, &a.model);
        let line = if running { format!("{model} · working") } else { model };
        text = text.child(row().gap(6.0).center_y().child(mark).child(label(line, 11.5, 400.0, t.faint).truncate().shrink().min_w(0.0)));
    }
    let mut chips = row().gap(6.0).center_y().flex_wrap().mt(6.0);
    if x.moving {
        chips = chips.child(chip("Moving to another machine".to_owned(), t.gated, t));
    }
    if x.waiting_for_person {
        chips = chips.child(chip("Waiting for you to write".to_owned(), t.gated, t));
    }
    if needs > 0 {
        chips = chips.child(chip(format!("{needs} needs you"), t.gated, t));
    }
    if working > 0 {
        chips = chips.child(chip(format!("{working} working"), t.running, t));
    }
    if review > 0 {
        chips = chips.child(chip(format!("{review} to review"), t.succeeded, t));
    }
    let idle = open - needs - working - review;
    if idle > 0 {
        chips = chips.child(chip(plural(idle, "open thread", "open threads"), t.dim, t));
    }
    if open == 0 {
        chips = chips.child(chip(if mine.is_empty() { "No threads yet".to_owned() } else { plural(mine.len(), "closed thread", "closed threads") }, t.dim, t));
    }
    text = text.child(chips);
    let feature = x.feature_id.clone();
    let on = machine.map(str::to_owned);
    let mut tail = row().h_full().gap(4.0).center_y();
    if crate::placement::active(s) && !x.moving {
        let (on, session) = (on.clone(), x.clone());
        let name = if machine.is_some() { "Move to this Mac or another machine" } else { "Move to another machine" };
        tail = tail.child(
            icons::button(&icons::MOVE, name)
                .on_press(move |s: &mut State| super::move_workstream(s, on.as_deref(), &session))
                .build(k)
                .key(row_key("workstream-move", machine, &x.id)),
        );
    }
    tail = tail.child(icons::chevron(false, 11.0, t.faint));
    row()
        .key(row_key("workstreams", machine, &x.id))
        .w_full()
        .gap(14.0)
        .px(16.0)
        .py(14.0)
        .radius(10.0)
        .fill(t.panel)
        .border(1.0, if current { t.idle } else { t.line })
        .role("button")
        .label(format!("Open {}", x.title))
        .focusable(true)
        .touch(t)
        .hover_fill(t.raised)
        .on_press(move |s: &mut State| super::open_chat_on(s, on.as_deref(), &feature))
        .child(col().pt(2.0).child(orb(material, flow, 20.0)))
        .child(text)
        .child(tail)
}

fn row_key(prefix: &str, machine: Option<&str>, id: &str) -> String {
    match machine {
        Some(m) => format!("{prefix}-{m}-{id}"),
        None => format!("{prefix}-{id}"),
    }
}

/// Where a row lives, when machines are in play.
fn place_mark(s: &State, machine: Option<&str>, t: &Tokens) -> Option<El> {
    let (glyph, text) = match machine {
        Some(m) => (&icons::SERVER, s.machines.name(m).to_owned()),
        None if crate::placement::active(s) && !s.chat.remote.is_empty() => (&icons::LAPTOP, "This Mac".to_owned()),
        None => return None,
    };
    Some(
        row()
            .gap(4.0)
            .center_y()
            .key("workstream-machine")
            .help(format!("On {text}"))
            .child(rune::icon(glyph, 11.0).color(t.faint))
            .child(label(text, 11.5, 450.0, t.faint)),
    )
}

/// A workstream that moved, while the machine it went to is not listed: a quiet row that opens what was left here.
fn pointer(s: &State, machine: Option<&str>, x: &ChatSession, place: &str, t: &Tokens) -> El {
    let mut name = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(label(x.title.clone(), 14.5, 600.0, t.dim).truncate().shrink().min_w(40.0))
        .child(spacer());
    if let Some(mark) = place_mark(s, machine, t) {
        name = name.child(mark);
    }
    let line = row()
        .gap(6.0)
        .center_y()
        .child(rune::icon(&icons::MOVE, 12.0).color(t.faint))
        .child(label(format!("Moved to {place}. It continues there."), 11.5, 400.0, t.faint).truncate().shrink().min_w(0.0));
    let (feature, on) = (x.feature_id.clone(), machine.map(str::to_owned));
    row()
        .key(row_key("workstreams", machine, &x.id))
        .w_full()
        .gap(14.0)
        .px(16.0)
        .py(12.0)
        .radius(10.0)
        .border(1.0, t.line)
        .role("button")
        .label(format!("{}, moved to {place}", x.title))
        .focusable(true)
        .touch(t)
        .hover_fill(t.panel)
        .on_press(move |s: &mut State| super::open_chat_on(s, on.as_deref(), &feature))
        .child(col().pt(2.0).child(orb(metal::GUNMETAL, 0.0, 20.0)).opacity(0.5))
        .child(col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(name).child(line))
        .child(col().h_full().center().child(icons::chevron(false, 11.0, t.faint)))
}
