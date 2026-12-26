//! Bento for Mac. `cargo run` starts the local server (the sidecar) and shows its board;
//! `-- --snap board.png --scene board` renders a fixture scene headless with no server.

mod data;
mod errors;
mod agent_command;
mod app_icon;
mod agent_marks;
mod attach;
mod clock;
mod backdrop;
mod browser;
mod browser_use;
mod fixtures;
mod icons;
mod instance;
mod media;
mod metal;
mod model;
mod pages;
mod reader;
mod screens;
mod shell_env;
mod shortcuts;
mod sidecar;
#[cfg(target_os = "linux")]
mod linux_tray;
#[cfg(target_os = "linux")]
mod linux_updates;
#[cfg(not(target_os = "linux"))]
mod sparkle;
mod skills;
mod state;
mod suggestions;
mod telemetry;
#[cfg(feature = "tear")]
mod tear_models;
mod theme;
mod updates;
mod view;

/// What updates the app: Sparkle on macOS, the AppImage itself on Linux.
mod updater {
    #[cfg(target_os = "linux")]
    pub use crate::linux_updates::*;
    #[cfg(not(target_os = "linux"))]
    pub use crate::sparkle::*;
}

use std::cell::RefCell;
use std::time::Duration;

use rune::{AppHandle, AppSpec, Chrome, KeyEvent, MenuItem, Shortcut, Tx, Waker};
use rune_kit::shell;

use state::{Phase, Screen, State};

fn on_key(s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
    s.enter(state::window_id(tx.window_key()));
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
    // On macOS the Workstream menu item claims ⌘W from the standard Close item.
    // Keep Close available from the Window menu and give it a separate keyboard shortcut.
    if rune::Chord::parse(shortcuts::CLOSE_WINDOW).is_ok_and(|c| c.matches_tx(ev, tx)) {
        tx.close_window();
        return true;
    }
    if menu_keys(s, ev, tx) {
        return true;
    }
    if ev.is_command(',') && s.phase == state::Phase::Ready {
        pages::show(s, state::Screen::Settings);
        return true;
    }
    if ev.is_command('i') && ev.mods.alt {
        // The reader has no closed state to come back from: closing it shows what it covered.
        if s.reader.is_open() { s.reader.close() } else { s.inspector_mut().toggle() }
        return true;
    }
    if ev.key == rune::Key::Escape && s.reader.is_open() {
        s.reader.close();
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

/// The menu bar's shortcuts, where there is no menu bar to take them.
#[cfg(not(target_os = "macos"))]
fn menu_keys(s: &mut State, ev: &KeyEvent, tx: &mut Tx) -> bool {
    let pressed = |keys: &str| rune::Chord::parse(keys).is_ok_and(|c| c.matches_tx(ev, tx));
    if pressed(shortcuts::NEW_WINDOW) {
        new_window(s, tx);
        return true;
    }
    if pressed(shortcuts::NEW_CARD) {
        new_card(s, tx);
        return true;
    }
    for &(_, keys, action) in CREATE_ACTIONS {
        if pressed(keys) {
            action(s, tx);
            return true;
        }
    }
    for (n, (screen, _)) in shortcuts::PAGES.into_iter().enumerate() {
        if pressed(&shortcuts::page(n)) {
            go(screen)(s, tx);
            return true;
        }
    }
    for &(_, keys, action) in THEME_ACTIONS {
        if pressed(keys) {
            action(s, tx);
            return true;
        }
    }
    if pressed("mod+q") {
        tx.quit();
        return true;
    }
    false
}

#[cfg(target_os = "macos")]
fn menu_keys(_: &mut State, _: &KeyEvent, _: &mut Tx) -> bool {
    false
}

fn setup(s: &mut State, waker: Waker) {
    s.conn.set_waker(waker);
}

fn poll(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    let changed = data::drain(s);
    let mut windows = false;
    let mut waiting = 0;
    s.each_window(|s| {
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
        let suggested = suggestions::poll(s, t, tx);
        let browsed = browser::poll(s, tx);
        waiting = waiting.max(pages::project::waiting_on_person(s));
        windows |= aged || uncopied || paged || carded || suggested || browsed;
    });
    let updated = poll_updates(s, t, tx);
    let onboarded = screens::onboarding::poll(s);
    telemetry::poll(s, tx);
    badge(waiting);
    changed || windows || updated || onboarded
}

/// A window's view, drawn from its own desk.
fn window_view(s: &State, cx: &mut rune::Cx<State>) -> rune::El {
    // SAFETY: nothing has read from a desk yet in this view.
    unsafe { s.enter_for_view(state::window_id(cx.window_key())) };
    browser::link_menu(screens::view(s, cx))
}

/// Brings the window an input event is for to the front of the state, before any handler of
/// its runs. Consumes nothing.
fn on_window_event(s: &mut State, _: &rune::WindowEvent, tx: &mut Tx) -> bool {
    s.enter(state::window_id(tx.window_key()));
    false
}

fn on_focus(s: &mut State, focused: bool, tx: &mut Tx) {
    if focused {
        s.focused = state::window_id(tx.window_key());
        s.enter(s.focused);
    }
}

fn on_window_closed(s: &mut State, tx: &mut Tx) {
    s.remove_window(state::window_id(tx.window_key()));
}

/// Opens another window on the project and page of the one in front, with nothing selected.
fn new_window(s: &mut State, tx: &mut Tx) {
    s.enter(s.focused);
    if s.phase != Phase::Ready {
        return;
    }
    let (project, screen) = (s.project.clone(), s.screen);
    let mut desk = state::Desk::new();
    desk.sidebar.set_open(s.sidebar.is_open());
    let id = s.add_window(desk);
    if let Some(project) = project {
        data::select_project(s, &project);
    }
    pages::show(s, screen);
    tx.open_shared_window(window_spec(id));
}

fn window_spec(id: state::WinId) -> rune::SharedWindowSpec<State> {
    rune::SharedWindowSpec::new(state::window_key(id), "Bento", (1440.0, 900.0), window_view)
        .min_size((900.0, 600.0))
        .chrome(CHROME)
        .options(transparent_window())
        .compositor(metal::Metal::default())
        .poll(poll)
        .on_key(on_key)
        .on_focus(on_focus)
        .on_window_event(on_window_event)
        .on_close(on_window_closed)
}

const CHROME: Chrome = Chrome { full_size_content: true, traffic_lights: Some((16.0, 25.0)), drag_regions: true };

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
    let events = updater::drain();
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

/// Hands a request to the updater. A failure is shown, except the launch check's.
pub(crate) fn request_update(s: &mut State, r: updates::Request) {
    if updater::perform(r) {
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
    theme::trial::settle();
    s.conn.shutdown();
}

const SCENES: &[pages::Scene] = &[
    ("board", fixtures::board),
    ("readme", readme_dark),
    ("readme-light", readme_light),
    ("no-inspector", fixtures::no_inspector),
    ("board-glass", board_glass),
    ("board-picture", board_picture),
    ("board-own-scene", board_own_scene),
    ("board-shader-aurora", board_shader_aurora),
    ("board-shader-aurora-light", board_shader_aurora_light),
    ("board-shader-plasma", board_shader_plasma),
    ("board-shader-stars", board_shader_stars),
    ("board-daybreak", board_daybreak),
    ("board-daybreak-light", board_daybreak_light),
    ("board-tide", board_tide),
    ("board-tide-light", board_tide_light),
    ("board-ink", board_ink),
    ("board-ink-light", board_ink_light),
    ("board-riso", board_riso),
    ("board-riso-light", board_riso_light),
    ("board-lava", board_lava),
    ("board-lava-light", board_lava_light),
    ("board-arcade", board_arcade),
    ("board-arcade-light", board_arcade_light),
    ("board-acrylic", board_acrylic),
    ("board-acrylic-light", board_acrylic_light),
    ("board-marble", board_marble),
    ("board-marble-light", board_marble_light),
    ("board-oil", board_oil),
    ("board-oil-light", board_oil_light),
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

fn readme_dark(s: &mut State) {
    pages::project::readme(s);
    backdrop::fixtures::bundled(s, "bento-dark");
    s.settings.mode = pages::settings::Mode::Dark;
}

fn readme_light(s: &mut State) {
    pages::project::readme(s);
    backdrop::fixtures::bundled(s, "bento-light");
    s.settings.mode = pages::settings::Mode::Light;
}

fn board_glass(s: &mut State) {
    fixtures::board(s);
    backdrop::fixtures::glass(s);
}

fn board_picture(s: &mut State) {
    fixtures::board(s);
    backdrop::fixtures::picture(s);
}

fn board_own_scene(s: &mut State) {
    fixtures::board(s);
    pages::settings::fixtures::own_animated(s);
}

fn board_shader(s: &mut State, i: usize, mode: pages::settings::Mode) {
    fixtures::board(s);
    pages::settings::fixtures::own_shader(s, i, mode);
}

fn board_shader_aurora(s: &mut State) {
    board_shader(s, 0, pages::settings::Mode::Dark);
}

fn board_shader_aurora_light(s: &mut State) {
    board_shader(s, 0, pages::settings::Mode::Light);
}

fn board_shader_plasma(s: &mut State) {
    board_shader(s, 1, pages::settings::Mode::Dark);
}

fn board_shader_stars(s: &mut State) {
    board_shader(s, 2, pages::settings::Mode::Dark);
}

macro_rules! board_animated {
    ($($dark:ident $light:ident $id:literal),*) => {$(
        fn $dark(s: &mut State) {
            fixtures::board(s);
            pages::settings::fixtures::animated(s, $id, pages::settings::Mode::Dark);
        }
        fn $light(s: &mut State) {
            fixtures::board(s);
            pages::settings::fixtures::animated(s, $id, pages::settings::Mode::Light);
        }
    )*};
}
board_animated!(board_daybreak board_daybreak_light "daybreak", board_tide board_tide_light "tide", board_ink board_ink_light "ink", board_riso board_riso_light "riso", board_lava board_lava_light "lava", board_arcade board_arcade_light "arcade", board_acrylic board_acrylic_light "acrylic", board_marble board_marble_light "marble", board_oil board_oil_light "oil");

fn boot_cancelled(s: &mut State) {
    s.phase = Phase::Failed(sidecar::CANCELLED.into());
}

fn chord(keys: &str) -> Shortcut {
    keys.parse().expect("a valid shortcut")
}

fn go(screen: Screen) -> impl Fn(&mut State, &mut Tx) + Send + Sync + 'static {
    move |s, _| {
        s.enter(s.focused);
        if s.phase == Phase::Ready {
            pages::show(s, screen);
        }
    }
}

fn new_card(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    if s.phase == Phase::Ready && s.project.is_some() {
        pages::show(s, Screen::Board);
        if s.new_card.is_none() {
            screens::new_card::open(s);
        }
    }
}

fn new_session(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    if s.phase == Phase::Ready && s.project.is_some() {
        pages::show(s, Screen::Sessions);
        s.sessions.archive = None;
        if s.sessions.compose.is_none() {
            pages::sessions::compose(s);
        }
    }
}

fn new_workstream(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    if s.phase == Phase::Ready && s.project.is_some() {
        pages::show(s, Screen::Project);
        pages::project::new_chat(s);
    }
}

fn new_project(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    if s.phase == Phase::Ready {
        screens::new_project::open(s);
    }
}

fn send_feedback(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    if s.phase == Phase::Ready {
        screens::feedback::open(s);
    }
}

fn toggle_browser(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    if s.phase == state::Phase::Ready {
        browser::toggle(s);
    }
}

fn next_theme(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    pages::settings::cycle_theme(s, true);
}

fn previous_theme(s: &mut State, _: &mut Tx) {
    s.enter(s.focused);
    pages::settings::cycle_theme(s, false);
}

type MenuAction = fn(&mut State, &mut Tx);

const THEME_ACTIONS: &[(&str, &str, MenuAction)] = &[
    ("Next Theme", shortcuts::NEXT_THEME, next_theme),
    ("Previous Theme", shortcuts::PREVIOUS_THEME, previous_theme),
];

const CREATE_ACTIONS: &[(&str, &str, MenuAction)] = &[
    ("New Session", shortcuts::NEW_SESSION, new_session),
    ("New Workstream", shortcuts::NEW_WORKSTREAM, new_workstream),
    ("New Project…", shortcuts::NEW_PROJECT, new_project),
];

/// The menu bar beside winit's app menu and the standard Edit and Window
/// menus. `update` is the update item's title and whether it can be picked
/// (`Updates::menu`).
fn menus(update: (&'static str, bool)) -> Vec<MenuItem<State>> {
    let mut items = vec![
        MenuItem::new(update.0, check_for_updates).id("app-updates").enabled(update.1),
        MenuItem::separator(),
        MenuItem::with_action("Settings…", go(Screen::Settings)).id("app-settings").key_equivalent(chord(shortcuts::SETTINGS)),
        MenuItem::new("New Window", new_window).menu("File").key_equivalent(chord(shortcuts::NEW_WINDOW)),
        MenuItem::new("New Window", new_window).id("dock-new-window").dock(),
        MenuItem::new("New Card", new_card).menu("File").key_equivalent(chord(shortcuts::NEW_CARD)),
    ];
    for &(title, keys, action) in CREATE_ACTIONS {
        items.push(MenuItem::new(title, action).menu("File").key_equivalent(chord(keys)));
    }
    // From the menu, because a page that has the keyboard keeps every other key.
    items.push(MenuItem::new("Browser", toggle_browser).menu("View").key_equivalent(chord(shortcuts::BROWSER)));
    let themes = THEME_ACTIONS.iter().map(|&(title, keys, action)| MenuItem::new(title, action).key_equivalent(chord(keys)));
    items.push(MenuItem::submenu("Theme", themes).menu("View"));
    items.push(MenuItem::new("Send Feedback…", send_feedback).menu("Help"));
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

fn transparent_window() -> rune::WindowOptions {
    let mut options = rune::WindowOptions::default();
    options.transparent = true;
    options
}

#[cfg(feature = "tear")]
fn main() {
    tear_models::serve();
}

/// `--check-theme <folder>`: says what is wrong with the theme in a folder, and exits.
fn check_theme() {
    let mut args = std::env::args().skip_while(|a| a != "--check-theme").skip(1);
    if !std::env::args().any(|a| a == "--check-theme") {
        return;
    }
    let Some(folder) = args.next() else {
        eprintln!("--check-theme needs a theme's folder.");
        std::process::exit(2);
    };
    match theme::library::check(std::path::Path::new(&folder)) {
        Ok(theme) => println!("{}: no problems found.", theme.name),
        Err(why) => {
            eprintln!("{why}");
            std::process::exit(1);
        }
    }
    std::process::exit(0);
}

#[cfg(not(feature = "tear"))]
fn main() {
    check_theme();
    telemetry::load();
    let mut instance = None;
    let mut errors = None;
    if starts_server() {
        match instance::claim(&data::data_dir()) {
            instance::Claim::First(i) => instance = Some(i),
            instance::Claim::Running => {
                eprintln!("Bento is already open on {}, and was brought forward.", data::data_dir().display());
                return;
            }
            instance::Claim::Stuck => {
                eprintln!("Another Bento holds {} and is not answering.", data::data_dir().display());
                std::process::exit(1);
            }
        }
        shell_env::warm();
        telemetry::start();
        errors = errors::start();
    }
    // After the claim: a second launch that only brings the first forward ended no trial.
    if !rune::is_headless() {
        theme::trial::start(&data::data_dir().join("mac-app"), theme::trial::asked_off());
    }
    let mut app = rune::App::new(AppSpec {
        on_key: Some(on_key),
        setup: Some(setup),
        poll: Some(poll),
        min_size: Some((900.0, 600.0)),
        scenes: SCENES
            .iter()
            .copied()
            .chain(pages::scenes())
            .chain(browser::SCENES.iter().copied())
            .chain(screens::card::SCENES.iter().copied())
            .chain(screens::drawer::SCENES.iter().copied())
            .chain(screens::onboarding::SCENES.iter().copied())
            .chain(screens::feedback::SCENES.iter().copied())
            .chain(skills::scenes::SCENES.iter().copied())
            .chain(screens::new_project::SCENES.iter().copied())
            .collect::<Vec<_>>()
            .leak(),
        ..AppSpec::new("Bento", (1440.0, 900.0), State::new, window_view)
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
    #[cfg(target_os = "linux")]
    let _tray = linux_tray::start(app.handle());
    let handle = app.handle();
    // Closing the window hides it and leaves the server and its agents
    // working. Quit stops the server.
    app.keep_running()
        .standard_menus()
        .chrome(CHROME)
        // Transparent from the start, so Liquid Glass can be turned on without reopening the window.
        .window_options(transparent_window())
        .compositor(metal::Metal::default())
        // Unsteered motion (a theme's scene, a halo) needs no more; input still runs at full rate.
        .ambient_fps(backdrop::launch_fps() as f32)
        .on_quit(on_quit)
        .on_focus(on_focus)
        .on_window_event(on_window_event)
        // The server starts after the first frame, so the window shows at once.
        .on_ready(move |window| {
            DOCK.set(Some((window.clone(), 0)));
            let waker = handle.clone();
            handle.update(move |s, _| {
                data::start_once(s);
                if s.updates.disabled().is_none() {
                    #[cfg(target_os = "linux")]
                    {
                        let quitter = std::sync::Mutex::new(waker.clone());
                        let waker = std::sync::Mutex::new(waker);
                        let lock = |m: &std::sync::Mutex<AppHandle<State>>| m.lock().unwrap_or_else(|e| e.into_inner()).clone();
                        updater::start(move || lock(&waker).wake(), move || lock(&quitter).quit());
                    }
                    #[cfg(not(target_os = "linux"))]
                    updater::start(move || waker.wake());
                }
            })
        })
        .run();
    drop(instance);
    drop(errors);
}

#[cfg(test)]
mod tests {
    #[test]
    fn menus_build() {
        let items = super::menus(super::updates::Updates::new(None).menu());
        assert!(items.len() > super::shortcuts::PAGES.len());
        for &(title, keys, _) in super::CREATE_ACTIONS {
            let item = items.iter().find(|item| item.title() == title).unwrap();
            assert_eq!(item.key_equivalent_shortcut(), Some(&super::chord(keys)));
        }
        let themes = items.iter().find(|item| item.title() == "Theme").and_then(|item| item.children()).unwrap();
        for (item, &(title, keys, _)) in themes.iter().zip(super::THEME_ACTIONS) {
            assert_eq!((item.title(), item.key_equivalent_shortcut()), (title, Some(&super::chord(keys))));
        }
    }

    #[test]
    fn creation_actions_open_the_right_composer_and_keep_drafts() {
        use super::*;
        let mut s = State::new();
        let mut tx = Tx::default();
        fixtures::board(&mut s);

        new_session(&mut s, &mut tx);
        assert_eq!(s.screen, Screen::Sessions);
        s.sessions.compose.as_mut().unwrap().prompt.text = "Session draft".into();

        new_workstream(&mut s, &mut tx);
        assert_eq!(s.screen, Screen::Project);
        assert!(s.chat.new_chat);
        assert!(s.chat.page.compose.is_none());

        new_session(&mut s, &mut tx);
        assert_eq!(s.sessions.compose.as_ref().unwrap().prompt.text, "Session draft");

        s.project = None;
        new_project(&mut s, &mut tx);
        assert!(s.new_project.is_some());
    }
}
