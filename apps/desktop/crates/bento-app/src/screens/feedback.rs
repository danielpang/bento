//! Send feedback: a short form that becomes an issue on Bento's GitHub
//! repository. The server files it with the local GitHub token; without one
//! it answers GitHub's prefilled page, which the dialog then offers to open.

use bento_client::{FeedbackSent, NewFeedback};
use rune::{El, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Checkbox, Dialog, Field, Kit, SegmentedControl, TextArea, TextInput};

use crate::data;
use crate::icons;
use crate::screens::parts::{primary, tx};
use crate::state::State;
use crate::theme::{Tokens, label};

pub enum Msg {
    Sent(Result<FeedbackSent, String>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Bug,
    Idea,
}

pub struct Form {
    pub kind: Kind,
    pub title: TextEdit,
    pub details: TextEdit,
    /// Whether the app's and the system's versions go with it.
    pub about: bool,
    pub app: String,
    pub os: String,
    pub busy: bool,
    pub error: Option<String>,
    pub sent: Option<FeedbackSent>,
}

impl Form {
    pub fn new() -> Form {
        let mut title = TextEdit::new("");
        title.focused = true;
        Form { kind: Kind::Bug, title, details: TextEdit::new(""), about: true, app: app_version(), os: os_version(), busy: false, error: None, sent: None }
    }

    fn ready(&self) -> bool {
        !self.busy && !self.title.text.trim().is_empty()
    }

    fn about_line(&self) -> String {
        [self.app.as_str(), self.os.as_str()].iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join(" · ")
    }
}

fn app_version() -> String {
    match crate::updater::app_version() {
        v if v.is_empty() => "Bento Native (development build)".into(),
        v => format!("Bento Native {v}"),
    }
}

fn os_version() -> String {
    if cfg!(target_os = "macos") {
        let out = std::process::Command::new("sw_vers").arg("-productVersion").output().ok();
        let v = out.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned()).unwrap_or_default();
        if v.is_empty() { "macOS".into() } else { format!("macOS {v}") }
    } else if cfg!(target_os = "linux") {
        match crate::telemetry::linux_release() {
            v if v.is_empty() => "Linux".into(),
            v => v,
        }
    } else {
        std::env::consts::OS.to_owned()
    }
}

pub fn open(s: &mut State) {
    if s.feedback.is_none() {
        s.feedback = Some(Form::new());
    }
}

fn close(s: &mut State) {
    if !s.feedback.as_ref().is_some_and(|f| f.busy) {
        s.feedback = None;
    }
}

fn form(s: &mut State) -> &mut Form {
    s.feedback.as_mut().expect("the feedback dialog is open")
}

fn submit(s: &mut State) {
    let Some(f) = s.feedback.as_mut().filter(|f| f.ready()) else { return };
    let input = NewFeedback {
        kind: if f.kind == Kind::Bug { "bug" } else { "idea" }.into(),
        title: f.title.text.trim().to_owned(),
        details: f.details.text.trim().to_owned(),
        app: f.about.then(|| f.app.clone()),
        os: f.about.then(|| f.os.clone()),
    };
    f.busy = true;
    f.error = None;
    if !s.conn.spawn(move |c| crate::data::Msg::Feedback(Msg::Sent(c.send_feedback(&input).map_err(data::err)))) {
        let f = form(s);
        f.busy = false;
        f.error = Some("Bento's server is not running.".into());
    }
}

pub fn apply(s: &mut State, m: Msg) {
    let Some(f) = s.feedback.as_mut() else { return };
    match m {
        Msg::Sent(result) => {
            f.busy = false;
            match result {
                Ok(sent) => {
                    crate::telemetry::capture("feedback_sent", sent_event(f.kind, &sent));
                    f.sent = Some(sent);
                }
                Err(e) => f.error = Some(e),
            }
        }
    }
}

/// What analytics records of a sent feedback: its type, and whether Bento filed
/// the issue or handed GitHub's prefilled page to the person. Never its text.
fn sent_event(kind: Kind, sent: &FeedbackSent) -> serde_json::Value {
    serde_json::json!({
        "type": if kind == Kind::Bug { "bug" } else { "feature_request" },
        "filed": matches!(sent, FeedbackSent::Filed { .. }),
    })
}

/// The sidebar's and the rail's button.
pub fn button(k: &Kit) -> El {
    icons::button(&icons::FEEDBACK, "Send feedback").on_press(open).build(k).key("send-feedback")
}

pub fn dialog(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let Some(f) = &s.feedback else { return };
    match &f.sent {
        Some(sent) => done(sent, t, k, layer),
        None => compose(f, t, k, layer),
    }
}

fn compose(f: &Form, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let go = |s: &mut State, _: &mut Tx| submit(s);
    let bug = f.kind == Kind::Bug;
    let kind = SegmentedControl::new(&["Report a bug", "Suggest an idea"], Some(usize::from(!bug)))
        .label("Kind of feedback")
        .fit()
        .on_pick(|s: &mut State, i: usize, _: &mut Tx| form(s).kind = if i == 0 { Kind::Bug } else { Kind::Idea })
        .build(k)
        .key("feedback-kind");
    let title = Field::new()
        .label("Title")
        .control(
            TextInput::new(&f.title)
                .label("Title")
                .placeholder(if bug { "The board stops updating after a run ends" } else { "Pin a card to the top of its lane" })
                .width(None)
                .disabled(f.busy)
                .on_edit(|s: &mut State| &mut form(s).title)
                .on_submit(go)
                .build(k)
                .key("feedback-title"),
        )
        .build(k);
    let details = Field::new()
        .label("Details")
        .control(
            TextArea::new(&f.details)
                .label("Details")
                .placeholder(if bug { "What happened, and what did you expect? Steps to get there help most." } else { "What would it let you do, and how do you work around it today?" })
                .width(None)
                .auto_grow(5, 12)
                .disabled(f.busy)
                .on_edit(|s: &mut State| &mut form(s).details)
                .build(k)
                .key("feedback-details"),
        )
        .build(k);
    let about = row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(Checkbox::new(f.about).label("Include versions").disabled(f.busy).on_toggle(|s: &mut State| form(s).about = !form(s).about).build(k).key("feedback-about"))
        .child(label(f.about_line(), 12.0, 400.0, t.faint).truncate().shrink().selectable(true).key("feedback-about-line"));
    let mut body = col().w_full().px(16.0).gap(14.0).child(kind).child(title).child(details).child(about);
    if let Some(e) = &f.error {
        body = body.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("feedback-error"));
    }
    let public = row().gap(6.0).center_y().child(rune::icon(&icons::GIT, 13.0).color(t.faint)).child(label("Public on GitHub", 12.0, 450.0, t.faint)).key("feedback-public");
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .center_y()
        .child(public)
        .child(spacer())
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(f.busy).on_press(close).build(k).key("feedback-cancel"))
        .child(primary(if f.busy { "Sending…" } else { "Send" }, t, f.ready(), go).key("feedback-send"));
    Dialog::new("feedback", "Send feedback")
        .description("It becomes an issue on Bento's GitHub, where you can follow the reply.")
        .width(crate::theme::dialog::FORM)
        .fit()
        .open(true)
        .close_disabled(f.busy)
        .on_close(close)
        .child(body)
        .child(buttons)
        .build(k, layer);
}

fn done(sent: &FeedbackSent, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let finished = |s: &mut State| s.feedback = None;
    let (key, title, description, url, open_name) = match sent {
        FeedbackSent::Filed { number, url } => (
            "feedback-sent",
            "Thanks for the feedback".to_owned(),
            format!("It's issue #{number} on GitHub. Replies and fixes show up there."),
            url.clone(),
            "View issue",
        ),
        FeedbackSent::Prefilled { url, reason } => (
            "feedback-finish",
            "Finish on GitHub".to_owned(),
            format!(
                "{} GitHub's new issue page has your feedback filled in: press Create there to send it. With a token in Settings, GitHub, Bento sends it for you.",
                if reason == "no_token" { "Bento has no GitHub token to file it with." } else { "GitHub would not let Bento file it with your token." }
            ),
            url.clone(),
            "Open GitHub",
        ),
    };
    let filed = matches!(sent, FeedbackSent::Filed { .. });
    let open = move |s: &mut State, tx: &mut Tx| {
        if let Err(e) = tx.open_url(&url) {
            s.toast(format!("Could not open GitHub: {e}"));
        }
        if !filed {
            s.feedback = None;
        }
    };
    let buttons = if filed {
        row()
            .w_full()
            .padding(16.0)
            .gap(8.0)
            .justify_end()
            .child(Button::new(open_name).icon(&icons::OPEN).variant(ButtonVariant::Ghost).on_press(open).build(k).key("feedback-open"))
            .child(primary("Done", t, true, tx(finished)).key("feedback-done"))
    } else {
        row()
            .w_full()
            .padding(16.0)
            .gap(8.0)
            .justify_end()
            .child(Button::new("Close").variant(ButtonVariant::Ghost).on_press(finished).build(k).key("feedback-close"))
            .child(primary(open_name, t, true, open).key("feedback-open"))
    };
    Dialog::new(key, title).description(description).width(crate::theme::dialog::CONFIRM).fit().open(true).on_close(finished).child(buttons).build(k, layer);
}

pub const SCENES: &[crate::pages::Scene] = &[
    ("feedback", scene_empty),
    ("feedback-typed", scene_typed),
    ("feedback-idea", scene_idea),
    ("feedback-sent", scene_sent),
    ("feedback-finish", scene_finish),
];

fn scene_form(s: &mut State) -> &mut Form {
    crate::fixtures::board(s);
    open(s);
    let f = form(s);
    f.app = "Bento Native 0.9.4".into();
    f.os = "macOS 15.2".into();
    f
}

fn scene_empty(s: &mut State) {
    scene_form(s);
}

fn scene_typed(s: &mut State) {
    let f = scene_form(s);
    f.title = TextEdit::new("Sessions list jumps to the top when an agent finishes");
    f.details = TextEdit::new(
        "I scroll down to an older session, and when any agent finishes its turn the list scrolls back to the top.\n\nExpected: the list stays where I left it.",
    );
}

fn scene_idea(s: &mut State) {
    let f = scene_form(s);
    f.kind = Kind::Idea;
    f.title = TextEdit::new("Pin a card to the top of its lane");
}

fn scene_sent(s: &mut State) {
    scene_form(s).sent = Some(FeedbackSent::Filed { number: 412, url: "https://github.com/danielpang/bento/issues/412".into() });
}

fn scene_finish(s: &mut State) {
    scene_form(s).sent = Some(FeedbackSent::Prefilled { url: "https://github.com/danielpang/bento/issues/new".into(), reason: "no_token".into() });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn needs_a_title_and_reads_its_versions() {
        let mut f = Form::new();
        assert!(!f.ready());
        f.title = TextEdit::new("  ");
        assert!(!f.ready());
        f.title = TextEdit::new("Board freezes");
        assert!(f.ready());
        f.app = "Bento Native 1.2.3".into();
        f.os = "macOS 15.2".into();
        assert_eq!(f.about_line(), "Bento Native 1.2.3 · macOS 15.2");
    }

    #[test]
    fn records_the_type_and_never_the_text() {
        let filed = FeedbackSent::Filed { number: 7, url: "https://github.com/a/b/issues/7".into() };
        assert_eq!(sent_event(Kind::Bug, &filed), serde_json::json!({ "type": "bug", "filed": true }));
        let prefilled = FeedbackSent::Prefilled { url: "https://github.com/a/b/issues/new".into(), reason: "no_token".into() };
        assert_eq!(sent_event(Kind::Idea, &prefilled), serde_json::json!({ "type": "feature_request", "filed": false }));
    }
}
