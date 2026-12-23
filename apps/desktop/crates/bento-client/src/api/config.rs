//! Settings, Config: the agents file, exported and imported as YAML.

use serde::Deserialize;
use serde::de::DeserializeOwned;

use crate::client::Client;
use crate::error::{Error, Result};

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigAgentsImport {
    pub agents: u64,
}

impl Client {
    pub fn export_agents(&self) -> Result<String> {
        self.send(self.request("GET", "/api/profiles/export").set("accept", "application/yaml"), None)
    }

    /// Agents are matched by name, so importing twice edits rather than duplicating.
    pub fn import_agents(&self, yaml: &str) -> Result<ConfigAgentsImport> {
        self.post_yaml("/api/profiles/import", yaml)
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
