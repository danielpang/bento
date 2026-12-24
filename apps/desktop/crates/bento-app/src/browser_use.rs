//! The pointer in a composer: which browser this conversation's agents may
//! use, if any.

use bento_client::BrowserChoice;
use rune::El;
use rune_kit::{IconButtonVariant, Kit, Menu, MenuItem, Placement};

use crate::data;
use crate::icons;
use crate::pages::settings::{self, Section};
use crate::state::{Screen, State};

/// The tools Bento can hand a browser to.
const TOOLS: [&str; 3] = ["claude-code", "codex", "opencode"];

/// The composer a switch sits in.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Place {
    /// The new session or new workstream form, which has no conversation yet.
    Compose,
    Session,
    /// The board's card drawer, and a workstream's thread.
    Card,
}

pub enum Msg {
    Set { feature: String, before: Option<BrowserChoice>, result: Result<(), String> },
}

struct Now {
    cli: String,
    choice: Option<BrowserChoice>,
}

fn now(s: &State, place: Place) -> Option<Now> {
    let page = crate::pages::sessions::showing(s);
    match place {
        Place::Compose => page.compose.as_ref().map(|c| Now { cli: c.cli.to_owned(), choice: c.browser }),
        Place::Session => {
            let o = page.open.as_ref()?;
            Some(Now { cli: o.latest_agent()?.cli.clone(), choice: o.detail.as_ref()?.feature.browser })
        }
        Place::Card => {
            let r = s.review.of(s.selected.as_deref()?)?;
            let d = r.detail.as_ref()?;
            let agent = r.profiles.iter().find(|p| Some(&p.id) == d.runs.first().map(|run| &run.agent_profile_id))?;
            Some(Now { cli: agent.cli.clone(), choice: d.feature.browser })
        }
    }
}

/// The switch and, while open, its menu. None where the agent's tool has no way to use a browser.
pub fn control(s: &State, place: Place, key: &str, disabled: bool, k: &Kit, layer: &mut Vec<El>) -> Option<El> {
    let Now { cli, choice } = now(s, place).filter(|n| TOOLS.contains(&n.cli.as_str()))?;
    let open = s.browser_menu == Some(place);
    let name = match choice {
        None => "Let agents use a browser",
        Some(BrowserChoice::Bento) => "Agents can use Bento's browser",
        Some(BrowserChoice::Own) => "Agents can use your browser",
    };
    let trigger = icons::button(&icons::POINTER, name)
        .variant(IconButtonVariant::GhostMuted)
        .pressed(choice.is_some())
        .disabled(disabled)
        .on_press(move |s: &mut State| s.browser_menu = (s.browser_menu != Some(place)).then_some(place))
        .build(k)
        .size(28.0, 28.0)
        .radius(8.0)
        .key(key.to_owned());
    let item = |to: Option<BrowserChoice>, name: &str, words: &str| {
        let cli = cli.clone();
        MenuItem::new(name.to_owned()).key(format!("{key}-{}", name.to_lowercase().replace(' ', "-"))).description(words.to_owned()).radio(choice == to).on_select(move |s: &mut State| {
            s.browser_menu = None;
            if choice != to {
                set(s, place, &cli, choice, to);
            }
        })
    };
    let mut menu = Menu::new(format!("{key}-menu"))
        .label("Which browser agents may use")
        .trigger(trigger)
        .placement(Placement::TopStart)
        .gutter(6.0)
        .min_width(280.0)
        .padding(5.0)
        .inner_border(1.0)
        .open(open && !disabled)
        .on_close(|s: &mut State| s.browser_menu = None)
        .item(item(None, "No browser", "Agents work without one"));
    if s.browsing.supported || choice == Some(BrowserChoice::Bento) {
        menu = menu.item(item(Some(BrowserChoice::Bento), "Bento's browser", "In a tab you can watch, beside the conversation"));
    }
    Some(menu.item(item(Some(BrowserChoice::Own), "Your own browser", "Signed in as you, through an extension")).build(k, layer))
}

fn set(s: &mut State, place: Place, cli: &str, before: Option<BrowserChoice>, choice: Option<BrowserChoice>) {
    let feature = match place {
        Place::Compose => {
            if let Some(c) = crate::pages::sessions::compose_of(s) {
                c.browser = choice;
            }
            None
        }
        Place::Session => crate::pages::sessions::showing(s).open.as_ref().map(|o| o.feature.clone()),
        Place::Card => s.selected.clone(),
    };
    if let Some(feature) = feature {
        show(s, &feature, choice);
        let sent = s.conn.spawn({
            let feature = feature.clone();
            move |c| Msg::Set { result: c.set_feature_browser(&feature, choice).map(drop).map_err(data::err), feature, before }
        });
        if !sent {
            show(s, &feature, before);
            return;
        }
    }
    if let Some(browser) = choice {
        crate::telemetry::capture("browser_turned_on", serde_json::json!({ "cli": cli, "browser": browser }));
    }
    if choice == Some(BrowserChoice::Own) {
        settings::browser::check(s, cli);
    }
}

/// Puts the setting on every copy of the conversation this window holds.
fn show(s: &mut State, feature: &str, choice: Option<BrowserChoice>) {
    if let Some(d) = crate::pages::sessions::open_of(s, feature).and_then(|o| o.detail.as_mut()) {
        d.feature.browser = choice;
    }
    if s.review.feature == feature
        && let Some(d) = s.review.detail.as_mut()
    {
        d.feature.browser = choice;
    }
}

pub fn apply(s: &mut State, m: Msg) {
    let Msg::Set { feature, before, result } = m;
    if let Err(e) = result {
        show(s, &feature, before);
        s.toast(e);
    }
}

pub fn open_settings(s: &mut State) {
    settings::show_section(s, Section::Browser);
    crate::pages::show(s, Screen::Settings);
}
