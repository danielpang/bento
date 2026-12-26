//! The window: the boot screen until the server is up, then sidebar, main pane and inspector.

mod board;
mod boot;
pub(crate) mod card;
pub(crate) mod drawer;
mod empty;
pub(crate) mod feedback;
pub(crate) mod inspector;
pub(crate) mod menu;
pub(crate) mod message;
pub(crate) mod model_picker;
pub(crate) mod new_card;
pub(crate) mod new_project;
pub(crate) mod onboarding;
pub(crate) mod parts;
mod sidebar;
pub(crate) mod thread_report;

use rune::{Cx, El, Tx};
use rune_kit::shell::{PaneState, SplitView, Toolbar};
use rune_kit::{Button, ButtonVariant, ControlSize, IconButton, IconButtonVariant, Kit, Spinner};

use crate::icons;
use crate::metal;
use crate::pages;
use crate::state::{Phase, Screen, State};
use crate::theme::{self, Tokens};

pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = Tokens { still: cx.is_reduced_motion(), ..pages::settings::window_tokens(s, cx.system_dark()) };
    let k = theme::kit(&t);
    metal::set_key(t.key);
    metal::set_running(t.running, k.c.bg_base);
    cx.focus_ring(2.0, 2.0, t.focus);
    cx.help_look(theme::tooltip(&t));
    let mut layer = Vec::new();
    let base = match &s.phase {
        Phase::Booting(message) => boot::starting(message, &t, &k),
        Phase::Failed(message) => boot::failed(message, &t, &k),
        Phase::Ready => shell(s, cx, &t, &k, &mut layer),
    };
    let update = s.updates.notice().filter(|_| s.phase == Phase::Ready && s.updates.details_open());
    if !s.toasts.is_empty() || update.is_some() {
        let mut toasts: Vec<El> = s.toasts.iter().map(|toast| message_toast(toast, &k)).collect();
        let bottom = if update.is_some() && !s.sidebar_shown() { 124.0 } else { 56.0 };
        if let Some(n) = update {
            toasts.push(update_details(&n, &t, &k));
        }
        layer.push(toast_region(toasts, bottom));
    }
    rune_kit::root(base, layer)
}

/// Notices sit at the bottom left, above Settings. The kit's bottom right
/// region would cover message boxes and send buttons, and the top right holds
/// the drawer's actions.
fn toast_region(toasts: Vec<El>, bottom: f32) -> El {
    rune::col().key("toast-region").role("region").label("Notifications").pin(Some(16.0), None, None, Some(bottom)).gap(12.0).items_start().children(toasts)
}

/// A notice is a whole sentence, so it wraps and the toast grows, where the
/// kit's toast cuts its title to one line. The rest matches the kit's toast.
fn message_toast(toast: &crate::state::Toast, k: &Kit) -> El {
    let (id, text, c) = (toast.id, &toast.text, &k.c);
    let words = rune::text(text.clone())
        .key("title")
        .font(rune::TextStyle { line_height: 20.0, ..k.ty.ui_medium })
        .color(c.text_base)
        .wrap()
        .selectable(true)
        .w_full();
    let content = rune::col().key("content").grow(1.0).shrink().a11y_hidden().child(words);
    let close = IconButton::new(k.glyph.close)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Close")
        .on_press(move |s: &mut State| s.dismiss(id))
        .build(k)
        .key("close");
    let top = rune::row().key("top").w_full().gap(12.0).items_start().child(content).child(close);
    let root = rune::col().key(format!("toast-{id}")).role("status").label(text.clone()).w(320.0).padding(12.0).radius(8.0).fill(c.layer_01);
    let action = toast.action.map(|(name, act)| {
        let press = move |s: &mut State, tx: &mut rune::Tx| {
            s.dismiss(id);
            act(s, tx);
        };
        let button = rune_kit::Button::new(name).variant(rune_kit::ButtonVariant::Neutral).control_size(ControlSize::Small).on_press(press).build(k).key("action");
        rune::row().w_full().pt(8.0).child(button)
    });
    let root = k.elevate(root, &k.elevation.floating).child(top);
    match action {
        Some(a) => root.child(a),
        None => root,
    }
        .transition(rune::Transition::move_edge(rune::Edge::Bottom))
        .motion(rune::Spring::new(0.28, 0.0))
}

fn update_indicator(s: &State, k: &Kit) -> Option<El> {
    let n = s.updates.notice()?;
    let title = n.title();
    let glyph = if n.busy { &icons::RETRY } else { &icons::DOWNLOAD };
    Some(IconButton::new(glyph)
        .variant(IconButtonVariant::GhostMuted)
        .label(title)
        .help(title)
        .on_press(|s: &mut State| s.updates.toggle_details())
        .build(k)
        .expanded(s.updates.details_open())
        .key("update-indicator"))
}

fn update_details(n: &crate::updates::Notice, t: &Tokens, k: &Kit) -> El {
    use crate::updates::NoticeAction;

    let title = n.title();
    let description = n.description();
    let glyph = match (n.busy, n.action) {
        (true, _) => &icons::RETRY,
        (false, NoticeAction::Restart) => &icons::CHECK,
        (false, NoticeAction::Review) => &icons::DOWNLOAD,
    };
    let mark = if n.busy && !t.still {
        Spinner::new().size(18.0).color(t.brand).build(k)
    } else {
        rune::icon(glyph, 18.0).color(t.brand)
    };
    let badge = rune::row().key("update-mark").size(32.0, 32.0).radius(8.0).center()
        .fill(theme::mix(t.raised, t.brand, 0.12)).child(mark).a11y_hidden();
    let close = IconButton::new(k.glyph.close)
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .label("Close update details")
        .on_press(|s: &mut State, tx: &mut Tx| {
            s.updates.close_details();
            tx.focus("update-indicator", true);
        })
        .build(k)
        .key("update-dismiss");
    let header = rune::row().w_full().gap(10.0).center_y()
        .child(badge)
        .child(theme::label(title, 15.0, 650.0, t.text).wrap().grow(1.0).shrink().a11y_hidden())
        .child(close);
    let detail = theme::label(description, 13.0, 400.0, t.dim).wrap().w_full().a11y_hidden();
    let root = rune::col().key(format!("update-{}", n.version)).role("status").label(title).description(description)
        .w(272.0).padding(12.0).gap(8.0).radius(10.0).fill(t.raised).border(1.0, t.line);
    let mut toast = k.elevate(root, &k.elevation.floating).child(header).child(detail);
    if let Some(label) = n.button() {
        let action = Button::new(label)
            .variant(ButtonVariant::Contrast)
            .on_press(|s: &mut State| {
                if let Some(r) = s.updates.restart() {
                    crate::request_update(s, r);
                }
            })
            .build(k)
            .key("update-action");
        toast = toast
            .child(rune::el().w_full().h(1.0).fill(t.line).a11y_hidden())
            .child(rune::row().w_full().justify_end().child(action));
    }
    if !t.still {
        toast = toast.transition(rune::Transition::move_edge(rune::Edge::Bottom)).motion(rune::Spring::new(0.28, 0.0));
    }
    toast
}

/// The narrowest the page beside a side pane is drawn, so a chat's header and composer keep their line.
const MAIN_MIN: f32 = 420.0;
/// The frame's inset and the gaps between its panes.
const FRAME_GAPS: f32 = 32.0;

fn shell(s: &State, cx: &mut Cx<State>, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    // The New card chat takes the board's place until the card is added or the chat closed.
    let composing = s.screen == Screen::Board && s.project.is_some() && s.new_card.is_some();
    let title = sidebar::NAV.iter().find(|(screen, ..)| *screen == s.screen).map_or(pages::settings::TITLE, |(_, name, _)| name);
    let title = if composing {
        "New card"
    } else if s.screen == Screen::Swarms && pages::swarms::composing(s) {
        "New swarm"
    } else {
        title
    };
    let mut toolbar = Toolbar::new().title(title);
    if composing {
        let busy = s.new_card.as_ref().is_some_and(|f| f.busy);
        toolbar = toolbar.trailing(
            icons::button(&icons::CLOSE, "Close").disabled(busy).on_press(new_card::close).build(k).key("new-card-close"),
        );
    } else if s.project.is_some() && s.screen == Screen::Board {
        let open: fn(&mut State, &mut Tx) = |s, _| new_card::open(s);
        toolbar = toolbar.trailing(icons::key(&icons::PLUS, "New card", metal::KEY, t, Some(open)).key("new-card"));
    }
    for item in trailing(s, pages::toolbar(s, cx, t, k), crate::browser::globe(s, t, k)) {
        toolbar = toolbar.trailing(item);
    }
    let main = if s.projects.is_empty() && s.screen != Screen::Settings {
        // The first run intro takes the empty board's place until it has played.
        if s.screen == Screen::Board && onboarding::shows_intro(s) { onboarding::intro(s, t, k) } else { empty::no_projects(s, t) }
    } else {
        match s.screen {
            Screen::Board if composing => new_card::view(s, t, k, layer),
            Screen::Board => board::board(s, t),
            _ => pages::view(s, cx, t, k, layer),
        }
    };
    let (reading, browsing) = (s.reader.is_open(), s.browser.is_open());
    let side = match s.screen {
        _ if reading => Some(crate::reader::panel(s, t, k)),
        _ if browsing => Some(crate::browser::panel(s, t, k)),
        Screen::Board if composing => None,
        Screen::Board => s.selected.as_deref().and_then(|id| s.card(id)).map(|_| inspector::inspector(s, t, k, layer)),
        _ => pages::inspector(s, cx, t, k, layer),
    };
    if side.is_some() && let Some(toggle) = side_toggle(s, k) {
        toolbar = toolbar.trailing(toggle);
    }
    // A glass, picture or animated background shows through the frame and, as much as the slider says, the panes.
    let under = crate::backdrop::layer(s, k.c.bg_deep, t, crate::backdrop::moves(t.still, cx.window_focused()));
    let mut frame = k.clone();
    if under.is_some() {
        frame.c.bg_deep = rune::Color::TRANSPARENT;
        frame.c.bg_base = k.c.bg_base.alpha(s.backdrop.tint());
    }
    let side = side.map(|e| theme::floating_pane(e, t, &frame));
    card::dialogs(s, k, layer);
    onboarding::walkthrough(s, t, k, layer);
    onboarding::warning(s, t, k, layer);
    feedback::dialog(s, t, k, layer);
    crate::skills::dialog(s, t, k, layer);
    new_project::dialog(s, t, k, layer);
    crate::media::lightbox(s, k, layer);
    // A hidden sidebar leaves its pages as a rail of icons: the split sees an
    // open pane the rail's width.
    let rail = PaneState::new(sidebar::RAIL).range(sidebar::RAIL, sidebar::RAIL);
    let open = s.sidebar_shown();
    let (pane, content) = if open { (&s.sidebar, sidebar::sidebar(s, t, k)) } else { (&rail, sidebar::rail(s, t, k)) };
    let mut split = SplitView::new(main).sidebar(pane, |s: &mut State| &mut s.sidebar, content);
    if !open {
        split = split.hide_sidebar_toggle();
    }
    if let Some(side) = side {
        let mut pane = match s.screen {
            _ if reading => s.reader.pane,
            _ if browsing => s.browser.pane,
            Screen::Project => pages::project::side_pane(s),
            Screen::Sessions => s.session_inspector,
            _ => s.inspector,
        };
        // A narrow window shows the pane at its narrowest. Dragging still
        // sets the width kept for a wider window.
        if s.narrow() {
            pane.set_width(pane.min_width());
        }
        // The page beside the pane keeps room to read; the pane gives way first, down to its narrowest.
        if s.window_w > 0.0 {
            let sidebar = if open { s.sidebar.width() } else { sidebar::RAIL };
            let room = s.window_w - sidebar - MAIN_MIN - FRAME_GAPS;
            if pane.width() > room {
                pane.set_width(room.max(pane.min_width()));
            }
        }
        split = split.inspector(&pane, |s: &mut State| s.inspector_mut(), side);
    }
    let shell = split
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .frame_inset(8.0)
        .toolbar_in_panel()
        .sidebar_padding(if open { 18.0 } else { 16.0 }, if open { 10.0 } else { 16.0 })
        .reduced_motion(cx.is_reduced_motion())
        .build(&frame)
        .on_layout_tx(|s: &mut State, r: [f32; 4], tx: &mut Tx| {
            s.enter_window(tx);
            if (s.window_w - r[2]).abs() >= 1.0 {
                s.window_w = r[2];
            }
            crate::backdrop::resized(s, r[2], r[3]);
        });
    match under {
        Some(under) => rune::el().key("window").w_full().h_full().child(under).child(shell.w_full().h_full()),
        None => shell,
    }
}

/// Hides or shows the pane beside a conversation, from the same place either way.
/// The reader and the browser have their own way out.
fn side_toggle(s: &State, k: &Kit) -> Option<El> {
    if s.covered() {
        return None;
    }
    let (pane, what) = match s.screen {
        Screen::Sessions => (s.session_inspector, "details"),
        Screen::Project => (pages::project::side_pane(s), "side panel"),
        _ => return None,
    };
    let open = pane.is_open();
    let name = format!("{} {what}", if open { "Hide" } else { "Show" });
    let keys = crate::shortcuts::keycaps(crate::shortcuts::INSPECTOR).join(if cfg!(target_os = "macos") { "" } else { "+" });
    Some(
        icons::button(&rune_kit::shell::INSPECTOR, &name)
            .help(format!("{name} ({keys})"))
            .on_press(|s: &mut State| s.inspector_mut().toggle())
            .build(k)
            .expanded(open)
            .key("side-toggle"),
    )
}

/// The page's toolbar item and the globe, in order: on a project the globe sits left of the settings gear.
fn trailing<T>(s: &State, page: Option<T>, globe: Option<T>) -> Vec<T> {
    let (first, second) = if s.screen == Screen::Project { (globe, page) } else { (page, globe) };
    first.into_iter().chain(second).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scene(name: &str) -> State {
        let mut s = State::new();
        let (_, build) = pages::scenes().find(|(n, _)| *n == name).expect("the scene");
        build(&mut s);
        s
    }

    #[test]
    fn the_globe_sits_left_of_the_gear_on_a_workstream() {
        for name in ["project/started-one", "project/thread"] {
            let s = scene(name);
            assert_eq!(s.screen, Screen::Project);
            assert!(!pages::project::workstreams::showing(&s.chat) && s.chat.chat.is_some(), "{name}: a workstream is open, so the gear shows");
            assert_eq!(trailing(&s, Some("project-settings-toggle"), Some("browser-toggle")), ["browser-toggle", "project-settings-toggle"], "{name}");
        }
    }

    #[test]
    fn the_globe_stays_on_the_workstreams_list() {
        let s = scene("project/workstreams");
        assert!(pages::project::workstreams::showing(&s.chat), "the list shows no gear");
        assert_eq!(trailing(&s, None, Some("browser-toggle")), ["browser-toggle"]);
    }

    #[test]
    fn other_pages_keep_the_globe_last() {
        let mut s = scene("project/started-one");
        s.screen = Screen::Sessions;
        assert_eq!(trailing(&s, Some("sessions-new"), Some("browser-toggle")), ["sessions-new", "browser-toggle"]);
    }

    #[test]
    fn hidden_details_stay_hidden_until_another_session_opens() {
        let k = theme::kit(&theme::tokens("bento", true, &[]));
        let mut s = scene("sessions");
        let open = s.sessions.open.as_ref().expect("an open session").feature.clone();
        assert!(side_toggle(&s, &k).is_some());
        s.inspector_mut().toggle();
        pages::sessions::open_session(&mut s, &open);
        assert!(!s.session_inspector.is_open(), "pressing the open session again changes nothing");
        assert!(side_toggle(&s, &k).is_some(), "the way back stays on screen");
        pages::sessions::open_session(&mut s, "other");
        assert!(s.session_inspector.is_open());
        s.browser.pane.set_open(true);
        assert!(side_toggle(&s, &k).is_none(), "the browser closes from its own button");
    }

    #[test]
    fn a_hidden_workstream_panel_comes_back_for_what_is_asked_of_it() {
        let mut s = scene("project/thread");
        let thread = s.chat.drawer.clone().expect("an open thread");
        s.inspector_mut().toggle();
        pages::project::open_thread(&mut s, &thread);
        assert!(s.chat.drawer.is_some() && pages::project::side_pane(&s).is_open(), "the hidden thread is shown, not closed");
        pages::project::close_thread(&mut s);
        s.inspector_mut().toggle();
        assert!(!pages::project::side_pane(&s).is_open());
        pages::project::toggle_form(&mut s);
        assert!(s.chat.form.is_some() && pages::project::side_pane(&s).is_open());
        s.inspector_mut().toggle();
        pages::project::toggle_form(&mut s);
        assert!(s.chat.form.is_some() && pages::project::side_pane(&s).is_open(), "hidden settings are shown, not dropped");
    }
}
