//! The agents' side of the panel: the server asks, and this app does it in
//! the conversation's own tab and answers.

use bento_client::{BrowserAnswer, BrowserCommand, BrowserDone, BrowserRequest, Client};

use std::time::Instant;

use super::web_view::{Shown, WebView};
use super::{Msg, Tab, is_web};
use crate::state::{Screen, State, WinId};

/// Follows what agents ask of this server's browser.
pub fn start(s: &mut State) {
    s.browsing.requests = None;
    if !s.browsing.supported {
        return;
    }
    let (Some(c), bus) = (s.conn.client.clone(), s.conn.bus.clone()) else { return };
    s.browsing.requests = c.browser_requests(move |r| bus.send(Msg::Asked(r))).ok();
}

pub fn asked(s: &mut State, request: BrowserRequest) {
    let Some(client) = s.conn.client.clone() else { return };
    let BrowserRequest { id, feature_id, command } = request;
    let reply = move |answer: BrowserAnswer| send(&client, id, answer);
    let back = s.window();
    if let Some(index) = tab(s, &feature_id, matches!(command, BrowserCommand::Open { .. })) {
        match (command == BrowserCommand::Back).then(|| leave_window(s, index)).flatten() {
            Some(opener) => reply(Ok(done(s.browser.tabs[opener].web.shown()))),
            None => carry_out(&mut s.browser.tabs[index], command, reply),
        }
    } else {
        reply(Ok(BrowserDone::default()));
    }
    s.enter(back);
}

/// Back in a window's first page closes the window. Answers with the tab that opened it.
fn leave_window(s: &mut State, index: usize) -> Option<usize> {
    let tab = &s.browser.tabs[index];
    let (id, opener) = (tab.id.clone(), tab.opener.clone().filter(|_| !tab.web.shown().can_back)?);
    s.browser.position(&opener)?;
    s.browser.close_tab(&id);
    s.browser.position(&opener)
}

fn send(client: &Client, id: String, answer: BrowserAnswer) {
    let client = client.clone();
    // An answer nobody waits for any more is refused, which needs nothing here.
    std::thread::spawn(move || client.answer_browser(&id, &answer));
}

fn carry_out(tab: &mut Tab, command: BrowserCommand, reply: impl FnOnce(BrowserAnswer) + 'static) {
    let web = &tab.web;
    match command {
        BrowserCommand::Open { url } if !is_web(&url) => reply(Err("Only http and https addresses open here.".into())),
        BrowserCommand::Open { url } => {
            web.load(&url);
            reply(Ok(done(web.shown())));
        }
        BrowserCommand::Back => {
            if !web.shown().can_back {
                return reply(Err("There is no page to go back to.".into()));
            }
            web.back();
            reply(Ok(done(web.shown())));
        }
        BrowserCommand::State => reply(match tab.note.take().or_else(|| web.take_failure().map(|why| format!("The page did not open: {why}"))) {
            Some(why) => Err(why),
            None => Ok(done(web.shown())),
        }),
        BrowserCommand::Evaluate { script } => web.evaluate(&script, move |shown, value| reply(value.map(|v| BrowserDone { value: Some(v), ..done(shown) }))),
        BrowserCommand::Screenshot => web.picture(move |shown, image| reply(image.map(|i| BrowserDone { image: Some(i), ..done(shown) }))),
    }
}

fn done(shown: Shown) -> BrowserDone {
    BrowserDone { page: bento_client::BrowserPage { url: shown.url, title: shown.title, loading: shown.loading }, ..Default::default() }
}

/// The conversation's tab, in whichever window has it, which it enters. `open` makes one when there is none.
fn tab(s: &mut State, feature: &str, open: bool) -> Option<usize> {
    let theirs = |s: &State| s.browser.tabs.iter().rposition(|t| t.feature.as_deref() == Some(feature));
    let windows = s.windows();
    if let Some(window) = first(s, &windows, |s| theirs(s).is_some()) {
        s.enter(window);
        s.browser.catch_up();
        let index = theirs(s)?;
        let unseen = !s.browser.on_screen(index);
        let tab = &mut s.browser.tabs[index];
        tab.unseen |= unseen;
        tab.worked = Instant::now();
        return Some(index);
    }
    if !open {
        return None;
    }
    let window = first(s, &windows, |s| reads(s, feature)).unwrap_or(s.focused);
    s.enter(window);
    s.browser.drop_idle();
    let index = s.browser.add(WebView::new(), Some(feature.to_owned()));
    // It opens beside the conversation being read, and never over a conversation in the side pane.
    if reads(s, feature) && !s.browser.is_open() {
        s.browser.active = index;
        s.browser.set_open(true);
    } else {
        s.browser.tabs[index].unseen = true;
    }
    Some(index)
}

/// The conversation is the one this window's main pane shows.
fn reads(s: &State, feature: &str) -> bool {
    matches!(s.screen, Screen::Sessions | Screen::Project) && crate::pages::sessions::showing(s).open.as_ref().is_some_and(|o| o.feature == feature)
}

fn first(s: &mut State, windows: &[WinId], is: impl Fn(&State) -> bool) -> Option<WinId> {
    let back = s.window();
    let found = windows.iter().copied().find(|w| s.enter(*w) && is(s));
    s.enter(back);
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_conversation_keeps_one_tab_and_waits_to_be_seen_when_it_is_not_on_screen() {
        let mut s = State::new();
        assert!(tab(&mut s, "a", false).is_none(), "looking opens nothing");
        assert!(tab(&mut s, "a", true).is_some());
        assert!(tab(&mut s, "b", true).is_some());
        assert!(tab(&mut s, "a", true).is_some());
        assert_eq!(s.browser.tabs.len(), 2);
        assert!(!s.browser.is_open() && s.browser.agent_waiting_to_be_seen());
        super::super::toggle(&mut s);
        assert!(!s.browser.tabs[0].unseen && s.browser.tabs[1].unseen);
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn an_agent_goes_on_in_the_page_that_opened_a_closed_window() {
        let mut s = State::new();
        tab(&mut s, "a", true);
        s.browser.tabs[0].web.load("https://a.test/");
        s.browser.tabs[0].web.pretend_opened(WebView::new());
        let popup = tab(&mut s, "a", false).unwrap();
        assert_eq!(popup, 1, "the window is worked first");
        assert_eq!(leave_window(&mut s, popup), Some(0), "back leaves it");
        s.browser.tabs[0].web.pretend_opened(WebView::new());
        tab(&mut s, "a", false);
        s.browser.tabs[1].web.pretend_closed();
        assert_eq!(tab(&mut s, "a", false), Some(0), "and so does the page closing itself");
        s.browser.tabs[0].web.pretend_opened(WebView::new());
        s.browser.catch_up();
        s.browser.tabs[1].web.pretend_file("https://a.test/x.zip");
        assert_eq!(tab(&mut s, "a", false), Some(0), "a window for a file goes");
        assert!(s.browser.tabs[0].note.as_deref().is_some_and(|n| n.contains("x.zip")));
    }

    #[test]
    fn an_agent_opening_the_panel_leaves_the_keyboard_where_it_was() {
        let mut s = State::new();
        let (_, build) = crate::pages::scenes().find(|(name, _)| *name == "project/started-one").unwrap();
        build(&mut s);
        let chat = s.chat.page.open.as_ref().unwrap().feature.clone();
        tab(&mut s, &chat, true);
        assert!(s.browser.is_open(), "beside the workstream being read");
        assert!(!s.browser.address.focused);
        s.browser.new_tab();
        assert!(s.browser.address.focused, "the person's own new tab takes it");
    }

    #[test]
    fn later_work_shows_on_the_globe_again() {
        let mut s = State::new();
        tab(&mut s, "a", true);
        super::super::toggle(&mut s);
        super::super::toggle(&mut s);
        assert!(!s.browser.agent_waiting_to_be_seen());
        tab(&mut s, "a", false);
        assert!(s.browser.agent_waiting_to_be_seen());
    }

    #[test]
    fn a_conversations_tab_is_found_in_the_window_that_has_it() {
        let mut s = State::new();
        tab(&mut s, "a", true);
        let second = s.add_window(crate::state::Desk::new());
        s.focused = second;
        tab(&mut s, "a", true);
        assert_eq!(s.window(), 0);
        assert_eq!(s.browser.tabs.len(), 1);
    }
}
