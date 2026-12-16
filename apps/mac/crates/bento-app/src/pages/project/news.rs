//! System notifications for a thread that starts to need the person.

use bento_client::{ChatThread, ThreadState};
use rune_notify::Notification;

use crate::state::{Screen, State};

#[derive(Debug, PartialEq, Eq)]
pub struct News {
    pub thread: String,
    pub title: String,
    pub body: String,
}

/// What changed between two reads of a project's threads that a person should hear about:
/// a question, a failure, or work ready for review. A thread first seen says nothing.
pub fn between(before: &[ChatThread], after: &[ChatThread]) -> Vec<News> {
    let mut news = Vec::new();
    for x in after {
        let Some(old) = before.iter().find(|o| o.id == x.id) else { continue };
        let detail = x.detail.clone().unwrap_or_default();
        let item = match x.state {
            ThreadState::NeedsYou if old.state != ThreadState::NeedsYou || (x.asking && !old.asking) => {
                Some(if x.asking { ("A thread has a question", detail) } else { ("A thread needs you", detail) })
            }
            ThreadState::ReviewReady if old.state != ThreadState::ReviewReady && old.pr_number.is_none() => {
                Some(("A thread opened a pull request", x.pr_number.map(|n| format!("Pull request #{n} is ready for review.")).unwrap_or_default()))
            }
            _ => None,
        };
        if let Some((what, body)) = item {
            let body = if body.is_empty() { x.title.clone() } else { format!("{}: {body}", x.title) };
            news.push(News { thread: x.id.clone(), title: what.to_owned(), body });
        }
    }
    news
}

pub fn app_focused() -> bool {
    rune_notify::app_focused()
}

/// Posts each item, unless the person is looking at the threads already. Nothing is posted
/// from an unbundled build, which macOS gives no notifications.
pub fn tell(project: &str, news: &[News], quiet: bool) {
    if quiet {
        return;
    }
    for n in news {
        let note = Notification::new(format!("thread-{}", n.thread), n.title.clone()).body(n.body.clone()).info("project", project).info("thread", n.thread.clone());
        rune_notify::post(&note);
    }
}

/// A notification was clicked: show its thread.
pub fn clicked(s: &mut State, project: &str, thread: &str) {
    if s.project.as_deref() != Some(project) {
        if !s.projects.iter().any(|p| p.id == project) {
            return;
        }
        crate::data::select_project(s, project);
    }
    if std::mem::take(&mut s.chat.overview.shown) && s.screen == Screen::Project {
        super::enter(s);
    }
    crate::pages::show(s, Screen::Project);
    let known = s.chat.chat.as_ref().is_some_and(|c| c.threads.iter().any(|x| x.id == thread));
    if known && super::thread_open(s) != Some(thread) {
        super::open_thread(s, thread);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn threads(v: serde_json::Value) -> Vec<ChatThread> {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn a_thread_is_announced_when_it_starts_to_need_the_person() {
        let before = threads(json!([
            {"id": "a", "title": "Rate limit", "state": "working"},
            {"id": "b", "title": "Webhooks", "state": "working"},
            {"id": "c", "title": "Pagination", "state": "working"},
            {"id": "d", "title": "Old", "state": "needs_you", "detail": "Failed."},
        ]));
        let after = threads(json!([
            {"id": "a", "title": "Rate limit", "state": "needs_you", "asking": true, "detail": "Per key or per team?"},
            {"id": "b", "title": "Webhooks", "state": "needs_you", "detail": "The tests failed."},
            {"id": "c", "title": "Pagination", "state": "review_ready", "prNumber": 12},
            {"id": "d", "title": "Old", "state": "needs_you", "detail": "Failed."},
            {"id": "e", "title": "New", "state": "needs_you"},
        ]));
        let news = between(&before, &after);
        assert_eq!(
            news.iter().map(|n| (n.thread.as_str(), n.title.as_str(), n.body.as_str())).collect::<Vec<_>>(),
            [
                ("a", "A thread has a question", "Rate limit: Per key or per team?"),
                ("b", "A thread needs you", "Webhooks: The tests failed."),
                ("c", "A thread opened a pull request", "Pagination: Pull request #12 is ready for review."),
            ]
        );
        assert!(between(&after, &after).is_empty(), "nothing is said twice");
    }
}
