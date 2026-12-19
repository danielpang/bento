//! Bento for Mac. `cargo run` starts the local server (the sidecar) and shows its board;
//! `-- --snap board.png --scene board` renders a fixture scene headless with no server.

mod data;
mod agent_command;
mod agent_marks;
mod attach;
mod clock;
mod backdrop;
mod fixtures;
mod icons;
mod instance;
mod media;
mod metal;
mod model;
mod pages;
mod screens;
mod shell_env;
mod shortcuts;
mod sidecar;
mod sparkle;
mod state;
mod suggestions;
mod telemetry;
mod theme;
mod updates;

use std::cell::RefCell;
use std::time::Duration;

use rune::{AppHandle, AppSpec, Chrome, KeyEvent, MenuItem, Shortcut, Tx, Waker};
use rune_kit::shell;

use state::{Phase, Screen, State};

fn on_key(s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
    if shell::is_sidebar_toggle(ev) {
        s.toggle_sidebar();
        return true;
    }
    // N on the board, unless the walkthrough or its warning is over the board.
    if s.screen == state::Screen::Board
        && !screens::onboarding::visible(s)
        && !s.onboarding.warning
        && shortcuts::new_card_on_board(ev, tx)
    {
        new_card(s, tx);
        return true;
    }
    if ev.is_command(',') && s.phase == state::Phase::Ready {
        pages::show(s, state::Screen::Settings);
        return true;
    }
    if ev.is_command('i') && ev.mods.alt {
        s.inspector_mut().toggle();
        return true;
    }
    if ev.key == rune::Key::Escape && s.screen == state::Screen::Board && s.new_card.is_some() {
        screens::new_card::close(s);
        return true;
    }
    if ev.key == rune::Key::Escape && s.screen == state::Screen::Board && s.selected.is_some() {
        s.selected = None;
        return true;
    }
    pages::on_key(s, ev, tx)
}

fn setup(s: &mut State, waker: Waker) {
    s.conn.set_waker(waker);
}

fn poll(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    let changed = data::drain(s);
    let (aged, next) = s.age_toasts(t);
    if let Some(next) = next {
        tx.wake_after(Duration::from_secs_f64(next.max(0.05)));
    }
    let (uncopied, again) = screens::message::age_copied(s, t);
    if let Some(again) = again {
        tx.wake_after(Duration::from_secs_f64(again.max(0.05)));
    }
    let paged = pages::poll(s, t, tx);
    let carded = screens::card::poll(s, t, tx);
    let updated = poll_updates(s, t, tx);
    let onboarded = screens::onboarding::poll(s);
    let suggested = suggestions::poll(s, t, tx);
    telemetry::poll(s, tx);
    badge(pages::project::waiting_on_person(s));
    changed || aged || uncopied || paged || carded || updated || onboarded || suggested
}

/// Shows on the Dock how many threads wait on the person.
fn badge(count: u32) {
    DOCK.with_borrow_mut(|d| {
        if let Some((window, shown)) = d.as_mut().filter(|(_, shown)| *shown != count) {
            let said = if count == 1 { "1 thread needs you".to_owned() } else { format!("{count} threads need you") };
            window.set_taskbar(rune::Taskbar::new().badge(count, said));
            *shown = count;
        }
    });
}

thread_local! {
    static DOCK: RefCell<Option<(rune::WindowHandle, u32)>> = const { RefCell::new(None) };
}

thread_local! {
    static MENU: RefCell<Option<(AppHandle<State>, (&'static str, bool))>> = const { RefCell::new(None) };
}

/// Takes Sparkle's news, asks for the launch check when due, and keeps the
/// menu's update item in step.
fn poll_updates(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    let events = sparkle::drain();
    let changed = !events.is_empty();
    for e in events {
        s.updates.apply(e);
    }
    let (request, wait) = s.updates.tick(t);
    if let Some(wait) = wait {
        tx.wake_after(Duration::from_secs_f64(wait.max(0.05)));
    }
    if let Some(r) = request {
        request_update(s, r);
    }
    let item = s.updates.menu();
    MENU.with_borrow_mut(|m| {
        if let Some((handle, shown)) = m.as_mut().filter(|(_, shown)| *shown != item) {
            // Unsupported off macOS; the headless menu is rebuilt the same way.
            let _ = handle.set_menu(menus(item));
            *shown = item;
        }
    });
    changed || request.is_some()
}

/// Hands a request to Sparkle. A failure is shown, except the launch check's.
pub(crate) fn request_update(s: &mut State, r: updates::Request) {
    if sparkle::perform(r) {
        return;
    }
    match r {
        updates::Request::CheckInBackground => {}
        updates::Request::CheckWithWindow => s.toast("Bento could not check for updates. Try again later."),
        updates::Request::Install => {
            s.updates.install_failed();
            s.toast("Bento could not install the update. Quit Bento to install it, or try again later.");
        }
    }
}

fn check_for_updates(s: &mut State, _: &mut Tx) {
    match s.updates.check() {
        Ok(Some(r)) => request_update(s, r),
        Ok(None) => {}
        Err(why) => s.toast(why),
    }
}

fn on_quit(s: &mut State, _: &mut Tx) {
    s.conn.shutdown();
}

const SCENES: &[pages::Scene] = &[
    ("board", fixtures::board),
    ("no-inspector", fixtures::no_inspector),
    ("board-glass", board_glass),
    ("board-picture", board_picture),
    ("sidebar-hidden", fixtures::sidebar_hidden),
    ("sidebar-hidden-live", fixtures::sidebar_hidden_live),
    ("gated", fixtures::gated),
    ("toast-long", fixtures::toast_long),
    ("boot", fixtures::boot),
    ("boot-failed", fixtures::boot_failed),
    ("empty", fixtures::empty),
    ("new-card", fixtures::new_card),
    ("new-card-typed", fixtures::new_card_typed),
    ("new-card-missing-tool", fixtures::new_card_missing_tool),
    ("boot-cancelled", boot_cancelled),
    ("update-ready", fixtures::update_ready),
    ("update-available", fixtures::update_available),
    ("update-installing", fixtures::update_installing),
];

fn board_glass(s: &mut State) {
    fixtures::board(s);
    backdrop::fixtures::glass(s);
}

fn board_picture(s: &mut State) {
    fixtures::board(s);
    backdrop::fixtures::picture(s);
}

fn boot_cancelled(s: &mut State) {
    s.phase = Phase::Failed(sidecar::CANCELLED.into());
}

fn chord(keys: &str) -> Shortcut {
    keys.parse().expect("a valid shortcut")
}

fn go(screen: Screen) -> impl Fn(&mut State, &mut Tx) + Send + Sync + 'static {
    move |s, _| {
        if s.phase == Phase::Ready {
            pages::show(s, screen);
        }
    }
}

fn new_card(s: &mut State, _: &mut Tx) {
    if s.phase == Phase::Ready && s.project.is_some() {
        pages::show(s, Screen::Board);
        if s.new_card.is_none() {
            screens::new_card::open(s);
        }
    }
}

fn send_feedback(s: &mut State, _: &mut Tx) {
    if s.phase == Phase::Ready {
        screens::feedback::open(s);
    }
}

/// The menu bar beside winit's app menu and the standard Edit and Window
/// menus. `update` is the update item's title and whether it can be picked
/// (`Updates::menu`).
fn menus(update: (&'static str, bool)) -> Vec<MenuItem<State>> {
    let mut items = vec![
        MenuItem::new(update.0, check_for_updates).id("app-updates").enabled(update.1),
        MenuItem::separator(),
        MenuItem::with_action("Settings…", go(Screen::Settings)).id("app-settings").key_equivalent(chord(shortcuts::SETTINGS)),
        MenuItem::new("New Card", new_card).menu("File").key_equivalent(chord(shortcuts::NEW_CARD)),
        MenuItem::new("Send Feedback…", send_feedback).menu("Help"),
    ];
    for (n, (screen, name)) in shortcuts::PAGES.into_iter().enumerate() {
        items.push(MenuItem::with_action(name, go(screen)).id(format!("view-{name}")).menu("View").key_equivalent(chord(&shortcuts::page(n))));
    }
    items
}

/// Whether the app starts its own server: not attached to one, and windowed
/// (or `--realtime`).
fn starts_server() -> bool {
    let attached = std::env::var("BENTO_SERVER_URL").is_ok_and(|u| !u.trim().is_empty());
    !attached && (!rune::is_headless() || std::env::args().any(|a| a == "--realtime"))
}

/// Keeps Rune's macOS launch in AppKit's own order. Rune's parallel warm-up and its first window
/// drawn inside `applicationWillFinishLaunching:` can break the app's Dock connection on macOS 27,
/// so the Dock shows a responsive app as "Application Not Responding" (fixed upstream in Rune
/// 657ec3e90e, after the revision this app pins).
fn plain_launch() {
    for name in ["RUNE_LAUNCH_PLAIN", "RUNE_WINDOW_AFTER_LAUNCH"] {
        if std::env::var_os(name).is_none() {
            // SAFETY: the first thing `main` does, before any thread starts.
            unsafe { std::env::set_var(name, "1") };
        }
    }
}

fn main() {
    plain_launch();
    telemetry::load();
    let mut instance = None;
    if starts_server() {
        match instance::claim(&data::data_dir()) {
            instance::Claim::First(i) => instance = Some(i),
            instance::Claim::Running => {
                eprintln!("Bento Native is already open on {}, and was brought forward.", data::data_dir().display());
                return;
            }
            instance::Claim::Stuck => {
                eprintln!("Another Bento holds {} and is not answering.", data::data_dir().display());
                std::process::exit(1);
            }
        }
        shell_env::warm();
        telemetry::start();
    }
    let chrome = Chrome { full_size_content: true, traffic_lights: Some((16.0, 25.0)), drag_regions: true };
    let mut app = rune::App::new(AppSpec {
        on_key: Some(on_key),
        setup: Some(setup),
        poll: Some(poll),
        min_size: Some((900.0, 600.0)),
        scenes: SCENES
            .iter()
            .copied()
            .chain(pages::scenes())
            .chain(screens::card::SCENES.iter().copied())
            .chain(screens::drawer::SCENES.iter().copied())
            .chain(screens::onboarding::SCENES.iter().copied())
            .chain(screens::feedback::SCENES.iter().copied())
            .collect::<Vec<_>>()
            .leak(),
        ..AppSpec::new("Bento Native", (1440.0, 900.0), State::new, screens::view)
    });
    let update = updates::Updates::new(None).menu();
    for item in menus(update) {
        app = app.menu_item(item);
    }
    MENU.set(Some((app.handle(), update)));
    if let Some(i) = instance.as_mut() {
        let handle = app.handle();
        i.listen(move || handle.open());
    }
    let opener = std::sync::Mutex::new(app.handle());
    rune_notify::on_click(move |click| {
        let (Some(project), Some(thread)) = (click.get("project").map(str::to_owned), click.get("thread").map(str::to_owned)) else { return };
        let handle = opener.lock().unwrap_or_else(|e| e.into_inner());
        handle.open();
        handle.update(move |s, _| pages::project::news::clicked(s, &project, &thread));
    });
    let handle = app.handle();
    // Closing the window hides it and leaves the server and its agents
    // working. Quit stops the server.
    app.keep_running()
        .standard_menus()
        .chrome(chrome)
        // Transparent from the start, so Liquid Glass can be turned on without reopening the window.
        .window_options(rune::WindowOptions { transparent: true, ..Default::default() })
        .compositor(metal::Metal::default())
        .on_quit(on_quit)
        // The server starts after the first frame, so the window shows at once.
        .on_ready(move |window| {
            DOCK.set(Some((window.clone(), 0)));
            let waker = handle.clone();
            handle.update(move |s, _| {
                data::start_once(s);
                if s.updates.disabled().is_none() {
                    sparkle::start(move || waker.wake());
                }
            })
        })
        .run();
    drop(instance);
}

#[cfg(test)]
mod tests {
    #[test]
    fn menus_build() {
        assert_eq!(super::menus(super::updates::Updates::new(None).menu()).len(), 11);
    }
}
