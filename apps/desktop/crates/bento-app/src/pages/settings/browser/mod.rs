//! The Browser section of Settings: Bento's own browser and what it brings
//! over from others, and the two ways an agent reaches the person's browser.

mod fixtures;

use std::time::Duration;

use bento_client::BrowserSetup;
use rune::{El, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Kit, SegmentedControl};

use super::{Load, heading, note, panel, state_line, title_row};
use crate::browser::import::{self, Import, Source};
use crate::data;
use crate::icons;
use crate::metal;
use crate::pages::Scene;
use crate::screens::parts::key;
use crate::state::{Screen, State};
use crate::theme::{Tokens, label};

const CLAUDE_EXTENSION: &str = "https://chromewebstore.google.com/detail/fcoeoabgfenejglbffodgkkbkcdhcgfn";

/// How often the page looks again while the extension is being added, and for how long.
const LOOK_EVERY: f64 = 2.0;
const LOOK_FOR: f64 = 180.0;

#[derive(Default)]
pub struct Page {
    pub setup: Load<BrowserSetup>,
    pub connecting: bool,
    pub error: Option<String>,
    /// The browsers here whose cookies Bento can bring over.
    sources: Vec<Source>,
    /// Watching for the extension to connect: when to look next, and when to stop.
    watch: Option<Watch>,
}

struct Watch {
    next: Option<f64>,
    until: Option<f64>,
}

pub enum Msg {
    Setup(Result<BrowserSetup, String>),
    Connected(Result<BrowserSetup, String>),
    /// Asked as a conversation's browser was turned on, for its agent's tool.
    Checked { cli: String, setup: Result<BrowserSetup, String> },
}

fn page(s: &mut State) -> &mut Page {
    &mut s.settings.browser
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Setup(r) => {
            let p = page(s);
            // A failed look while watching keeps what is on screen.
            if r.is_ok() || p.watch.is_none() {
                p.setup = r.into();
            }
            if matches!(&p.setup, Load::Ready(b) if b.browse.connected) {
                p.watch = None;
            }
        }
        Msg::Connected(result) => {
            let p = page(s);
            p.connecting = false;
            match result {
                Ok(setup) => {
                    p.watch = (!setup.browse.connected).then_some(Watch { next: None, until: None });
                    p.setup = Load::Ready(setup);
                }
                Err(e) => p.error = Some(e),
            }
        }
        // A server that cannot answer says why in the conversation, once an agent runs.
        Msg::Checked { setup: Err(_), .. } => {}
        Msg::Checked { cli, setup: Ok(setup) } => {
            if !setup.ready_for(&cli) {
                s.toast_with("Agents cannot reach your browser yet.", "Set up", |s, _| crate::browser_use::open_settings(s));
            }
            page(s).setup = Load::Ready(setup);
        }
    }
}

pub fn enter(s: &mut State) {
    *page(s) = Page::default();
    if s.browsing.supported {
        page(s).sources = import::sources();
        s.browsing.import.outcome = None;
        s.browsing.import.confirming_clear = false;
    }
    load(s);
}

fn load(s: &mut State) {
    s.conn.spawn(|c| super::Msg::Browser(Msg::Setup(c.browser_setup().map_err(data::err))));
}

/// Says so when nothing here lets `cli` use a browser.
pub fn check(s: &mut State, cli: &str) {
    let cli = cli.to_owned();
    s.conn.spawn(move |c| super::Msg::Browser(Msg::Checked { cli, setup: c.browser_setup().map_err(data::err) }));
}

/// Looks again while the person adds the extension in their browser.
pub fn poll(s: &mut State, now: f64, tx: &mut Tx) -> bool {
    if s.screen != Screen::Settings || s.settings.section != super::Section::Browser {
        return false;
    }
    let Some(w) = page(s).watch.as_mut() else { return false };
    if now > *w.until.get_or_insert(now + LOOK_FOR) {
        page(s).watch = None;
        return true;
    }
    let due = *w.next.get_or_insert(now + LOOK_EVERY) <= now;
    if due {
        w.next = Some(now + LOOK_EVERY);
    }
    let next = w.next.unwrap_or(now) - now;
    tx.wake_after(Duration::from_secs_f64(next.max(0.05)));
    if due {
        load(s);
    }
    false
}

fn connect(s: &mut State) {
    let p = page(s);
    p.connecting = true;
    p.error = None;
    if !s.conn.spawn(|c| super::Msg::Browser(Msg::Connected(c.connect_browse().map_err(data::err)))) {
        page(s).connecting = false;
    }
}

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let p = &s.settings.browser;
    let refresh = icons::button(&icons::RETRY, "Check again").on_press(load).build(k).key("browser-refresh");
    let head = row()
        .w_full()
        .items_start()
        .gap(12.0)
        .child(heading("Browser", "Agents can open pages, click and type in a browser. Choose which one for each conversation with the pointer beside its message box.", t).shrink().grow(1.0))
        .child(refresh);
    let mut out = col().w_full().gap(14.0).child(head);
    if s.browsing.supported {
        out = out.child(links(s.browsing.links_outside, t, k)).child(bentos(p, &s.browsing.import, t, k));
    }
    let setup = match &p.setup {
        Load::Ready(b) => b,
        Load::Loading => return out.child(state_line("Checking this computer.", t)),
        Load::Failed(e) => return out.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("browser-failed")),
    };
    if !setup.on_this_computer {
        return out.child(panel("browser-sandbox", t).child(note("Agents run in a sandbox, which cannot reach the browser on this computer. Choose Local process under Local Bento to use it.", t)));
    }
    out.child(claude(setup, t, k)).child(browse(p, setup, t))
}

/// Where a link clicked in the app opens.
fn links(outside: bool, t: &Tokens, k: &Kit) -> El {
    let pick = SegmentedControl::new(&["Bento's browser", "Your default browser"], Some(usize::from(outside)))
        .label("Open links in")
        .fit()
        .on_pick(|s: &mut State, i, _: &mut Tx| crate::browser::choose_links(s, i == 1))
        .build(k)
        .key("browser-links");
    panel("browser-links-panel", t)
        .child(title_row("Open links in", Some(pick), t))
        .child(note("Links in conversations, pull requests and artifacts. Sign in pages always open in your default browser.", t))
}

/// Bento's own browser: signing in with what other browsers here have, and signing out of it all.
fn bentos(p: &Page, import: &Import, t: &Tokens, k: &Kit) -> El {
    let words = if p.sources.is_empty() {
        "Found no browser here to bring sign ins from. Safari's cookies are closed to other apps."
    } else {
        "Bring over the cookies of another browser's last used profile to be signed in here too. Agents you let use it are signed in with you. Safari's cookies are closed to other apps."
    };
    let mut keys = row().w_full().gap(8.0).center_y().flex_wrap();
    for source in p.sources.clone() {
        let name = if import.busy == Some(source.name) { format!("Importing from {}…", source.name) } else { format!("Import from {}", source.name) };
        let id = format!("browser-import-{}", source.name.to_lowercase());
        let press = move |s: &mut State| import::start(s, source.clone());
        keys = keys.child(Button::new(name).variant(ButtonVariant::Neutral).disabled(import.busy.is_some()).on_press(press).build(k).key(id));
    }
    let clear = if import.confirming_clear { "Press again to clear" } else { "Clear cookies and data" };
    let keys = keys.child(spacer()).child(Button::new(clear).variant(ButtonVariant::Ghost).on_press(import::clear).build(k).key("browser-clear"));
    let out = panel("browser-bento", t).child(title_row("Bento's browser", None, t)).child(note(words, t)).child(keys);
    match &import.outcome {
        Some(Ok(said)) => out.child(note(said, t).key("browser-imported")),
        Some(Err(e)) => out.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("browser-import-failed")),
        None => out,
    }
}

/// The person's browsers read as one phrase: "Chrome and Brave".
fn listed(names: &[String]) -> String {
    match names {
        [] => String::new(),
        [one] => one.clone(),
        [rest @ .., last] => format!("{} and {last}", rest.join(", ")),
    }
}

fn status(text: String, good: bool, t: &Tokens) -> El {
    let color = if good { t.succeeded } else { t.faint };
    row().gap(7.0).center_y().child(rune::el().size(7.0, 7.0).radius(4.0).fill(color)).child(label(text, 12.0, 450.0, if good { t.dim } else { t.faint }))
}

fn claude(setup: &BrowserSetup, t: &Tokens, k: &Kit) -> El {
    let browsers = &setup.claude.browsers;
    let state = if browsers.is_empty() { "Extension not found".to_owned() } else { format!("Extension in {}", listed(browsers)) };
    let get = icons::button(&icons::OPEN, "Open its Chrome Web Store page")
        .on_press(|s: &mut State, tx: &mut Tx| crate::browser::open_outside(s, tx, CLAUDE_EXTENSION))
        .build(k)
        .key("browser-claude-extension");
    panel("browser-claude", t)
        .child(title_row("Claude in Chrome", Some(row().gap(8.0).center_y().child(status(state, !browsers.is_empty(), t)).child(get)), t))
        .child(note("For Claude Code signed in with a Claude account. Sign in to the extension with the same account.", t))
}

fn browse(p: &Page, setup: &BrowserSetup, t: &Tokens) -> El {
    let b = &setup.browse;
    let mut out = panel("browser-browse", t)
        .child(title_row("OpenCode Browse", Some(status(if b.connected { "Connected" } else { "Not connected" }.into(), b.connected, t)), t))
        .child(note("For Codex, opencode, and Claude Code on an API key.", t));
    if !b.connected {
        let words = if p.watch.is_some() {
            "Add the extension in the page that opened. This page notices when it connects."
        } else if b.installed {
            "Its extension is not connected to a browser."
        } else {
            "Bento installs it, then opens the page where you add its extension."
        };
        let name = match (p.connecting, p.watch.is_some()) {
            (true, _) => "Setting up…",
            (_, true) => "Open the page again",
            _ => "Set up",
        };
        out = out.child(
            row()
                .w_full()
                .gap(12.0)
                .center_y()
                .child(note(words, t).shrink())
                .child(spacer())
                .child(key(name, metal::KEY, t, (!p.connecting).then_some(|s: &mut State, _: &mut Tx| connect(s))).key("browser-browse-connect")),
        );
    }
    if let Some(e) = &p.error {
        out = out.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("browser-error"));
    }
    out
}

pub const SCENES: &[Scene] = &[
    ("settings/browser", fixtures::fresh),
    ("settings/browser-adding", fixtures::adding),
    ("settings/browser-connected", fixtures::connected),
    ("settings/browser-sandbox", fixtures::sandbox),
    ("settings/browser-failed", fixtures::failed),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browsers_read_as_a_phrase() {
        let names = |n: &[&str]| listed(&n.iter().map(|x| (*x).to_owned()).collect::<Vec<_>>());
        assert_eq!(names(&["Chrome"]), "Chrome");
        assert_eq!(names(&["Chrome", "Brave", "Arc"]), "Chrome, Brave and Arc");
    }

    #[test]
    fn it_watches_only_until_the_extension_connects() {
        let mut s = State::new();
        s.screen = Screen::Settings;
        s.settings.section = super::super::Section::Browser;
        apply(&mut s, Msg::Connected(Ok(BrowserSetup::default())));
        assert!(s.settings.browser.watch.is_some());
        let mut done = BrowserSetup::default();
        done.browse.connected = true;
        apply(&mut s, Msg::Setup(Ok(done)));
        assert!(s.settings.browser.watch.is_none());
        apply(&mut s, Msg::Connected(Ok(BrowserSetup::default())));
        poll(&mut s, 0.0, &mut Tx::default());
        assert!(poll(&mut s, LOOK_FOR + 1.0, &mut Tx::default()), "and not for ever");
        assert!(s.settings.browser.watch.is_none());
    }
}
