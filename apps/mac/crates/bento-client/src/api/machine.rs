//! `GET /api/machine`: the computer a local server runs on, for the Machines
//! page. A server started with `bento serve --remote` answers it only with
//! its access token.

use serde::Deserialize;

use crate::client::Client;
use crate::error::Result;

#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineMigrations {
    pub applied: u32,
    pub known: u32,
    #[serde(default)]
    pub latest: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineAgent {
    pub cli: String,
    pub label: String,
    /// None when the sandbox could not be asked.
    #[serde(default)]
    pub installed: Option<bool>,
    #[serde(default)]
    pub signed_in: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MachineInfo {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub migrations: Option<MachineMigrations>,
    pub hostname: String,
    #[serde(default)]
    pub platform: String,
    #[serde(default)]
    pub arch: String,
    #[serde(default)]
    pub sandbox_driver: String,
    #[serde(default)]
    pub remote_access: bool,
    #[serde(default)]
    pub data_dir_free_bytes: Option<u64>,
    #[serde(default)]
    pub agents: Vec<MachineAgent>,
}

impl MachineInfo {
    /// Agents installed and signed in, by label.
    pub fn ready_agents(&self) -> Vec<&str> {
        self.agents.iter().filter(|a| a.installed == Some(true) && a.signed_in).map(|a| a.label.as_str()).collect()
    }
}

impl Client {
    pub fn machine_info(&self) -> Result<MachineInfo> {
        self.get("/api/machine")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_machine_reads_with_its_agents() {
        let info: MachineInfo = serde_json::from_str(
            r#"{"version":"v0.9.1","migrations":{"applied":89,"known":89,"latest":"0088_project_sessions"},"hostname":"devbox","platform":"linux","arch":"x64","sandboxDriver":"docker","mode":"local","remoteAccess":true,"dataDirFreeBytes":53000000000,
               "agents":[{"cli":"claude-code","label":"Claude Code","installed":true,"signedIn":true,"detail":"Ready to share"},{"cli":"codex","label":"Codex CLI","installed":true,"signedIn":false},{"cli":"pi","label":"pi","installed":null,"signedIn":false}]}"#,
        )
        .unwrap();
        assert_eq!(info.hostname, "devbox");
        assert_eq!(info.migrations.as_ref().map(|m| m.applied), Some(89));
        assert_eq!(info.ready_agents(), ["Claude Code"]);
        assert_eq!(info.agents[2].installed, None);
    }
}
