//! The browser panel: a thin browser that takes the side pane's place. Links
//! in the app open here, and an agent given Bento's browser works a tab of
//! its own in it. Each window has its own tabs.

mod agent;
#[cfg(any(test, target_os = "macos"))]
mod cookies;
mod fixtures;
pub mod import;
mod view;
mod web_view;

use std::time::Duration;

use rune::{El, NativeView, TextEdit, Tx};
use rune_kit::Kit;
use rune_kit::shell::PaneState;

use crate::state::State;
use crate::theme::Tokens;
pub use agent::start;
use bento_client::BrowserRequest;
pub use fixtures::SCENES;
use web_view::{Shown, WebView};

/// How often the panel looks at its pages, which change on their own.
const LOOK_LOADING: f64 = 0.1;
const LOOK_IDLE: f64 = 0.5;

/// One window's tabs. The pane is open or shut; its tabs live on either way.
pub struct Browser {
    pub pane: PaneState,
    tabs: Vec<Tab>,
    active: usize,
    address: TextEdit,
    next_tab: u64,
}

struct Tab {
    id: String,
    /// The conversation whose agent works this tab.
    feature: Option<String>,
    /// An agent opened it and the person has not looked yet.
    unseen: bool,
    web: WebView,
    slot: NativeView,
    shown: Shown,
}

impl Default for Browser {
    fn default() -> Browser {
        let mut pane = PaneState::new(620.0).range(360.0, 1200.0);
        pane.set_open(false);
        Browser { pane, tabs: Vec::new(), active: 0, address: TextEdit::new(""), next_tab: 0 }
    }
}

/// What the app holds once for every window.
pub struct Host {
    /// Whether this computer can draw web pages in the app.
    pub supported: bool,
    requests: Option<bento_client::StreamHandle>,
    pub import: import::Import,
}

impl Default for Host {
    fn default() -> Host {
        Host { supported: cfg!(target_os = "macos"), requests: None, import: Default::default() }
    }
}

pub enum Msg {
    Asked(BrowserRequest),
    Import(import::Msg),
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Asked(request) => agent::asked(s, request),
        Msg::Import(m) => import::apply(s, m),
    }
}

impl Browser {
    pub fn is_open(&self) -> bool {
        self.pane.is_open()
    }

    fn tab(&self) -> Option<&Tab> {
        self.tabs.get(self.active)
    }

    /// Adds a tab, without showing it.
    fn add(&mut self, web: WebView, feature: Option<String>) -> usize {
        self.next_tab += 1;
        self.tabs.push(Tab { id: format!("tab-{}", self.next_tab), feature, unseen: false, web, slot: NativeView::new(), shown: Shown::default() });
        self.tabs.len() - 1
    }

    fn show(&mut self, index: usize) {
        self.active = index;
        if let Some(tab) = self.tabs.get_mut(index) {
            tab.unseen = false;
            tab.shown = tab.web.shown();
            self.address = TextEdit::new(&tab.shown.url);
            self.address.focused = tab.shown.url.is_empty();
        }
    }

    fn set_open(&mut self, open: bool) {
        self.pane.set_open(open);
        if open {
            if self.tabs.is_empty() {
                self.add(WebView::new(), None);
            }
            self.show(self.active.min(self.tabs.len() - 1));
        }
    }

    fn new_tab(&mut self) {
        let index = self.add(WebView::new(), None);
        self.show(index);
    }

    fn show_tab(&mut self, id: &str) {
        if let Some(index) = self.tabs.iter().position(|t| t.id == id) {
            self.show(index);
        }
    }

    fn close_tab(&mut self, id: &str) {
        let Some(index) = self.tabs.iter().position(|t| t.id == id) else { return };
        self.tabs.remove(index);
        if self.tabs.is_empty() {
            self.active = 0;
            self.pane.set_open(false);
        } else if index < self.active || self.active == self.tabs.len() {
            self.show(self.active - 1);
        } else if index == self.active {
            self.show(index);
        }
    }

    /// Opens an address in a tab of the person's: the blank one in front, or a new one.
    fn open(&mut self, url: &str) {
        if !self.tab().is_some_and(|t| t.feature.is_none() && t.web.shown().url.is_empty()) {
            let index = self.add(WebView::new(), None);
            self.active = index;
        }
        self.tabs[self.active].web.load(url);
        self.set_open(true);
    }

    fn agent_waiting_to_be_seen(&self) -> bool {
        !self.is_open() && self.tabs.iter().any(|t| t.unseen)
    }
}

pub fn toggle(s: &mut State) {
    let open = !s.browser.is_open();
    s.browser.set_open(open);
    if open {
        import::offer(s);
    }
}

/// Opens a link inside Bento, or in the person's own browser where Bento cannot draw pages.
pub fn open_link(s: &mut State, tx: &mut Tx, url: &str) {
    let url = if url.starts_with("www.") { format!("https://{url}") } else { url.to_owned() };
    if s.browsing.supported && is_web(&url) {
        s.browser.open(&url);
        import::offer(s);
    } else {
        open_outside(s, tx, &url);
    }
}

/// For pages that need the person's own browser: sign ins and extensions.
pub fn open_outside(s: &mut State, tx: &mut Tx, url: &str) {
    if let Err(e) = tx.open_url(url) {
        s.toast(e.to_string());
    }
}

fn is_web(url: &str) -> bool {
    url::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https") && u.has_host())
}

/// What the address field's text opens: an address as typed or completed, or a search.
fn address(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    if is_web(text) {
        return Some(text.to_owned());
    }
    let host = text.split(['/', '?', '#']).next().unwrap_or_default();
    let name = host.rsplit_once(':').map_or(host, |(name, _)| name);
    let local = name == "localhost" || name.starts_with("127.") || host.starts_with("[::1]");
    let dotted = name.contains('.') && !name.starts_with('.') && !name.ends_with('.');
    if !text.contains(char::is_whitespace) && (local || dotted) {
        let url = format!("{}://{text}", if local { "http" } else { "https" });
        if is_web(&url) {
            return Some(url);
        }
    }
    url::Url::parse_with_params("https://www.google.com/search", [("q", text)]).ok().map(String::from)
}

fn go(s: &mut State) {
    let Some(url) = address(&s.browser.address.text) else { return };
    if let Some(tab) = s.browser.tab() {
        tab.web.load(&url);
        s.browser.address = TextEdit::new(&url);
    }
}

/// Brings what each page now is into the tabs, and opens the windows pages asked for as tabs.
pub fn poll(s: &mut State, tx: &mut Tx) -> bool {
    let b = &mut s.browser;
    let open = b.is_open();
    let mut changed = false;
    let mut opened = Vec::new();
    for (n, tab) in b.tabs.iter_mut().enumerate() {
        let shown = tab.web.shown();
        if n == b.active && open {
            tab.web.attach(&tab.slot);
            if shown.url != tab.shown.url && !b.address.focused {
                b.address = TextEdit::new(&shown.url);
            }
        }
        changed |= shown != tab.shown;
        tab.shown = shown;
        opened.extend(tab.web.take_opened().into_iter().map(|web| (web, tab.feature.clone())));
    }
    for (web, feature) in opened {
        let index = b.add(web, feature);
        b.show(index);
        changed = true;
    }
    if open {
        let loading = b.tabs.iter().any(|t| t.shown.loading);
        tx.wake_after(Duration::from_secs_f64(if loading { LOOK_LOADING } else { LOOK_IDLE }));
    }
    changed
}

/// The toolbar's globe, which opens the panel and dismisses it.
pub fn globe(s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    s.browsing.supported.then(|| view::globe(&s.browser, t, k))
}

pub fn panel(s: &State, t: &Tokens, k: &Kit) -> El {
    view::panel(s, t, k)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_address_field_opens_addresses_and_searches_words() {
        let at = |t: &str| address(t).unwrap_or_default();
        assert_eq!(at("https://a.test/x"), "https://a.test/x");
        assert_eq!(at("usebento.ai/docs"), "https://usebento.ai/docs");
        assert_eq!(at("localhost:3000"), "http://localhost:3000");
        assert_eq!(at("127.0.0.1:8080/a"), "http://127.0.0.1:8080/a");
        assert_eq!(at("rate limits & retries"), "https://www.google.com/search?q=rate+limits+%26+retries");
        assert!(at("file:///etc/passwd").starts_with("https://www.google.com/"), "never a file");
        assert!(at("javascript:alert(1)").starts_with("https://www.google.com/"));
        assert_eq!(address("  "), None);
    }

    #[test]
    fn a_link_takes_the_blank_tab_and_the_last_tab_closed_shuts_the_panel() {
        let mut b = Browser::default();
        b.set_open(true);
        b.open("https://a.test/");
        assert_eq!(b.tabs.len(), 1);
        b.open("https://b.test/");
        assert_eq!((b.tabs.len(), b.active, b.address.text.as_str()), (2, 1, "https://b.test/"));
        let first = b.tabs[0].id.clone();
        b.close_tab(&first);
        assert_eq!((b.active, b.address.text.as_str()), (0, "https://b.test/"));
        let last = b.tabs[0].id.clone();
        b.close_tab(&last);
        assert!(!b.is_open() && b.tabs.is_empty());
    }

    #[test]
    fn links_stay_in_the_app_only_where_it_can_draw_them() {
        let mut s = State::new();
        s.browsing.supported = true;
        open_link(&mut s, &mut Tx::default(), "www.a.test");
        assert_eq!(s.browser.address.text, "https://www.a.test");
        s.browser = Browser::default();
        open_link(&mut s, &mut Tx::default(), "mailto:someone@a.test");
        assert!(!s.browser.is_open());
        s.browsing.supported = false;
        open_link(&mut s, &mut Tx::default(), "https://a.test");
        assert!(!s.browser.is_open());
    }
}
