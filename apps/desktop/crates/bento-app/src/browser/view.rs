//! The panel drawn: tabs, the address bar, and the page under them.

use rune::{El, Tx, col, el, row};
use rune_kit::shell::{TabItem, TabItemStatus, TabOrientation, TabStrip};
use rune_kit::{ControlSize, IconButtonVariant, Kit, TextInput};

use super::{Browser, Tab, go, open_outside};
use crate::icons;
use crate::metal;
use crate::screens::parts::key;
use crate::state::State;
use crate::theme::{Tokens, label};

/// What the pane's width leaves the tabs, past its padding and the new tab button.
const BESIDE_TABS: f32 = 60.0;

pub fn globe(b: &Browser, t: &Tokens, k: &Kit) -> El {
    let open = b.is_open();
    let button = icons::button(&icons::GLOBE, if open { "Close the browser" } else { "Open the browser" })
        .pressed(open)
        .on_press(super::toggle)
        .build(k)
        .key("browser-toggle");
    if !b.agent_waiting_to_be_seen() {
        return button;
    }
    let dot = el().size(7.0, 7.0).radius(3.5).fill(t.running).pin(None, Some(4.0), Some(4.0), None).a11y_hidden();
    el().child(button.description("An agent is using it")).child(dot)
}

pub fn panel(s: &State, t: &Tokens, k: &Kit) -> El {
    let b = &s.browser;
    let out = col().key("browser").role("region").label("Browser").w_full().h_full().child(tabs(b, k)).child(bar(b, k)).child(el().w_full().h(1.0).fill(t.line));
    match b.tab() {
        Some(tab) => out.child(page(tab, s.browsing.links_outside, t).grow(1.0).min_h(0.0).w_full()),
        None => out,
    }
}

fn tabs(b: &Browser, k: &Kit) -> El {
    let add = icons::button(&icons::PLUS, "New tab")
        .variant(IconButtonVariant::GhostMuted)
        .control_size(ControlSize::Small)
        .on_press(|s: &mut State| s.browser.new_tab())
        .build(k)
        .key("browser-new-tab");
    let items = b.tabs.iter().map(|tab| {
        let item = TabItem::new(tab.id.as_str(), name(tab)).icon(if tab.feature.is_some() { &icons::POINTER } else { &icons::GLOBE });
        item.status(tab.shown.loading.then_some(TabItemStatus::Busy).or(tab.unseen.then_some(TabItemStatus::Unread)))
    });
    let strip = TabStrip::new("browser-tabs", TabOrientation::Horizontal)
        .tabs(items)
        .active(b.tab().map(|tab| tab.id.as_str()))
        .viewport_width(Some(b.pane.width() - BESIDE_TABS))
        .close_icon(&icons::CLOSE)
        .trailing_action(add)
        .on_select(|s: &mut State, id: &str, _: &mut Tx| s.browser.show_tab(id))
        .on_close(|s: &mut State, id: &str, _: &mut Tx| s.browser.close_tab(id))
        .build(k);
    crate::theme::pane_head(row().px(10.0).child(strip))
}

fn name(tab: &Tab) -> String {
    let shown = &tab.shown;
    if !shown.title.is_empty() {
        return shown.title.clone();
    }
    url::Url::parse(&shown.url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_else(|| "New tab".into())
}

fn bar(b: &Browser, k: &Kit) -> El {
    let shown = b.tab().map(|tab| tab.shown.clone()).unwrap_or_default();
    let button = |glyph, name: &str, on: bool, act: fn(&Tab)| {
        let press = move |s: &mut State| {
            if let Some(tab) = s.browser.tab() {
                act(tab);
            }
        };
        icons::button(glyph, name).disabled(!on).on_press(press).build(k).key(format!("browser-{}", name.to_lowercase()))
    };
    let reload = if shown.loading { button(&icons::CLOSE, "Stop", true, |tab| tab.web.stop()) } else { button(&icons::RETRY, "Reload", !shown.url.is_empty(), |tab| tab.web.reload()) };
    let address = TextInput::new(&b.address)
        .label("Address")
        .placeholder("Search or type an address")
        .width(None)
        .spellcheck(false)
        .on_edit(|s: &mut State| &mut s.browser.address)
        .on_submit(|s: &mut State, _: &mut Tx| go(s))
        .build(k)
        .key("browser-address");
    let url = shown.url.clone();
    let outside = icons::button(&icons::OPEN, "Open in your own browser")
        .disabled(url.is_empty())
        .on_press(move |s: &mut State, tx: &mut Tx| open_outside(s, tx, &url))
        .build(k)
        .key("browser-outside");
    row()
        .w_full()
        .px(10.0)
        .pb(8.0)
        .gap(2.0)
        .center_y()
        .child(button(&icons::BACK, "Back", shown.can_back, |tab| tab.web.back()))
        .child(button(&icons::FORWARD, "Forward", shown.can_forward, |tab| tab.web.forward()))
        .child(reload)
        .child(col().grow(1.0).shrink().min_w(0.0).px(4.0).child(address))
        .child(outside)
}

fn page(tab: &Tab, links_outside: bool, t: &Tokens) -> El {
    let shown = &tab.shown;
    let words = |title: &str, more: &str| {
        col()
            .center()
            .gap(8.0)
            .px(32.0)
            .child(rune::icon(&icons::GLOBE, 26.0).color(t.faint))
            .child(label(title.to_owned(), 15.0, 600.0, t.text))
            .child(label(more.to_owned(), 13.0, 400.0, t.dim).wrap().align(rune::Align::Center).max_w(340.0))
    };
    if let Some(why) = &shown.failure {
        let retry = |s: &mut State, _: &mut Tx| {
            if let Some(tab) = s.browser.tab() {
                tab.web.reload();
            }
        };
        return words("This page did not open", why).key("browser-failure").child(row().pt(6.0).child(key("Try again", metal::KEY, t, Some(retry))));
    }
    if shown.url.is_empty() && !shown.loading {
        let more = if links_outside { "Agents you let use it work in a tab of their own." } else { "Links you click open here, and agents you let use it work in a tab of their own." };
        return words("Bento's browser", more).key("browser-blank");
    }
    // Under the canvas, so notices and menus still draw over the page. White is what a page with no color of its own sits on.
    el().key(format!("browser-page-{}", tab.id)).fill(rune::Color::WHITE).native_view_under(&tab.slot)
}
