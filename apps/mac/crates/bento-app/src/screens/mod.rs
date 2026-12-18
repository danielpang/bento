//! The window: the boot screen until the server is up, then sidebar, main pane and inspector.

mod board;
mod boot;
pub(crate) mod card;
pub(crate) mod drawer;
mod empty;
pub(crate) mod feedback;
pub(crate) mod inspector;
pub(crate) mod machine_picker;
pub(crate) mod menu;
pub(crate) mod model_picker;
pub(crate) mod move_card;
pub(crate) mod new_card;
pub(crate) mod onboarding;
pub(crate) mod parts;
mod sidebar;

use rune::{Cx, El, Tx};
use rune_kit::shell::{PaneState, SplitView, Toolbar};
use rune_kit::{ControlSize, IconButton, IconButtonVariant, Kit, Toast};

use crate::icons;
use crate::metal;
use crate::pages;
use crate::state::{Phase, Screen, State};
use crate::theme::{self, Tokens};

pub fn view(s: &State, cx: &mut Cx<State>) -> El {
    let t = Tokens { still: cx.is_reduced_motion(), ..pages::settings::window_tokens(s, cx.system_dark()) };
    let k = theme::kit(&t);
    metal::set_key(t.key);
    cx.focus_ring(2.0, 2.0, t.focus);
    let mut layer = Vec::new();
    let base = match &s.phase {
        Phase::Booting(message) => boot::starting(message, &t, &k),
        Phase::Failed(message) => boot::failed(message, &t, &k),
        Phase::Ready => shell(s, cx, &t, &k, &mut layer),
    };
    let update = s.updates.notice();
    if !s.toasts.is_empty() || update.is_some() {
        let mut toasts: Vec<El> = update.map(|n| update_toast(&n, &k)).into_iter().collect();
        for toast in &s.toasts {
            let id = toast.id;
            toasts.push(message_toast(id, &toast.text, &k));
        }
        layer.push(toast_region(toasts));
    }
    rune_kit::root(base, layer)
}

/// Notices sit at the bottom left, above Settings. The kit's bottom right
/// region would cover message boxes and send buttons, and the top right holds
/// the drawer's actions.
fn toast_region(toasts: Vec<El>) -> El {
    rune::col().key("toast-region").role("region").label("Notifications").pin(Some(16.0), None, None, Some(56.0)).gap(12.0).children(toasts)
}

/// A notice is a whole sentence, so it wraps and the toast grows, where the
/// kit's toast cuts its title to one line. The rest matches the kit's toast.
fn message_toast(id: u64, text: &str, k: &Kit) -> El {
    let c = &k.c;
    let words = rune::text(text.to_owned())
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
    let root = rune::col().key(format!("toast-{id}")).role("status").label(text.to_owned()).w(320.0).padding(12.0).radius(8.0).fill(c.layer_01);
    k.elevate(root, &k.elevation.floating)
        .child(top)
        .transition(rune::Transition::move_edge(rune::Edge::Bottom))
        .motion(rune::Spring::new(0.28, 0.0))
}

/// The update toast stays until the person restarts or dismisses it (`updates.rs`).
fn update_toast(n: &crate::updates::Notice, k: &Kit) -> El {
    // The icon gives the action the indent the kit lines it up with.
    let mut toast = Toast::new(format!("update-{}", n.version), n.title()).description(n.description()).icon(k, &icons::DOWNLOAD);
    if let Some(label) = n.button() {
        toast = toast.action(k, label, true, |s: &mut State, _| {
            if let Some(r) = s.updates.restart() {
                crate::request_update(s, r);
            }
        });
    }
    toast.on_close(|s: &mut State| s.updates.dismiss()).build(k)
}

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
    if let Some(trailing) = pages::toolbar(s, cx, t, k) {
        toolbar = toolbar.trailing(trailing);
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
    let side = match s.screen {
        Screen::Board if composing => None,
        Screen::Board => s.selected.as_deref().and_then(|id| s.card(id)).map(|_| inspector::inspector(s, t, k, layer)),
        _ => pages::inspector(s, cx, t, k, layer),
    };
    let side = side.map(|e| theme::floating_pane(e, t, k));
    card::dialogs(s, t, k, layer);
    onboarding::walkthrough(s, t, k, layer);
    onboarding::warning(s, t, k, layer);
    feedback::dialog(s, t, k, layer);
    move_card::sheet(s, t, k, layer);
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
            Screen::Project => pages::project::side_pane(s),
            Screen::Sessions => s.session_inspector,
            _ => s.inspector,
        };
        // A narrow window shows the pane at its narrowest. Dragging still
        // sets the width kept for a wider window.
        if s.narrow() {
            pane.set_width(pane.min_width());
        }
        split = split.inspector(&pane, |s: &mut State| s.inspector_mut(), side);
    }
    split
        .toolbar(toolbar)
        .titlebar_inset(cx.titlebar_inset())
        .frame_inset(8.0)
        .toolbar_in_panel()
        .sidebar_padding(if open { 18.0 } else { 16.0 }, if open { 10.0 } else { 16.0 })
        .reduced_motion(cx.is_reduced_motion())
        .build(k)
        .on_layout(|s: &mut State, r: [f32; 4]| {
            if (s.window_w - r[2]).abs() >= 1.0 {
                s.window_w = r[2];
            }
        })
}
