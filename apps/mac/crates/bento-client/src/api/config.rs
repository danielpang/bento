//! Routes behind the config part of Settings: the agents file and a project's pipeline file,
//! each exported and imported as YAML.

use serde::Deserialize;
use serde::de::DeserializeOwned;

use crate::client::{Client, encode};
use crate::error::{Error, Result};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigAgentsImport {
    pub agents: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigPipelineImport {
    pub stages: u64,
    pub agents: u64,
    #[serde(default)]
    pub removed_stages: Vec<String>,
    #[serde(default)]
    pub skipped_repositories: Vec<String>,
}

impl Client {
    /// Every named agent as a YAML document.
    pub fn export_agents(&self) -> Result<String> {
        self.send(self.request("GET", "/api/profiles/export").set("accept", "application/yaml"), None)
    }

    /// Agents are matched by name, so importing twice edits rather than duplicating.
    pub fn import_agents(&self, yaml: &str) -> Result<ConfigAgentsImport> {
        self.post_yaml("/api/profiles/import", yaml)
    }

    /// The project's whole pipeline as a YAML document: stages, agents, commands.
    pub fn export_pipeline(&self, project_id: &str) -> Result<String> {
        self.send(self.request("GET", &format!("/api/projects/{}/pipeline/export", encode(project_id))).set("accept", "application/yaml"), None)
    }

    /// Stages are matched by slug, so a live board keeps its cards.
    pub fn import_pipeline(&self, project_id: &str, yaml: &str) -> Result<ConfigPipelineImport> {
        self.post_yaml(&format!("/api/projects/{}/pipeline/import", encode(project_id)), yaml)
    }

    // `send` labels every body as JSON, and these bodies are YAML.
    fn post_yaml<T: DeserializeOwned>(&self, path: &str, yaml: &str) -> Result<T> {
        let body = match crate::client::dispatch(self.request("POST", path).set("content-type", "application/yaml"), Some(yaml)) {
            Ok(res) => res.into_string().map_err(|e| Error::Transport(e.to_string()))?,
            Err(ureq::Error::Status(status, res)) => return Err(Error::from_response(status, res.into_string().unwrap_or_default())),
            Err(ureq::Error::Transport(t)) => return Err(Error::Transport(t.to_string())),
        };
        Self::decode(body)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pipeline_import_without_lists_reads_as_empty() {
        let r: ConfigPipelineImport = serde_json::from_str(r#"{"stages":3,"agents":2}"#).unwrap();
        assert_eq!((r.stages, r.agents), (3, 2));
        assert!(r.removed_stages.is_empty() && r.skipped_repositories.is_empty());
    }
}
