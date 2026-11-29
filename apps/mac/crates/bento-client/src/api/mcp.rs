//! Routes behind the mcp part of Settings: the outside tool servers agents can call during a
//! run. Credentials are write-only; the server returns masked hints and never a stored secret.

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode};
use crate::error::Result;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpOrgCredential {
    pub connected: bool,
    #[serde(default)]
    pub hint: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpUserCredential {
    pub connected: bool,
    #[serde(default)]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServer {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub url: String,
    /// "http" or "sse".
    pub transport: String,
    /// "none", "api_key" or "oauth".
    pub auth_type: String,
    /// "org" or "user".
    pub credential_scope: String,
    pub personal: bool,
    pub mine: bool,
    pub enabled: bool,
    #[serde(default)]
    pub api_key_header: String,
    #[serde(default)]
    pub org_credential: Option<McpOrgCredential>,
    #[serde(default)]
    pub user_credential: Option<McpUserCredential>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpStatus {
    pub servers: Vec<McpServer>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCatalogEntry {
    pub name: String,
    pub title: String,
    #[serde(default)]
    pub description: String,
    pub url: String,
    pub transport: String,
    #[serde(default)]
    pub publisher: String,
    pub slug: String,
    #[serde(default)]
    pub featured: bool,
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub added: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCatalog {
    pub reachable: bool,
    pub entries: Vec<McpCatalogEntry>,
}

/// `POST /api/mcp`. An absent `auth_type` asks the server to probe the URL and decide.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerInput {
    pub name: String,
    pub slug: String,
    pub url: String,
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_scope: Option<String>,
    pub personal: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_header: Option<String>,
}

/// `PATCH /api/mcp/:id`; absent fields stay as they are.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerPatch {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transport: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_header: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPatched {
    /// The origin, auth type or scope changed, so the stored credentials were dropped.
    #[serde(default)]
    pub reconnect_required: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConnect {
    pub url: String,
}

impl Client {
    pub fn mcp_status(&self) -> Result<McpStatus> {
        self.get("/api/mcp/status")
    }

    pub fn mcp_catalog(&self, search: &str) -> Result<McpCatalog> {
        let query = if search.is_empty() { String::new() } else { format!("?search={}", encode(search)) };
        self.get(&format!("/api/mcp/catalog{query}"))
    }

    pub fn create_mcp_server(&self, input: &McpServerInput) -> Result<()> {
        self.call::<serde_json::Value>("POST", "/api/mcp", Some(Self::json(input)?)).map(drop)
    }

    pub fn update_mcp_server(&self, id: &str, patch: &McpServerPatch) -> Result<McpPatched> {
        self.call("PATCH", &format!("/api/mcp/{}", encode(id)), Some(Self::json(patch)?))
    }

    pub fn delete_mcp_server(&self, id: &str) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", &format!("/api/mcp/{}", encode(id)), None).map(drop)
    }

    /// The server checks the key against the MCP server before storing it.
    pub fn set_mcp_api_key(&self, id: &str, value: &str) -> Result<()> {
        #[derive(Serialize)]
        struct Body<'a> {
            value: &'a str,
        }
        self.call::<serde_json::Value>("POST", &format!("/api/mcp/{}/api-key", encode(id)), Some(Self::json(&Body { value })?)).map(drop)
    }

    /// The authorization page to open in the browser.
    pub fn start_mcp_connect(&self, id: &str) -> Result<McpConnect> {
        self.post_empty(&format!("/api/mcp/{}/connect", encode(id)))
    }

    /// Drops a team server's shared sign in.
    pub fn disconnect_mcp_credential(&self, id: &str) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", &format!("/api/mcp/{}/credential", encode(id)), None).map(drop)
    }

    /// Drops the caller's own sign in to a personal or per member server.
    pub fn disconnect_mcp_user_credential(&self, id: &str) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", &format!("/api/mcp/{}/user-credential", encode(id)), None).map(drop)
    }
}
