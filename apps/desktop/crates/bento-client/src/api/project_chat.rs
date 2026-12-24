//! The project's chats: coordinator agents, and the threads they start.

use serde::{Deserialize, Serialize};

use super::sessions::StartedSession;
use crate::client::{Client, encode};
use crate::error::Result;
use crate::types::BrowserChoice;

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
    /// The chat that started it.
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub pr_number: Option<u64>,
    #[serde(default)]
    pub agent: Option<ChatAgent>,
    /// None when no run of it reported a cost.
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub agent_seconds: u64,
    #[serde(default)]
    pub last_activity_at: Option<String>,
}

/// What the project's chat and threads have spent.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatUsage {
    #[serde(default)]
    pub cost_usd: Option<f64>,
    #[serde(default)]
    pub agent_seconds: u64,
    #[serde(default)]
    pub input_tokens: u64,
    #[serde(default)]
    pub output_tokens: u64,
    /// Ended runs whose tool printed no cost: the total is a floor.
    #[serde(default)]
    pub runs_without_cost: u32,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatRun {
    pub id: String,
    pub status: crate::types::RunStatus,
}

/// One coordinator chat of the project.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSession {
    pub id: String,
    /// The chat's conversation.
    pub feature_id: String,
    pub title: String,
    #[serde(default)]
    pub agent: Option<ChatAgent>,
    /// Its coordinator has run many turns alone, and holds its reports until the person writes.
    #[serde(default)]
    pub waiting_for_person: bool,
    #[serde(default)]
    pub run: Option<ChatRun>,
    #[serde(default)]
    pub last_activity_at: Option<String>,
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
    /// The server's limit on one file. None: a local server, which takes any size.
    #[serde(default)]
    pub file_max_bytes: Option<u64>,
    /// Newest activity first.
    #[serde(default)]
    pub sessions: Vec<ChatSession>,
    /// The agent a new chat starts on.
    #[serde(default)]
    pub coordinator_agent: Option<ChatAgent>,
    /// None: threads run on the coordinator's agent.
    #[serde(default)]
    pub thread_agent: Option<ChatAgent>,
    /// Notes the coordinator and the person keep for later sessions.
    #[serde(default)]
    pub memory: Option<String>,
    #[serde(default)]
    pub usage: ChatUsage,
    #[serde(default)]
    pub instructions: Option<String>,
    pub max_threads: u32,
    #[serde(default)]
    pub threads: Vec<ChatThread>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct AgentChoice {
    pub cli: String,
    pub model: String,
}

/// The body of `PATCH /api/projects/:id/chat`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatSettings {
    /// The agent a new chat starts on, and with `session` that chat's agent too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coordinator: Option<AgentChoice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<String>,
    /// Null: the coordinator's agent.
    pub thread: Option<AgentChoice>,
    pub instructions: Option<String>,
    pub max_threads: u32,
    pub goal: Option<String>,
    pub links: Vec<ChatLink>,
    /// Sent only when the person edited it: the coordinator writes it too.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory: Option<Option<String>>,
    /// The memory the edit started from, sent with `memory`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub memory_base: Option<Option<String>>,
}

/// One pull request of `POST /api/features/:id/merge`.
#[derive(Debug, Clone, Deserialize)]
pub struct MergeResult {
    pub number: u64,
    pub merged: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Merged {
    #[serde(default)]
    pub results: Vec<MergeResult>,
    /// The thread was closed: everything merged and no agent was working.
    #[serde(default)]
    pub finished: bool,
}

/// One row of `GET /api/projects/:id/chat/pull-requests`.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPull {
    pub id: String,
    pub feature_id: String,
    pub title: String,
    /// False for a card on the board, which the Project page has no row for.
    #[serde(default)]
    pub thread: bool,
    pub number: u64,
    pub url: String,
    #[serde(default)]
    pub repository: String,
    /// "open", "merged" or "closed".
    pub state: String,
    /// "passed", "pending" or "failed". None until GitHub was read.
    #[serde(default)]
    pub checks: Option<String>,
    /// "clean" or "conflicted".
    #[serde(default)]
    pub mergeable: Option<String>,
    /// An agent is working on its card now.
    #[serde(default)]
    pub working: bool,
    #[serde(default)]
    pub updated_at: Option<String>,
}

/// The body of `POST /api/projects/:id/chat/start`.
#[derive(Debug, Clone, Serialize)]
pub struct NewChat {
    pub prompt: String,
    pub cli: String,
    pub model: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<crate::Attachment>,
    /// The message opened with `/agent-<name>`: that agent takes it as a thread.
    #[serde(rename = "agentProfileId", skip_serializing_if = "Option::is_none")]
    pub agent_profile_id: Option<String>,
    /// Lets its agents, threads included, use a browser.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub browser: Option<BrowserChoice>,
}

/// The body of `POST /api/projects/:id/chat/threads`: `/agent-<name>` in a chat.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NewChatThread {
    /// The chat the thread belongs to.
    pub session: String,
    pub agent_profile_id: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<crate::Attachment>,
}

impl Client {
    pub fn project_chat(&self, project_id: &str) -> Result<ProjectChat> {
        self.get(&format!("/api/projects/{}/chat", encode(project_id)))
    }

    pub fn save_project_chat(&self, project_id: &str, settings: &ChatSettings) -> Result<ProjectChat> {
        self.call("PATCH", &format!("/api/projects/{}/chat", encode(project_id)), Some(Self::json(settings)?))
    }

    /// Changes only the links, leaving every other setting as saved.
    pub fn save_project_links(&self, project_id: &str, links: &[ChatLink]) -> Result<ProjectChat> {
        #[derive(Serialize)]
        struct Body<'a> {
            links: &'a [ChatLink],
        }
        self.call("PATCH", &format!("/api/projects/{}/chat", encode(project_id)), Some(Self::json(&Body { links })?))
    }

    /// Every pull request the project's cards opened, newest first.
    pub fn project_pulls(&self, project_id: &str) -> Result<Vec<ProjectPull>> {
        self.get(&format!("/api/projects/{}/chat/pull-requests", encode(project_id)))
    }

    /// Merges the card's open pull requests on GitHub.
    pub fn merge_feature(&self, feature_id: &str) -> Result<Merged> {
        self.post(&format!("/api/features/{}/merge", encode(feature_id)), None::<&()>)
    }

    /// Adds a reference file to the project; one of the same name is replaced.
    /// Streams `body`, `len` bytes, so a file of any size is never whole in
    /// memory, and reports bytes sent and `len` as it goes.
    pub fn upload_project_file(
        &self,
        project_id: &str,
        name: &str,
        mime: &str,
        body: impl std::io::Read,
        len: u64,
        on_progress: impl FnMut(u64, u64),
    ) -> Result<ProjectChat> {
        let url = format!("/api/projects/{}/chat/files?name={}", encode(project_id), encode(name));
        let req = self.request("POST", &url).set("content-type", mime).set("content-length", &len.to_string());
        Self::decode(self.send_reader(req, Progress { inner: body, sent: 0, total: len, on_progress })?)
    }

    pub fn delete_project_file(&self, project_id: &str, file_id: &str) -> Result<ProjectChat> {
        self.call("DELETE", &format!("/api/projects/{}/chat/files/{}", encode(project_id), encode(file_id)), None)
    }

    /// The chat's first message, which makes the coordinator's conversation.
    pub fn start_project_chat(&self, project_id: &str, input: &NewChat) -> Result<StartedSession> {
        self.post(&format!("/api/projects/{}/chat/start", encode(project_id)), Some(input))
    }

    /// Starts a thread on the named agent in a chat, with the message as its brief.
    pub fn start_chat_thread(&self, project_id: &str, input: &NewChatThread) -> Result<StartedSession> {
        self.post(&format!("/api/projects/{}/chat/threads", encode(project_id)), Some(input))
    }
}

struct Progress<R, F> {
    inner: R,
    sent: u64,
    total: u64,
    on_progress: F,
}

impl<R: std::io::Read, F: FnMut(u64, u64)> std::io::Read for Progress<R, F> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.inner.read(buf)?;
        self.sent += n as u64;
        (self.on_progress)(self.sent, self.total);
        Ok(n)
    }
}

pub(crate) fn base64(bytes: &[u8]) -> String {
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
    fn progress_counts_every_byte_read() {
        use std::io::Read;
        let mut seen = Vec::new();
        let mut body = Progress { inner: &[7u8; 10][..], sent: 0, total: 10, on_progress: |sent, total| seen.push((sent, total)) };
        let mut buf = [0u8; 4];
        while body.read(&mut buf).unwrap() > 0 {}
        assert_eq!(seen, vec![(4, 10), (8, 10), (10, 10), (10, 10)]);
    }

    #[test]
    fn base64_pads_every_length() {
        let cases: [(&[u8], &str); 5] = [(b"", ""), (b"f", "Zg=="), (b"fo", "Zm8="), (b"foo", "Zm9v"), (b"foob", "Zm9vYg==")];
        for (bytes, text) in cases {
            assert_eq!(base64(bytes), text);
        }
    }

    #[test]
    fn a_project_decodes_with_no_chat_and_with_several() {
        let empty: ProjectChat = serde_json::from_value(serde_json::json!({
            "sessions": [], "coordinatorAgent": null, "threadAgent": null, "instructions": null, "maxThreads": 3, "threads": []
        }))
        .unwrap();
        assert!(empty.sessions.is_empty() && empty.threads.is_empty());
        let chat: ProjectChat = serde_json::from_value(serde_json::json!({
            "maxThreads": 2,
            "sessions": [
                {"id": "s1", "featureId": "c1", "title": "Ship the API", "waitingForPerson": true,
                 "run": {"id": "r", "status": "running", "liveSession": true}, "lastActivityAt": "2026-12-14T05:00:00.000Z",
                 "agent": {"id": "a", "name": "Claude Code (m)", "cli": "claude-code", "model": "m"}},
                {"id": "s2", "featureId": "c2", "title": "Billing", "run": null}
            ],
            "coordinatorAgent": {"id": "a", "name": "Claude Code (m)", "cli": "claude-code", "model": "m"},
            "threads": [{"id": "t", "title": "T", "state": "needs_you", "detail": "Which one?", "startedByCoordinator": true, "sessionId": "s1",
                "branch": "b", "prNumber": null, "agent": null, "runId": "r2", "runCount": 1, "lastActivityAt": "2026-12-14T05:00:00.000Z"},
                {"id": "u", "title": "U", "state": "something new", "lastActivityAt": "2026-12-14T05:00:00.000Z"}]
        }))
        .unwrap();
        assert_eq!(chat.threads[0].state, ThreadState::NeedsYou);
        assert_eq!(chat.threads[0].session_id.as_deref(), Some("s1"));
        assert_eq!(chat.threads[1].state, ThreadState::Idle);
        assert!(chat.sessions[0].waiting_for_person && chat.sessions[1].run.is_none());
        assert_eq!(chat.sessions[0].run.as_ref().unwrap().status, crate::types::RunStatus::Running);
    }

    #[test]
    fn threads_on_the_coordinators_agent_send_null() {
        let body = serde_json::to_value(ChatSettings { coordinator: Some(AgentChoice { cli: "codex".into(), model: "m".into() }), session: None, thread: None, instructions: None, max_threads: 3, goal: None, links: vec![], memory: None, memory_base: None }).unwrap();
        assert_eq!(body, serde_json::json!({"coordinator": {"cli": "codex", "model": "m"}, "thread": null, "instructions": null, "maxThreads": 3, "goal": null, "links": []}));
    }
}
