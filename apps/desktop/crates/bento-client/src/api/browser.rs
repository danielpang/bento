//! Agents using this computer's browser: the switch on a conversation, and
//! what Settings, Browser shows about the machine.

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode};
use crate::error::{Error, Result};
use crate::sse::Frame;
use crate::stream::{Consumer, Flow, StreamHandle, spawn};
use crate::types::{BrowserChoice, Feature};

/// One thing an agent asks of a conversation's tab.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserRequest {
    pub id: String,
    pub feature_id: String,
    pub command: BrowserCommand,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum BrowserCommand {
    Open { url: String },
    /// Runs in a script world the page cannot see into, and answers with the script's string.
    Evaluate { script: String },
    Screenshot,
    Back,
    State,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct BrowserPage {
    pub url: String,
    pub title: String,
    pub loading: bool,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct BrowserDone {
    pub page: BrowserPage,
    pub value: Option<String>,
    /// A JPEG in base64.
    pub image: Option<String>,
}

pub type BrowserAnswer = std::result::Result<BrowserDone, String>;

#[derive(Serialize)]
struct AnswerBody<'a> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    url: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    title: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    loading: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    value: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<&'a str>,
}

impl<'a> From<&'a BrowserAnswer> for AnswerBody<'a> {
    fn from(answer: &'a BrowserAnswer) -> Self {
        let done = answer.as_ref().ok();
        AnswerBody {
            ok: done.is_some(),
            error: answer.as_ref().err().map(String::as_str),
            url: done.map(|d| d.page.url.as_str()),
            title: done.map(|d| d.page.title.as_str()),
            loading: done.map(|d| d.page.loading),
            value: done.and_then(|d| d.value.as_deref()),
            image: done.and_then(|d| d.image.as_deref()),
        }
    }
}

struct Requests {
    on_request: Box<dyn FnMut(BrowserRequest) + Send>,
}

impl Consumer for Requests {
    fn path(&self) -> String {
        "/api/browser/requests".into()
    }
    fn opened(&mut self, _reconnect: bool) {}
    fn frame(&mut self, frame: Frame) -> Flow {
        if frame.event == "browser_request"
            && let Ok(request) = serde_json::from_str(&frame.data)
        {
            (self.on_request)(request);
        }
        Flow::Continue
    }
    fn ended(&mut self, _error: Error) {}
}

/// `GET /api/settings/browser`.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserSetup {
    /// False when agents run in a sandbox, which cannot reach this computer's browser.
    pub on_this_computer: bool,
    pub claude: ClaudeExtension,
    pub browse: BrowseSetup,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ClaudeExtension {
    /// The browsers whose profiles have the extension, by name.
    #[serde(default)]
    pub browsers: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseSetup {
    pub installed: bool,
    #[serde(default)]
    pub browsers: Vec<String>,
    #[serde(default)]
    pub connected: bool,
    /// What Browse itself says to do next.
    #[serde(default)]
    pub next_step: Option<String>,
}

impl BrowserSetup {
    /// Whether an agent on this tool would have a browser to use.
    pub fn ready_for(&self, cli: &str) -> bool {
        self.on_this_computer && (self.browse.connected || (cli == "claude-code" && !self.claude.browsers.is_empty()))
    }
}

impl Client {
    pub fn set_feature_browser(&self, feature_id: &str, browser: Option<BrowserChoice>) -> Result<Feature> {
        #[derive(Serialize)]
        struct Body {
            browser: Option<BrowserChoice>,
        }
        self.call("PUT", &format!("/api/features/{}/browser", encode(feature_id)), Some(Self::json(&Body { browser })?))
    }

    /// Follows what agents ask of this app's browser panel, until the handle is dropped.
    pub fn browser_requests(&self, on_request: impl FnMut(BrowserRequest) + Send + 'static) -> Result<StreamHandle> {
        spawn(self, Requests { on_request: Box::new(on_request) }, "bento-browser-stream")
    }

    pub fn answer_browser(&self, id: &str, answer: &BrowserAnswer) -> Result<()> {
        self.send(self.request("POST", &format!("/api/browser/requests/{}", encode(id))), Some(Self::json(&AnswerBody::from(answer))?)).map(drop)
    }

    pub fn browser_setup(&self) -> Result<BrowserSetup> {
        self.get("/api/settings/browser")
    }

    /// Installs OpenCode Browse if it is missing and opens the page that connects its extension.
    pub fn connect_browse(&self) -> Result<BrowserSetup> {
        self.call("POST", "/api/settings/browser/connect", Some("{}".into()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_tool_is_ready_with_a_browser_it_can_use() {
        let setup = |browse: bool, claude: &[&str]| BrowserSetup {
            on_this_computer: true,
            claude: ClaudeExtension { browsers: claude.iter().map(|b| (*b).to_owned()).collect() },
            browse: BrowseSetup { connected: browse, ..Default::default() },
        };
        assert!(setup(true, &[]).ready_for("codex"));
        assert!(setup(false, &["Chrome"]).ready_for("claude-code"));
        assert!(!setup(false, &["Chrome"]).ready_for("codex"));
        assert!(!BrowserSetup { on_this_computer: false, ..setup(true, &["Chrome"]) }.ready_for("codex"));
    }

    #[test]
    fn requests_and_answers_match_the_server() {
        let r: BrowserRequest = serde_json::from_str(r#"{"id":"r","featureId":"f","command":{"action":"open","url":"https://a.test"}}"#).unwrap();
        assert_eq!(r.command, BrowserCommand::Open { url: "https://a.test".into() });
        assert_eq!(serde_json::from_str::<BrowserCommand>(r#"{"action":"screenshot"}"#).unwrap(), BrowserCommand::Screenshot);
        let body = |a: BrowserAnswer| serde_json::to_value(AnswerBody::from(&a)).unwrap();
        assert_eq!(body(Err("no".into())), serde_json::json!({"ok": false, "error": "no"}));
        let page = BrowserPage { url: "u".into(), title: "t".into(), loading: false };
        assert_eq!(body(Ok(BrowserDone { page, value: Some("v".into()), image: None })), serde_json::json!({"ok": true, "url": "u", "title": "t", "loading": false, "value": "v"}));
    }
}
