//! Moving a card or session to another machine. The two servers never call
//! each other: this client reads the source's plan, asks the destination,
//! then streams the source's export straight into the destination's import
//! without holding the archive, and tells the source the move is done.

use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode, read_body};
use crate::error::{Error, Result};

/// What the source says about the move, read without changing anything. Sent back as is to the destination's check.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffPlan {
    pub feature_id: String,
    pub title: String,
    #[serde(default)]
    pub standalone: bool,
    #[serde(default)]
    pub stage: Option<String>,
    /// Why this card cannot move at all.
    #[serde(default)]
    pub refusal: Option<String>,
    #[serde(default)]
    pub agent_working: bool,
    #[serde(default)]
    pub version: Option<String>,
    pub migrations: u64,
    pub format: i64,
    #[serde(default)]
    pub agent: Option<PlanAgent>,
    #[serde(default)]
    pub profiles: Vec<PlanProfile>,
    #[serde(default)]
    pub stages: Vec<String>,
    #[serde(default)]
    pub mcp_servers: Vec<String>,
    #[serde(default)]
    pub session_record: bool,
    #[serde(default)]
    pub turns: u64,
    #[serde(default)]
    pub repositories: Vec<PlanRepository>,
    /// "workstream" for a project chat with its threads; absent for a card.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// The first of the workstream's cards whose agent is mid turn, by its title.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_thread: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub threads: Vec<PlanThread>,
    /// Whatever else the source said, sent back to the destination unread.
    #[serde(flatten)]
    pub rest: serde_json::Map<String, serde_json::Value>,
}

impl HandoffPlan {
    pub fn is_workstream(&self) -> bool {
        self.kind.as_deref() == Some("workstream")
    }
}

/// One of a workstream's threads, as its plan lists it.
#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanThread {
    pub feature_id: String,
    pub title: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub finished: bool,
    #[serde(default)]
    pub working: bool,
    #[serde(default)]
    pub agent: Option<PlanAgent>,
    #[serde(default)]
    pub carries_branch: bool,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanAgent {
    pub name: String,
    pub cli: String,
    pub model: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanProfile {
    pub name: String,
    pub cli: String,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanRepository {
    pub name: String,
    pub key: String,
    pub branch: String,
    pub head: String,
    #[serde(default)]
    pub base: Option<String>,
    pub bundle_bytes: u64,
    pub full_bundle_bytes: u64,
    pub dirty_files: u64,
    #[serde(flatten)]
    pub rest: serde_json::Map<String, serde_json::Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    Ok,
    Warning,
    Refused,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct CheckItem {
    pub kind: String,
    pub status: CheckStatus,
    pub message: String,
}

/// The destination's answer: whether it takes the card, and each thing it looked at.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffCheck {
    pub ok: bool,
    #[serde(default)]
    pub project_id: Option<String>,
    /// The destination lacks the project, which is cloned there before anything is sent.
    #[serde(default)]
    pub project_missing: bool,
    /// Repositories whose whole history must travel, because the destination lacks the base.
    #[serde(default)]
    pub full_bundle: Vec<String>,
    #[serde(default)]
    pub bytes: u64,
    #[serde(default)]
    pub already_here: bool,
    #[serde(default)]
    pub replaces_pointer: bool,
    #[serde(default)]
    pub items: Vec<CheckItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffImported {
    pub feature_id: String,
    pub project_id: String,
    #[serde(default)]
    pub already_here: bool,
    #[serde(default)]
    pub session_moved: bool,
    /// A workstream's chat, by its id on the destination (the same as the source's).
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub threads: u64,
}

/// What moves: one card, or a workstream (a project chat with every thread it started).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HandoffSubject {
    Card(String),
    /// The project's and the chat's ids, both on the source.
    Workstream { project: String, session: String },
}

impl HandoffSubject {
    fn path(&self) -> String {
        match self {
            HandoffSubject::Card(feature) => format!("/api/features/{}/handoff", encode(feature)),
            HandoffSubject::Workstream { project, session } => format!("/api/projects/{}/chat/sessions/{}/handoff", encode(project), encode(session)),
        }
    }
}

/// One move: its id names the lock on the source and makes a second import a no-op.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffRequest {
    pub handoff_id: String,
    /// The destination as the person knows it, for the pointer left behind.
    pub destination: String,
    pub full_bundle: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Handover<'a> {
    handoff_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    destination: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Discard<'a> {
    kind: &'static str,
    session_id: &'a str,
    handoff_id: &'a str,
    source: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Arrived<'a> {
    kind: &'static str,
    id: &'a str,
    handoff_id: &'a str,
}

#[derive(Deserialize)]
struct ArrivedAnswer {
    arrived: bool,
}

#[derive(Serialize)]
struct CheckBody<'a> {
    plan: &'a HandoffPlan,
    source: &'a str,
    destination: &'a str,
}

/// Where a relay is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RelayPhase {
    /// The source is committing the work and writing bundles.
    Saving,
    /// Bytes sent to the destination so far.
    Sending(u64),
    /// Everything sent; the destination is setting the card up.
    SettingUp,
}

/// A move's id, a version 4 UUID.
pub fn new_handoff_id() -> String {
    let mut b = [0u8; 16];
    let read = std::fs::File::open("/dev/urandom").and_then(|mut f| f.read_exact(&mut b));
    if read.is_err() {
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        b = (nanos ^ (u128::from(std::process::id()) << 64)).to_le_bytes();
    }
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

impl Client {
    pub fn handoff_plan(&self, subject: &HandoffSubject) -> Result<HandoffPlan> {
        self.get(&subject.path())
    }

    /// `source` and `destination` are the machines as the person knows them, for the answer's sentences.
    pub fn check_handoff(&self, plan: &HandoffPlan, source: &str, destination: &str) -> Result<HandoffCheck> {
        self.post("/api/handoff/check", Some(&CheckBody { plan, source, destination }))
    }

    pub fn complete_handoff(&self, subject: &HandoffSubject, handoff_id: &str, destination: &str) -> Result<serde_json::Value> {
        self.post(&format!("{}/complete", subject.path()), Some(&Handover { handoff_id, destination: Some(destination) }))
    }

    /// Keeps the source's lock while the destination is still setting the move up.
    pub fn keep_handoff(&self, subject: &HandoffSubject, handoff_id: &str) -> Result<serde_json::Value> {
        self.post(&format!("{}/keep", subject.path()), Some(&Handover { handoff_id, destination: None }))
    }

    pub fn cancel_handoff(&self, subject: &HandoffSubject, handoff_id: &str) -> Result<serde_json::Value> {
        self.post(&format!("{}/cancel", subject.path()), Some(&Handover { handoff_id, destination: None }))
    }

    /// On the destination: whether the card or workstream is there under this move.
    pub fn handoff_arrived(&self, subject: &HandoffSubject, handoff_id: &str) -> Result<bool> {
        let (kind, id) = match subject {
            HandoffSubject::Card(feature) => ("card", feature.as_str()),
            HandoffSubject::Workstream { session, .. } => ("workstream", session.as_str()),
        };
        let answer: ArrivedAnswer = self.post("/api/handoff/arrived", Some(&Arrived { kind, id, handoff_id }))?;
        Ok(answer.arrived)
    }

    /// On the destination: turns a workstream that just arrived into pointers back to `source`, unless it was used since.
    pub fn discard_workstream(&self, session_id: &str, handoff_id: &str, source: &str) -> Result<serde_json::Value> {
        self.post("/api/handoff/discard", Some(&Discard { kind: "workstream", session_id, handoff_id, source }))
    }
}

/// Streams `from`'s export of the card or workstream into `to`'s import. Nothing is held in
/// memory past one read. `cancel` stops it before the destination answers;
/// the caller then cancels on the source. The source keeps the card until
/// `complete_handoff`.
pub fn relay_handoff(
    from: &Client,
    to: &Client,
    subject: &HandoffSubject,
    request: &HandoffRequest,
    mut progress: impl FnMut(RelayPhase),
    cancel: &AtomicBool,
) -> Result<HandoffImported> {
    progress(RelayPhase::Saving);
    let body = serde_json::to_string(request).map_err(|e| Error::Decode { message: e.to_string(), body: String::new() })?;
    let export = slow(from, "POST", &format!("{}/export", subject.path()))
        .set("content-type", "application/json")
        .send_string(&body);
    let export = match export {
        Ok(res) => res,
        Err(ureq::Error::Status(status, res)) => return Err(Error::from_response(status, read_body(res).unwrap_or_default())),
        Err(ureq::Error::Transport(t)) => return Err(Error::Transport(t.to_string())),
    };
    if cancel.load(Ordering::Relaxed) {
        return Err(Error::Transport(CANCELLED.into()));
    }
    let reader = Counted { inner: export.into_reader(), sent: 0, reported: 0, progress: &mut progress, cancel };
    // The source renews its lock only while its export streams; a long import must not outlast it.
    let done = AtomicBool::new(false);
    let imported = std::thread::scope(|scope| {
        scope.spawn(|| {
            let mut waited = 0u32;
            while !done.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(250));
                waited += 1;
                if waited.is_multiple_of(4 * 60) {
                    let _ = from.keep_handoff(subject, &request.handoff_id);
                }
            }
        });
        let imported = slow(to, "POST", "/api/handoff/import").set("content-type", "application/octet-stream").send(reader);
        done.store(true, Ordering::Relaxed);
        imported
    });
    match imported {
        Ok(res) => Client::decode(read_body(res)?),
        Err(_) if cancel.load(Ordering::Relaxed) => Err(Error::Transport(CANCELLED.into())),
        Err(ureq::Error::Status(status, res)) => Err(Error::from_response(status, read_body(res).unwrap_or_default())),
        Err(ureq::Error::Transport(t)) => Err(Error::Transport(t.to_string())),
    }
}

pub const CANCELLED: &str = "The move was cancelled.";

/// A move streams for as long as its repositories take, past the usual read timeout.
fn slow(c: &Client, method: &str, path: &str) -> ureq::Request {
    static AGENT: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    let agent = AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(5))
            .timeout_read(Duration::from_secs(30 * 60))
            .timeout_write(Duration::from_secs(30 * 60))
            .max_idle_connections(0)
            .build()
    });
    let mut req = agent.request(method, &format!("{}{path}", c.base_url())).set("accept", "application/json");
    if let Some(token) = c.token() {
        req = req.set("authorization", &format!("Bearer {token}"));
    }
    req
}

struct Counted<'a, R, F: FnMut(RelayPhase)> {
    inner: R,
    sent: u64,
    reported: u64,
    progress: &'a mut F,
    cancel: &'a AtomicBool,
}

impl<R: Read, F: FnMut(RelayPhase)> Read for Counted<'_, R, F> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.cancel.load(Ordering::Relaxed) {
            return Err(std::io::Error::other(CANCELLED));
        }
        let n = self.inner.read(buf)?;
        self.sent += n as u64;
        if n == 0 && self.reported != u64::MAX {
            self.reported = u64::MAX;
            (self.progress)(RelayPhase::SettingUp);
        } else if n > 0 && (self.reported == 0 || self.sent.saturating_sub(self.reported) >= 256 * 1024) {
            self.reported = self.sent;
            (self.progress)(RelayPhase::Sending(self.sent));
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_and_a_check_read_as_the_server_writes_them() {
        let plan: HandoffPlan = serde_json::from_str(
            r#"{"featureId":"f","title":"Fix login","standalone":true,"status":"active","stage":null,"refusal":null,"agentWorking":false,"version":"0.9.4","migrations":90,"format":1,"agent":{"name":"Claude","cli":"claude-code","model":"opus"},"profiles":[{"name":"Claude","cli":"claude-code"}],"stages":["Build"],"mcpServers":["linear"],"sessionRecord":true,"turns":3,"repositories":[{"name":"app","key":"github.com/acme/app","branch":"bento/fix-login","head":"abc","base":"def","bundleBytes":2048,"fullBundleBytes":9000000,"dirtyFiles":2}]}"#,
        )
        .unwrap();
        assert_eq!(plan.repositories[0].dirty_files, 2);
        let back = serde_json::to_value(&plan).unwrap();
        assert_eq!(back["repositories"][0]["bundleBytes"], 2048, "sent back to the check in the server's names");
        let check: HandoffCheck = serde_json::from_str(
            r#"{"ok":false,"projectId":"p","fullBundle":["app"],"bytes":9000000,"alreadyHere":false,"replacesPointer":false,"items":[{"kind":"agent","status":"refused","message":"Claude Code is not signed in on devbox."}]}"#,
        )
        .unwrap();
        assert_eq!(check.items[0].status, CheckStatus::Refused);
        assert_eq!(check.full_bundle, vec!["app"]);
    }

    #[test]
    fn a_workstream_plan_goes_back_to_the_check_whole() {
        let raw = r#"{"kind":"workstream","sessionId":"s","featureId":"f","title":"Ship it","refusal":null,"agentWorking":true,"workingThread":"Fix login","version":null,"migrations":91,"format":2,"agent":null,"profiles":[],"stages":[],"mcpServers":[],"sessionRecord":false,"threads":[{"featureId":"t","title":"Fix login","status":"active","finished":false,"working":true,"agent":null,"carriesBranch":true}],"context":{"goal":"abc","instructions":null,"memory":null,"links":0,"files":[]},"repositories":[{"name":"app","key":"github.com/acme/app","branch":"bento/c","head":"h","base":null,"bundleBytes":1,"fullBundleBytes":2,"dirtyFiles":0,"bases":["b"],"cards":[{"featureId":"t","branch":"bento/t","head":"h"}]}]}"#;
        let plan: HandoffPlan = serde_json::from_str(raw).unwrap();
        assert!(plan.is_workstream());
        assert_eq!(plan.threads[0].title, "Fix login");
        let back = serde_json::to_value(&plan).unwrap();
        let sent: serde_json::Value = serde_json::from_str(raw).unwrap();
        for key in ["context", "kind", "sessionId", "workingThread", "threads"] {
            assert_eq!(back[key], sent[key], "{key} goes back as it came");
        }
        assert_eq!(back["repositories"][0]["cards"], sent["repositories"][0]["cards"]);
        assert_eq!(back["repositories"][0]["bases"], sent["repositories"][0]["bases"]);
    }

    #[test]
    fn a_handoff_id_is_a_version_4_uuid() {
        let id = new_handoff_id();
        assert_eq!(id.len(), 36);
        assert_eq!(&id[14..15], "4");
        assert!(matches!(&id[19..20], "8" | "9" | "a" | "b"));
        assert_ne!(id, new_handoff_id());
    }
}
