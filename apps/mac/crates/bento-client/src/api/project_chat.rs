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

/// A link a person gave the project as reference.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatLink {
    #[serde(default)]
    pub title: String,
    pub url: String,
}

/// A reference file a person gave the project.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatFile {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub size_bytes: u64,
}

/// The server's limit on one project file.
pub const PROJECT_FILE_MAX_BYTES: usize = 5 * 1024 * 1024;

/// `GET /api/projects/:id/chat`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectChat {
    /// What the project is for, told to the coordinator and every thread.
    #[serde(default)]
    pub goal: Option<String>,
    #[serde(default)]
    pub links: Vec<ChatLink>,
    #[serde(default)]
    pub files: Vec<ChatFile>,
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
    pub goal: Option<String>,
    pub links: Vec<ChatLink>,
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

    /// Adds a reference file to the project; one of the same name is replaced.
    pub fn upload_project_file(&self, project_id: &str, name: &str, mime: &str, bytes: &[u8]) -> Result<ProjectChat> {
        #[derive(Serialize)]
        struct Body<'a> {
            name: &'a str,
            mime: &'a str,
            data: String,
        }
        self.post(&format!("/api/projects/{}/chat/files", encode(project_id)), Some(&Body { name, mime, data: base64(bytes) }))
    }

    pub fn delete_project_file(&self, project_id: &str, file_id: &str) -> Result<ProjectChat> {
        self.call("DELETE", &format!("/api/projects/{}/chat/files/{}", encode(project_id), encode(file_id)), None)
    }

    /// The chat's first message, which makes the coordinator's conversation.
    pub fn start_project_chat(&self, project_id: &str, input: &NewChat) -> Result<StartedSession> {
        self.post(&format!("/api/projects/{}/chat/start", encode(project_id)), Some(input))
    }
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for (i, shift) in [18, 12, 6, 0].into_iter().enumerate() {
            out.push(if i <= chunk.len() { TABLE[(n >> shift & 63) as usize] as char } else { '=' });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_pads_every_length() {
        let cases: [(&[u8], &str); 5] = [(b"", ""), (b"f", "Zg=="), (b"fo", "Zm8="), (b"foo", "Zm9v"), (b"foob", "Zm9vYg==")];
        for (bytes, text) in cases {
            assert_eq!(base64(bytes), text);
        }
    }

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
        let body = serde_json::to_value(ChatSettings { coordinator: AgentChoice { cli: "codex".into(), model: "m".into() }, thread: None, instructions: None, max_threads: 3, goal: None, links: vec![] }).unwrap();
        assert_eq!(body, serde_json::json!({"coordinator": {"cli": "codex", "model": "m"}, "thread": null, "instructions": null, "maxThreads": 3, "goal": null, "links": []}));
    }
}
