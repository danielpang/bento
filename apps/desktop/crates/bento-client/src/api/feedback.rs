//! `POST /api/feedback`: files feedback as an issue on Bento's GitHub
//! repository with the local GitHub token, or answers GitHub's prefilled
//! page for the person to submit there.

use serde::{Deserialize, Serialize};

use crate::client::Client;
use crate::error::Result;

#[derive(Debug, Clone, Serialize)]
pub struct NewFeedback {
    /// "bug" or "idea".
    pub kind: String,
    pub title: String,
    pub details: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum FeedbackSent {
    Filed { number: u64, url: String },
    /// Nothing was filed: `url` is the prefilled new issue page. `reason` is
    /// "no_token" when there was no token to file with.
    Prefilled {
        url: String,
        #[serde(default)]
        reason: String,
    },
}

impl Client {
    pub fn send_feedback(&self, input: &NewFeedback) -> Result<FeedbackSent> {
        self.post("/api/feedback", Some(input))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_both_answers() {
        let filed: FeedbackSent = serde_json::from_str(r#"{"created":true,"number":7,"url":"https://github.com/a/b/issues/7"}"#).unwrap();
        assert_eq!(filed, FeedbackSent::Filed { number: 7, url: "https://github.com/a/b/issues/7".into() });
        let prefilled: FeedbackSent = serde_json::from_str(r#"{"created":false,"url":"https://github.com/a/b/issues/new?title=x","reason":"no_token"}"#).unwrap();
        assert_eq!(prefilled, FeedbackSent::Prefilled { url: "https://github.com/a/b/issues/new?title=x".into(), reason: "no_token".into() });
    }
}
