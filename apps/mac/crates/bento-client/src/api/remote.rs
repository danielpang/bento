//! What a client needs to put a project on another machine: each project's
//! repositories with the key that names them on every server
//! (`GET /api/projects/identities`), and a clone into that server's own data
//! folder (`/api/clones`, local mode only).

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode};
use crate::error::Result;
use crate::types::Project;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepositoryIdentity {
    pub id: String,
    pub name: String,
    /// Host and path, the same on every machine. None for a checkout with no remote.
    #[serde(default)]
    pub key: Option<String>,
    /// The remote to clone from, without credentials.
    #[serde(default)]
    pub remote: Option<String>,
    #[serde(default)]
    pub default_branch: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectIdentity {
    pub project_id: String,
    pub repositories: Vec<RepositoryIdentity>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CloneStatus {
    Cloning,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloneJob {
    pub id: String,
    pub name: String,
    pub status: CloneStatus,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub percent: Option<u32>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Serialize)]
struct StartClone<'a> {
    url: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    name: Option<&'a str>,
}

/// One repository of a project being created from paths on its server.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewRepository {
    pub local_path: String,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_branch: Option<String>,
}

#[derive(Serialize)]
struct NewProjectWithRepositories<'a> {
    name: &'a str,
    repositories: &'a [NewRepository],
}

impl Client {
    pub fn project_identities(&self) -> Result<Vec<ProjectIdentity>> {
        self.get("/api/projects/identities")
    }

    pub fn start_clone(&self, url: &str, name: Option<&str>) -> Result<CloneJob> {
        self.post("/api/clones", Some(&StartClone { url, name }))
    }

    pub fn clone_status(&self, id: &str) -> Result<CloneJob> {
        self.get(&format!("/api/clones/{}", encode(id)))
    }

    pub fn create_project_from(&self, name: &str, repositories: &[NewRepository]) -> Result<Project> {
        self.post("/api/projects", Some(&NewProjectWithRepositories { name, repositories }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identities_and_clones_read_as_the_server_writes_them() {
        let ids: Vec<ProjectIdentity> = serde_json::from_str(
            r#"[{"projectId":"p","repositories":[{"id":"r","name":"app","key":"github.com/acme/app","remote":"git@github.com:acme/app.git","defaultBranch":"main"},{"id":"s","name":"scratch","key":null,"remote":null,"defaultBranch":"main"}]}]"#,
        )
        .unwrap();
        assert_eq!(ids[0].repositories[0].key.as_deref(), Some("github.com/acme/app"));
        assert_eq!(ids[0].repositories[1].remote, None);
        let job: CloneJob = serde_json::from_str(
            r#"{"id":"c","url":"x","name":"app","status":"failed","phase":"Receiving objects","percent":45,"path":null,"error":"fatal: no access","reused":false}"#,
        )
        .unwrap();
        assert_eq!(job.status, CloneStatus::Failed);
        assert_eq!(job.percent, Some(45));
    }
}
