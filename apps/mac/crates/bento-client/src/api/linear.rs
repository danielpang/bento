//! Routes behind the linear part of Settings: `/api/linear`. A workspace connects with a
//! Linear API key, which the server keeps encrypted and only ever reports as a masked hint.

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode};
use crate::error::Result;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearMapping {
    pub id: String,
    pub linear_team_id: String,
    pub linear_team_key: String,
    pub linear_team_name: String,
    pub project_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearStatus {
    pub connected: bool,
    #[serde(default)]
    pub hint: Option<String>,
    /// True when Linear can push changes to the server as they happen.
    #[serde(default)]
    pub webhook: bool,
    #[serde(default)]
    pub default_project_id: Option<String>,
    #[serde(default)]
    pub can_manage: bool,
    #[serde(default)]
    pub mappings: Vec<LinearMapping>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearConnected {
    pub webhook: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearTeam {
    pub id: String,
    pub key: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearIssue {
    pub id: String,
    pub identifier: String,
    pub title: String,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub state_name: Option<String>,
    /// Already a card in Bento, so it cannot be imported again.
    #[serde(default)]
    pub imported: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinearIssuePage {
    pub issues: Vec<LinearIssue>,
    #[serde(default)]
    pub end_cursor: Option<String>,
    #[serde(default)]
    pub has_next_page: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinearSettings<'a> {
    default_project_id: Option<&'a str>,
}

/// A project inside Linear, not a Bento project.
#[derive(Debug, Clone, Deserialize)]
pub struct LinearProjectOption {
    pub id: String,
    pub name: String,
}

/// One project's Linear settings as the projects list carries them, both directions. The
/// names and keys are stored beside the ids so a choice still reads when Linear cannot be reached.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectLinear {
    pub auto_start_pipeline: bool,
    pub linear_create_issues: bool,
    pub linear_team_id: Option<String>,
    pub linear_team_key: Option<String>,
    pub linear_team_name: Option<String>,
    pub linear_project_id: Option<String>,
    pub linear_project_name: Option<String>,
    pub linear_import_team_id: Option<String>,
    pub linear_import_team_key: Option<String>,
    pub linear_import_team_name: Option<String>,
    pub linear_import_project_id: Option<String>,
    pub linear_import_project_name: Option<String>,
}

/// A change to one project's Linear settings. Only what is set is sent; `Some(None)` clears.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectLinearPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub create_issues: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub team_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linear_project_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_team_id: Option<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub import_linear_project_id: Option<Option<String>>,
}

#[derive(Debug, Clone, Deserialize)]
struct LinearImported {
    imported: u64,
}

impl Client {
    pub fn linear_status(&self) -> Result<LinearStatus> {
        self.get("/api/linear/status")
    }

    /// The server checks the key with Linear before saving it: 400 when Linear refuses it.
    pub fn connect_linear(&self, api_key: &str) -> Result<LinearConnected> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            api_key: &'a str,
        }
        self.post("/api/linear/connect", Some(&Body { api_key }))
    }

    /// Removes the key with every team mapping and issue link. Imported cards stay.
    pub fn disconnect_linear(&self) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", "/api/linear/connect", None).map(drop)
    }

    /// Asks Linear through the server: 502 when Linear does not answer.
    pub fn linear_teams(&self) -> Result<Vec<LinearTeam>> {
        self.get("/api/linear/teams")
    }

    pub fn create_linear_mapping(&self, linear_team_id: &str, project_id: &str) -> Result<LinearMapping> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            linear_team_id: &'a str,
            project_id: &'a str,
        }
        self.post("/api/linear/mappings", Some(&Body { linear_team_id, project_id }))
    }

    pub fn delete_linear_mapping(&self, id: &str) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", &format!("/api/linear/mappings/{}", encode(id)), None).map(drop)
    }

    /// Where an issue labeled "bento" in an unmapped team lands; `None` ignores those.
    pub fn set_linear_default_project(&self, project_id: Option<&str>) -> Result<()> {
        self.call::<serde_json::Value>("PATCH", "/api/linear/settings", Some(Self::json(&LinearSettings { default_project_id: project_id })?)).map(drop)
    }

    /// A team's Linear projects. Asks Linear through the server: 409 without a connection.
    pub fn linear_projects(&self, team_id: &str) -> Result<Vec<LinearProjectOption>> {
        self.get(&format!("/api/linear/projects?teamId={}", encode(team_id)))
    }

    /// The server checks a team or Linear project id with Linear before storing it.
    pub fn set_project_linear(&self, project_id: &str, patch: &ProjectLinearPatch) -> Result<()> {
        self.call::<serde_json::Value>("PATCH", &format!("/api/linear/projects/{}/settings", encode(project_id)), Some(Self::json(patch)?)).map(drop)
    }

    /// Whether an issue arriving from Linear goes straight to the first stage.
    pub fn set_auto_start_pipeline(&self, project_id: &str, on: bool) -> Result<()> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body {
            auto_start_pipeline: bool,
        }
        self.call::<serde_json::Value>("PATCH", &format!("/api/projects/{}", encode(project_id)), Some(Self::json(&Body { auto_start_pipeline: on })?)).map(drop)
    }

    /// One page of a team's open backlog issues, after `after` when given.
    pub fn linear_issues(&self, team_id: &str, after: Option<&str>) -> Result<LinearIssuePage> {
        let cursor = after.map(|a| format!("&after={}", encode(a))).unwrap_or_default();
        self.get(&format!("/api/linear/issues?teamId={}{cursor}", encode(team_id)))
    }

    /// Imports issues as backlog cards and answers how many became cards.
    pub fn import_linear_issues(&self, issue_ids: &[String], project_id: &str) -> Result<u64> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            issue_ids: &'a [String],
            project_id: &'a str,
        }
        self.post::<LinearImported>("/api/linear/import", Some(&Body { issue_ids, project_id })).map(|r| r.imported)
    }

    /// Queues a pull of each project's Linear project.
    pub fn sync_linear(&self) -> Result<()> {
        self.post_empty::<serde_json::Value>("/api/linear/sync").map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_status_reads_without_a_connection() {
        let s: LinearStatus =
            serde_json::from_str(r#"{"connected":false,"hint":null,"webhook":false,"defaultProjectId":null,"canManage":true,"mappings":[]}"#).unwrap();
        assert!(!s.connected && s.can_manage && s.mappings.is_empty());
    }

    #[test]
    fn clearing_the_default_project_sends_null() {
        assert_eq!(serde_json::to_string(&LinearSettings { default_project_id: None }).unwrap(), r#"{"defaultProjectId":null}"#);
    }

    #[test]
    fn a_project_patch_sends_only_what_changed() {
        let clear = ProjectLinearPatch { import_team_id: Some(None), ..Default::default() };
        assert_eq!(serde_json::to_string(&clear).unwrap(), r#"{"importTeamId":null}"#);
        let on = ProjectLinearPatch { create_issues: Some(true), team_id: Some(Some("t1".into())), ..Default::default() };
        assert_eq!(serde_json::to_string(&on).unwrap(), r#"{"createIssues":true,"teamId":"t1"}"#);
    }

    #[test]
    fn a_project_row_reads_its_linear_settings() {
        let p: crate::types::Project = serde_json::from_str(
            r#"{"id":"p1","name":"Sample","autoStartPipeline":true,"linearCreateIssues":true,"linearTeamId":"t1","linearTeamKey":"ENG","linearTeamName":"Engineering","linearProjectId":null,"linearImportTeamId":null}"#,
        )
        .unwrap();
        assert!(p.linear.auto_start_pipeline && p.linear.linear_create_issues);
        assert_eq!(p.linear.linear_team_key.as_deref(), Some("ENG"));
        assert!(p.linear.linear_import_team_id.is_none());
    }

    #[test]
    fn an_issue_page_reads_its_cursor() {
        let p: LinearIssuePage = serde_json::from_str(
            r#"{"issues":[{"id":"i1","identifier":"ENG-1","title":"Fix","url":"https://linear.app/x","stateName":"Backlog","imported":true}],"endCursor":"c1","hasNextPage":true}"#,
        )
        .unwrap();
        assert!(p.issues[0].imported && p.has_next_page);
        assert_eq!(p.end_cursor.as_deref(), Some("c1"));
    }
}
