//! The project chat: a coordinator agent per project, and the threads it starts.

use serde::{Deserialize, Serialize};

use super::sessions::StartedSession;
use crate::client::{Client, encode};
use crate::error::Result;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ThreadState {
    Working,
    /// Its turn is over and its agent is still there for the next message.
    Waiting,
    NeedsYou,
    ReviewReady,
    Done,
    #[serde(other)]
    Idle,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChatAgent {
    pub name: String,
    pub cli: String,
    pub model: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatThread {
    pub id: String,
    pub title: String,
    pub state: ThreadState,
    #[serde(default)]
    pub detail: Option<String>,
    /// Its run has a question open.
    #[serde(default)]
    pub asking: bool,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub started_by_coordinator: bool,
    #[serde(default)]
    pub pr_number: Option<u64>,
    #[serde(default)]
    pub agent: Option<ChatAgent>,
    #[serde(default)]
    pub last_activity_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRun {
    pub id: String,
    pub status: crate::types::RunStatus,
}

/// `GET /api/projects/:id/chat`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectChat {
    /// The coordinator's conversation; None until the first message.
    #[serde(default)]
    pub feature_id: Option<String>,
    #[serde(default)]
    pub coordinator_agent: Option<ChatAgent>,
    /// None: threads run on the coordinator's agent.
    #[serde(default)]
    pub thread_agent: Option<ChatAgent>,
    #[serde(default)]
    pub instructions: Option<String>,
    pub max_threads: u32,
    /// The coordinator has run many turns alone, and holds its reports until the person writes.
    #[serde(default)]
    pub waiting_for_person: bool,
    #[serde(default)]
    pub run: Option<ChatRun>,
    #[serde(default)]
    pub threads: Vec<ChatThread>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AgentChoice {
    pub cli: String,
    pub model: String,
}

/// The body of `PATCH /api/projects/:id/chat`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSettings {
    pub coordinator: AgentChoice,
    /// Null: the coordinator's agent.
    pub thread: Option<AgentChoice>,
    pub instructions: Option<String>,
    pub max_threads: u32,
}

/// The body of `POST /api/projects/:id/chat/start`.
#[derive(Debug, Clone, Serialize)]
pub struct NewChat {
    pub prompt: String,
    pub cli: String,
    pub model: String,
}

impl Client {
    pub fn project_chat(&self, project_id: &str) -> Result<ProjectChat> {
        self.get(&format!("/api/projects/{}/chat", encode(project_id)))
    }

    pub fn save_project_chat(&self, project_id: &str, settings: &ChatSettings) -> Result<ProjectChat> {
        self.call("PATCH", &format!("/api/projects/{}/chat", encode(project_id)), Some(Self::json(settings)?))
    }

    /// The chat's first message, which makes the coordinator's conversation.
    pub fn start_project_chat(&self, project_id: &str, input: &NewChat) -> Result<StartedSession> {
        self.post(&format!("/api/projects/{}/chat/start", encode(project_id)), Some(input))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chat_decodes_before_and_after_its_first_message() {
        let empty: ProjectChat = serde_json::from_value(serde_json::json!({
            "featureId": null, "coordinatorAgent": null, "threadAgent": null, "instructions": null,
            "maxThreads": 3, "waitingForPerson": false, "run": null, "threads": []
        }))
        .unwrap();
        assert!(empty.feature_id.is_none() && empty.threads.is_empty());
        let chat: ProjectChat = serde_json::from_value(serde_json::json!({
            "featureId": "c", "maxThreads": 2, "run": {"id": "r", "status": "running", "liveSession": true},
            "coordinatorAgent": {"id": "a", "name": "Claude Code (m)", "cli": "claude-code", "model": "m"},
            "threads": [{"id": "t", "title": "T", "state": "needs_you", "detail": "Which one?", "startedByCoordinator": true,
                "branch": "b", "prNumber": null, "agent": null, "runId": "r2", "runCount": 1, "lastActivityAt": "2026-12-14T05:00:00.000Z"},
                {"id": "u", "title": "U", "state": "something new", "lastActivityAt": "2026-12-14T05:00:00.000Z"}]
        }))
        .unwrap();
        assert_eq!(chat.threads[0].state, ThreadState::NeedsYou);
        assert_eq!(chat.threads[1].state, ThreadState::Idle);
        assert_eq!(chat.run.unwrap().status, crate::types::RunStatus::Running);
    }

    #[test]
    fn threads_on_the_coordinators_agent_send_null() {
        let body = serde_json::to_value(ChatSettings { coordinator: AgentChoice { cli: "codex".into(), model: "m".into() }, thread: None, instructions: None, max_threads: 3 }).unwrap();
        assert_eq!(body, serde_json::json!({"coordinator": {"cli": "codex", "model": "m"}, "thread": null, "instructions": null, "maxThreads": 3}));
    }
}
