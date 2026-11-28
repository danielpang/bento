//! Routes behind the github part of Settings. The token itself is a saved secret named
//! `GITHUB_TOKEN` (`list_secrets`, `save_secret`, `delete_secret`); the server keeps it as
//! the shared integration token whatever scope is sent.

use serde::{Deserialize, Serialize};

use crate::client::Client;
use crate::error::Result;

pub const GITHUB_TOKEN: &str = "GITHUB_TOKEN";

/// `GET /api/github/settings`: what Bento puts into a pull request.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubPrSettings {
    pub include_stage_notes_in_pr: bool,
    #[serde(default = "yes")]
    pub can_manage: bool,
}

fn yes() -> bool {
    true
}

/// The commit identity half of `GET /api/settings`. Blank stored values fall back to the
/// server machine's git config, which `git_identity` reflects.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GithubCommitIdentity {
    pub mode: String,
    #[serde(default)]
    pub git_author_name: Option<String>,
    #[serde(default)]
    pub git_author_email: Option<String>,
    /// What a commit would say now; `None` when nothing resolves.
    #[serde(default)]
    pub git_identity: Option<GithubAuthor>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GithubAuthor {
    pub name: String,
    #[serde(default)]
    pub email: String,
}

impl Client {
    pub fn github_settings(&self) -> Result<GithubPrSettings> {
        self.get("/api/github/settings")
    }

    pub fn set_github_stage_notes(&self, include: bool) -> Result<()> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            include_stage_notes_in_pr: bool,
        }
        let body = Self::json(&Body { include_stage_notes_in_pr: include })?;
        self.call::<serde_json::Value>("PATCH", "/api/github/settings", Some(body)).map(drop)
    }

    pub fn git_identity(&self) -> Result<GithubCommitIdentity> {
        self.get("/api/settings")
    }

    /// Blank clears a field. The server trims both.
    pub fn set_git_identity(&self, name: &str, email: &str) -> Result<()> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            git_author_name: &'a str,
            git_author_email: &'a str,
        }
        let body = Self::json(&Body { git_author_name: name, git_author_email: email })?;
        self.call::<serde_json::Value>("PATCH", "/api/settings", Some(body)).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commit_identity_reads_with_and_without_a_resolved_author() {
        let set: GithubCommitIdentity = serde_json::from_str(
            r#"{"mode":"local","shareAgentAuth":false,"gitAuthorName":"Ada","gitAuthorEmail":"ada@example.com","gitIdentity":{"name":"Ada","email":"ada@example.com"},"logins":[]}"#,
        )
        .unwrap();
        assert_eq!(set.git_identity.unwrap().email, "ada@example.com");
        let blank: GithubCommitIdentity = serde_json::from_str(r#"{"mode":"local","gitAuthorName":"","gitAuthorEmail":"","gitIdentity":null}"#).unwrap();
        assert!(blank.git_identity.is_none());
        let multi: GithubCommitIdentity = serde_json::from_str(r#"{"mode":"multi","shareAgentAuth":false,"logins":[]}"#).unwrap();
        assert_eq!(multi.mode, "multi");
    }

    #[test]
    fn pull_request_settings_read() {
        let s: GithubPrSettings = serde_json::from_str(r#"{"includeStageNotesInPr":true,"canManage":false}"#).unwrap();
        assert!(s.include_stage_notes_in_pr && !s.can_manage);
    }
}
