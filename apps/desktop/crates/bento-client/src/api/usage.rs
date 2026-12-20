//! `GET /api/usage` (apps/server/src/routes/usage.ts): counts of what was
//! started in a window, with no titles, prompts or paths.

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode};
use crate::error::Result;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageSummary {
    pub from: String,
    pub to: String,
    pub projects: u64,
    pub sessions: u64,
    pub threads: u64,
    pub workstreams: u64,
    pub cards: u64,
    pub swarms: u64,
    pub runs: Vec<UsageRuns>,
}

/// Runs queued in the window, by the agent's tool and model and the job they did.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UsageRuns {
    pub cli: String,
    pub model: String,
    pub role: String,
    pub runs: u64,
    pub succeeded: u64,
    pub failed: u64,
    pub cancelled: u64,
}

impl Client {
    /// `from` and `to` are ISO instants; the server allows at most 31 days.
    pub fn usage_summary(&self, from: &str, to: &str) -> Result<UsageSummary> {
        self.get(&format!("/api/usage?from={}&to={}", encode(from), encode(to)))
    }
}
