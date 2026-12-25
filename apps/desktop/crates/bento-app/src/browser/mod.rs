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

use std::time::{Duration, Instant};

use rune::{El, NativeView, PopupEntry, PopupItem, PopupMenu, TextEdit, Tx};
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
/// A conversation's tab nobody worked for this long goes when an agent next needs one. Its sign ins stay.
const IDLE_TAB: Duration = Duration::from_secs(60 * 60);

/// One window's tabs. The pane is open or shut; its tabs live on either way.
pub struct Browser {
    pub pane: PaneState,
    tabs: Vec<Tab>,
    active: usize,
    address: TextEdit,
    next_tab: u64,
    /// Files the pages pointed at, which the person has not been told of.
    files: Vec<String>,
}

struct Tab {
    id: String,
    /// The conversation whose agent works this tab.
    feature: Option<String>,
    /// The tab whose page opened this one.
    opener: Option<String>,
    /// An agent worked it and the person has not looked since.
    unseen: bool,
    worked: Instant,
    /// What the agent is told next about this tab.
    note: Option<String>,
    web: WebView,
    slot: NativeView,
    shown: Shown,
}

impl Default for Browser {
    fn default() -> Browser {
        let mut pane = PaneState::new(620.0).range(360.0, 1200.0);
        pane.set_open(false);
        Browser { pane, tabs: Vec::new(), active: 0, address: TextEdit::new(""), next_tab: 0, files: Vec::new() }
    }
}

/// What the app holds once for every window.
pub struct Host {
    /// Whether this computer can draw web pages in the app.
    pub supported: bool,
    /// The person wants links in their default browser, not here.
    pub links_outside: bool,
    requests: Option<bento_client::StreamHandle>,
    pub import: import::Import,
    /// The last file a page pointed at, for its notice.
    file: Option<String>,
}

impl Default for Host {
    fn default() -> Host {
        Host { supported: cfg!(target_os = "macos"), links_outside: false, requests: None, import: Default::default(), file: None }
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
        let id = format!("tab-{}", self.next_tab);
        self.tabs.push(Tab { id, feature, opener: None, unseen: false, worked: Instant::now(), note: None, web, slot: NativeView::new(), shown: Shown::default() });
        self.tabs.len() - 1
    }

    fn show(&mut self, index: usize) {
        self.active = index;
        if let Some(tab) = self.tabs.get_mut(index) {
            tab.unseen = false;
            tab.shown = tab.web.shown();
            self.address = TextEdit::new(&tab.shown.url);
            // An agent's tab opens blank for a moment, while the person may be typing in the composer.
            self.address.focused = tab.feature.is_none() && tab.shown.url.is_empty();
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
        if let Some(index) = self.position(id) {
            self.show(index);
        }
    }

    fn close_tab(&mut self, id: &str) {
        let Some(index) = self.position(id) else { return };
        let closed = self.tabs.remove(index);
        if self.tabs.is_empty() {
            self.active = 0;
            self.pane.set_open(false);
        } else if index < self.active {
            self.active -= 1;
        } else if index == self.active {
            let opener = closed.opener.and_then(|o| self.position(&o));
            self.show(opener.unwrap_or(index.min(self.tabs.len() - 1)));
        }
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.tabs.iter().position(|t| t.id == id)
    }

    fn on_screen(&self, index: usize) -> bool {
        self.is_open() && self.active == index
    }

    /// Takes in what the pages did on their own: windows they opened or closed, and files they pointed at.
    fn catch_up(&mut self) -> bool {
        let (mut opened, mut closed, mut files) = (Vec::new(), Vec::new(), Vec::new());
        for (n, tab) in self.tabs.iter().enumerate() {
            opened.extend(tab.web.take_opened().into_iter().map(|web| (web, tab.feature.clone(), tab.id.clone(), n == self.active)));
            if tab.web.take_closed() {
                closed.push(tab.id.clone());
            }
            files.extend(tab.web.take_file().map(|url| (tab.id.clone(), url)));
        }
        let changed = !(opened.is_empty() && closed.is_empty() && files.is_empty());
        for (web, feature, opener, in_front) in opened {
            let agents = feature.is_some();
            let index = self.add(web, feature);
            self.tabs[index].opener = Some(opener);
            // A tab the person is not looking at does not take their place.
            if in_front && self.is_open() {
                self.show(index);
            } else {
                self.tabs[index].unseen = agents;
            }
        }
        for (id, url) in files {
            self.point_at_file(&id, url);
        }
        for id in closed {
            self.close_tab(&id);
        }
        changed
    }

    fn point_at_file(&mut self, id: &str, url: String) {
        let Some(index) = self.position(id) else { return };
        let tab = &self.tabs[index];
        let at = tab.web.shown().url;
        // A window opened only for the file has nothing to show.
        let told = match tab.opener.as_deref().and_then(|o| self.position(o)) {
            Some(opener) if at.is_empty() || at == url => {
                let opener = self.tabs[opener].id.clone();
                self.close_tab(id);
                self.position(&opener)
            }
            _ => Some(index),
        };
        if let Some(tab) = told.and_then(|n| self.tabs.get_mut(n))
            && tab.feature.is_some()
        {
            tab.note = Some(format!("That is a file to download, which this browser does not do: {url}"));
        }
        if !self.files.contains(&url) {
            self.files.push(url);
        }
    }

    /// Lets go of conversations' tabs that no agent has worked for a while.
    fn drop_idle(&mut self) {
        let front = self.tab().map(|t| t.id.clone());
        self.tabs.retain(|t| t.feature.is_none() || t.worked.elapsed() < IDLE_TAB || Some(&t.id) == front.as_ref());
        self.active = front.and_then(|id| self.position(&id)).unwrap_or(0);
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
    // The reader has the pane's place first, so the globe shows the browser from under it.
    let open = !s.browser.is_open() || s.reader.is_open();
    s.reader.close();
    s.browser.set_open(open);
    if open {
        import::offer(s);
    }
}

/// Shows the side pane the browser covers. True when it was covered.
pub fn uncover(s: &mut State) -> bool {
    let covered = s.covered();
    s.browser.pane.set_open(false);
    s.reader.close();
    covered
}

fn links_outside_file() -> std::path::PathBuf {
    crate::data::data_dir().join("mac-app").join("links-outside")
}

pub fn load(s: &mut State) {
    s.browsing.links_outside = links_outside_file().exists();
}

pub fn choose_links(s: &mut State, outside: bool) {
    s.browsing.links_outside = outside;
    crate::pages::settings::keep(s, links_outside_file(), outside.then_some("on"));
}

/// Opens a link inside Bento, or in the person's default browser when they chose that or Bento cannot draw pages.
pub fn open_link(s: &mut State, tx: &mut Tx, url: &str) {
    let url = if url.starts_with("www.") { format!("https://{url}") } else { url.to_owned() };
    if s.browsing.supported && !s.browsing.links_outside && is_web(&url) {
        s.reader.close();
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

/// On a link's menu, in the app and in its pages.
const OPEN_OUTSIDE: &str = "Open Link in Default Browser";

/// Adds the default browser to the menu of every link inside `e`, where links would open in Bento.
pub fn link_menu(e: El) -> El {
    e.selection_menu(
        |s: &State, on, menu| {
            let here = s.browsing.supported && !s.browsing.links_outside;
            if here && on.link_url().is_some_and(is_web) { with_open_outside(menu) } else { menu }
        },
        |s: &mut State, picked, on, tx| {
            if let (OPEN_OUTSIDE, Some(url)) = (picked, on.link_url()) {
                open_outside(s, tx, url);
            }
        },
    )
}

/// Right after Open Link, which stays first.
fn with_open_outside(menu: PopupMenu) -> PopupMenu {
    menu.entries().iter().cloned().fold(PopupMenu::new(), |out, entry| match entry {
        PopupEntry::Item(item) if item.id() == "open-link" => out.item(item).item(PopupItem::new(OPEN_OUTSIDE, OPEN_OUTSIDE)),
        PopupEntry::Item(item) => out.item(item),
        PopupEntry::Submenu { title, menu, enabled } => out.submenu_enabled(title, menu, enabled),
        _ => out.separator(),
    })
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
    let mut changed = s.browser.catch_up();
    for url in std::mem::take(&mut s.browser.files) {
        say_file(s, &url);
    }
    let b = &mut s.browser;
    let open = b.is_open();
    for (n, tab) in b.tabs.iter_mut().enumerate() {
        let shown = tab.web.shown();
        if n == b.active && open {
            tab.web.attach(&tab.slot);
            // A tab a page opened is blank at first, with the field focused and nothing typed in it yet.
            if shown.url != tab.shown.url && (!b.address.focused || (tab.shown.url.is_empty() && b.address.text.is_empty())) {
                b.address = TextEdit::new(&shown.url);
            }
        }
        changed |= shown != tab.shown;
        tab.shown = shown;
    }
    if open {
        let loading = b.tabs.iter().any(|t| t.shown.loading);
        tx.wake_after(Duration::from_secs_f64(if loading { LOOK_LOADING } else { LOOK_IDLE }));
    }
    changed
}

fn say_file(s: &mut State, url: &str) {
    if !is_web(url) {
        return s.toast("Bento's browser cannot download files.");
    }
    s.browsing.file = Some(url.to_owned());
    s.toast_with("Bento's browser cannot download files.", "Download in your browser", |s, tx| {
        if let Some(url) = s.browsing.file.take() {
            open_outside(s, tx, &url);
        }
    });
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

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_window_a_page_opens_is_a_tab_that_closes_back_to_it() {
        let mut b = Browser::default();
        b.open("https://a.test/");
        b.tabs[0].web.pretend_opened(WebView::new());
        assert!(b.catch_up());
        assert_eq!((b.tabs.len(), b.active), (2, 1));
        b.new_tab();
        b.show(1);
        b.tabs[1].web.pretend_closed();
        b.catch_up();
        assert_eq!((b.tabs.len(), b.active), (2, 0), "back to the page that opened it");
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn an_agents_window_does_not_take_the_persons_place() {
        let mut b = Browser::default();
        b.open("https://a.test/");
        let agents = b.add(WebView::new(), Some("f".into()));
        b.tabs[agents].web.pretend_opened(WebView::new());
        b.catch_up();
        assert_eq!((b.tabs.len(), b.active), (3, 0));
        assert!(b.tabs[2].unseen && b.tabs[2].feature.is_some());
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_file_leaves_the_page_and_is_told_once() {
        let mut s = State::new();
        s.browser.open("https://a.test/");
        s.browser.tabs[0].web.pretend_file("https://a.test/x.zip");
        poll(&mut s, &mut Tx::default());
        assert_eq!(s.browser.tabs[0].web.shown().url, "https://a.test/");
        assert_eq!(s.browser.tabs[0].web.shown().failure, None);
        assert_eq!(s.browsing.file.as_deref(), Some("https://a.test/x.zip"));
        assert_eq!(s.toasts.len(), 1);
        poll(&mut s, &mut Tx::default());
        assert_eq!(s.toasts.len(), 1);
    }

    #[test]
    fn what_the_browser_covers_comes_out_when_it_is_pressed() {
        use crate::pages::swarms::{Selection, show};
        let mut s = State::new();
        for _ in 0..2 {
            s.browser.set_open(true);
            show(&mut s, Selection::Planner);
            assert!(!s.browser.is_open());
        }
        let (_, build) = crate::pages::scenes().find(|(name, _)| *name == "project/thread").unwrap();
        build(&mut s);
        let thread = s.chat.drawer.clone().unwrap();
        s.browser.set_open(true);
        crate::pages::project::open_thread(&mut s, &thread);
        assert!(!s.browser.is_open() && s.chat.drawer.as_deref() == Some(&thread), "the open thread is shown, not closed");
        s.browser.set_open(true);
        crate::pages::project::toggle_form(&mut s);
        assert!(!s.browser.is_open() && s.chat.form.is_some());
        s.browser.set_open(true);
        crate::pages::project::toggle_form(&mut s);
        assert!(!s.browser.is_open() && s.chat.form.is_some(), "covered settings are shown, not dropped");
    }

    #[test]
    #[cfg(not(target_os = "macos"))]
    fn a_tab_a_page_opened_shows_its_address_once_it_has_one() {
        let mut s = State::new();
        s.browser.set_open(true);
        s.browser.open("https://a.test/");
        s.browser.tabs[0].web.pretend_opened(WebView::new());
        poll(&mut s, &mut Tx::default());
        assert_eq!((s.browser.active, s.browser.address.text.as_str()), (1, ""));
        s.browser.tabs[1].web.load("https://b.test/");
        poll(&mut s, &mut Tx::default());
        assert_eq!((s.browser.address.text.as_str(), s.browser.address.focused), ("https://b.test/", false));

        s.browser.new_tab();
        s.browser.address.text = "half ty".into();
        s.browser.tabs[2].web.load("https://c.test/");
        poll(&mut s, &mut Tx::default());
        assert_eq!(s.browser.address.text, "half ty", "what the person is typing stays");
    }

    #[test]
    fn an_idle_conversations_tab_goes_and_the_one_in_front_stays() {
        let Some(long_ago) = Instant::now().checked_sub(IDLE_TAB * 2) else { return };
        let mut b = Browser::default();
        for feature in [None, Some("a"), Some("b"), Some("c")] {
            let n = b.add(WebView::new(), feature.map(str::to_owned));
            b.tabs[n].worked = if feature == Some("c") { Instant::now() } else { long_ago };
        }
        b.active = 2;
        b.drop_idle();
        assert_eq!(b.tabs.iter().map(|t| t.feature.as_deref()).collect::<Vec<_>>(), [None, Some("b"), Some("c")]);
        assert_eq!(b.active, 1);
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
        s.browsing.links_outside = true;
        open_link(&mut s, &mut Tx::default(), "https://a.test");
        assert!(!s.browser.is_open(), "the person chose their default browser");
        s.browsing.links_outside = false;
        s.browsing.supported = false;
        open_link(&mut s, &mut Tx::default(), "https://a.test");
        assert!(!s.browser.is_open());
    }

    #[test]
    fn a_links_menu_offers_the_default_browser_where_links_open_here() {
        let items = |outside: bool| {
            let mut state = State::new();
            state.browsing.supported = true;
            state.browsing.links_outside = outside;
            let view = |_: &State, _: &mut rune::Cx<State>| {
                let link = rune::Link::new(4..18, "https://a.test");
                link_menu(rune::col().child(rune::text("See https://a.test").link(link).on_link(|_: &mut State, _, _| {})))
            };
            let mut rt = rune::Runtime::new(state, view, (300.0, 100.0), rune::Env::new(true, 1.0));
            rt.frame(0.0);
            let (x, y) = rt.find("https://a.test").unwrap();
            rt.secondary_down(x, y);
            rt.secondary_up(x, y);
            rt.frame(0.0);
            let menu = rt.popup_menu().expect("a menu");
            menu.entries().iter().filter_map(|e| if let PopupEntry::Item(i) = e { Some(i.id().to_owned()) } else { None }).collect::<Vec<_>>()
        };
        assert_eq!(items(false), ["open-link", OPEN_OUTSIDE, "copy-link"]);
        assert_eq!(items(true), ["open-link", "copy-link"]);
    }
}
