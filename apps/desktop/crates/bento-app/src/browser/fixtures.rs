//! Fixture state for the browser's scenes. The page itself is WebKit's, so a
//! scene shows its place in the panel and not its contents.

use super::web_view::WebView;
use crate::pages::Scene;
use crate::state::State;

#[cfg(not(target_os = "macos"))]
fn page(url: &str, title: &str) -> WebView {
    let web = WebView::new();
    web.pretend(super::Shown { url: url.into(), title: title.into(), can_back: true, ..Default::default() });
    web
}

#[cfg(target_os = "macos")]
fn page(_: &str, _: &str) -> WebView {
    WebView::new()
}

fn beside(s: &mut State, scene: &str) {
    let (_, build) = crate::pages::scenes().find(|(name, _)| *name == scene).expect("a scene to open the browser on");
    build(s);
    s.browsing.supported = true;
}

fn with_tabs(s: &mut State) {
    s.browser.add(page("https://github.com/danielpang/bento/pulls", "Pull requests · danielpang/bento"), None);
    let agents = s.browser.add(page("http://localhost:3000/checkout", "Checkout"), Some("webhooks".into()));
    s.browser.active = agents;
    s.browser.set_open(true);
}

pub const SCENES: &[Scene] = &[
    ("browser", |s| {
        beside(s, "sessions");
        with_tabs(s);
    }),
    ("browser/workstream", |s| {
        beside(s, "project/started-one");
        with_tabs(s);
    }),
    ("browser/blank", |s| {
        beside(s, "project");
        s.browser.set_open(true);
        super::import::pretend_offer(s);
    }),
    ("browser/failed", |s| {
        beside(s, "sessions");
        with_tabs(s);
        #[cfg(not(target_os = "macos"))]
        s.browser.tabs[1].web.pretend(super::Shown { url: "http://localhost:3000/".into(), failure: Some("Could not connect to the server.".into()), ..Default::default() });
        s.browser.show(1);
    }),
    ("browser/file", |s| {
        beside(s, "sessions");
        with_tabs(s);
        super::say_file(s, "https://a.test/report.zip");
    }),
    ("browser/settings", |s| {
        beside(s, "settings/browser");
        with_tabs(s);
    }),
    ("browser/agent-waiting", |s| {
        beside(s, "project/thread");
        let tab = s.browser.add(page("http://localhost:3000/", "Checkout"), Some("t2".into()));
        s.browser.tabs[tab].unseen = true;
    }),
];
