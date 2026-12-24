use std::collections::HashMap;
use std::io::Read;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;

use crate::error::{Error, Result};
use crate::stream::{self, BoardUpdate, RunUpdate, StreamHandle};
use crate::types::*;

const MAX_BODY: u64 = 64 * 1024 * 1024;

/// A blocking client for one Bento server. Clones share the connection pool
/// and the bearer token.
#[derive(Clone)]
pub struct Client {
    base: Arc<str>,
    token: Arc<RwLock<Option<String>>>,
    agent: ureq::Agent,
}

impl std::fmt::Debug for Client {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Client").field("base", &self.base).finish_non_exhaustive()
    }
}

pub(crate) fn encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// The server serves no larger picture from a card's work (`CARD_IMAGE_MAX_BYTES`).
const CARD_IMAGE_MAX_BYTES: u64 = 8 * 1024 * 1024;

impl Client {
    /// `base_url` is the server's origin, such as `http://127.0.0.1:4400`.
    pub fn new(base_url: &str) -> Result<Self> {
        let base = base_url.trim().trim_end_matches('/');
        let host = base.strip_prefix("http://").or_else(|| base.strip_prefix("https://"));
        if host.is_none_or(str::is_empty) {
            return Err(Error::Url(format!("{base_url:?} must start with http:// or https://")));
        }
        let agent = agent_builder().build();
        Ok(Self { base: base.into(), token: Arc::new(RwLock::new(None)), agent })
    }

    /// Sends `Authorization: Bearer <token>` on every request. Local mode
    /// needs none.
    pub fn with_token(self, token: impl Into<String>) -> Self {
        self.set_token(Some(token.into()));
        self
    }

    pub fn set_token(&self, token: Option<String>) {
        *self.token.write().unwrap_or_else(|e| e.into_inner()) = token;
    }

    pub(crate) fn token(&self) -> Option<String> {
        self.token.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn base_url(&self) -> &str {
        &self.base
    }

    pub(crate) fn request(&self, method: &str, path: &str) -> ureq::Request {
        let mut req = self.agent.request(method, &format!("{}{path}", self.base)).set("accept", "application/json");
        if let Some(token) = self.token() {
            req = req.set("authorization", &format!("Bearer {token}"));
        }
        req
    }

    pub(crate) fn send(&self, req: ureq::Request, body: Option<String>) -> Result<String> {
        let result = match body {
            Some(b) => dispatch(req.set("content-type", "application/json"), Some(&b)),
            None => dispatch(req, None),
        };
        match result {
            Ok(res) => read_body(res),
            Err(ureq::Error::Status(status, res)) => Err(Error::from_response(status, read_body(res).unwrap_or_default())),
            Err(ureq::Error::Transport(t)) => Err(Error::Transport(t.to_string())),
        }
    }

    /// A body read as it is sent. Never retried, since the reader is spent.
    pub(crate) fn send_reader(&self, req: ureq::Request, body: impl std::io::Read) -> Result<String> {
        match req.send(body) {
            Ok(res) => read_body(res),
            Err(ureq::Error::Status(status, res)) => Err(Error::from_response(status, read_body(res).unwrap_or_default())),
            Err(ureq::Error::Transport(t)) => Err(Error::Transport(t.to_string())),
        }
    }

    pub(crate) fn decode<T: DeserializeOwned>(body: String) -> Result<T> {
        serde_json::from_str(&body).map_err(|e| Error::Decode { message: e.to_string(), body })
    }

    /// What `path` answers, as bytes. An answer past `most` bytes is refused and not kept.
    pub(crate) fn bytes(&self, path: &str, most: u64) -> Result<Vec<u8>> {
        use std::io::Read;
        let res = match dispatch(self.request("GET", path).set("accept", "*/*"), None) {
            Ok(res) => res,
            Err(ureq::Error::Status(status, res)) => return Err(Error::from_response(status, res.into_string().unwrap_or_default())),
            Err(ureq::Error::Transport(t)) => return Err(Error::Transport(t.to_string())),
        };
        let mut bytes = Vec::new();
        res.into_reader().take(most + 1).read_to_end(&mut bytes).map_err(|e| Error::Transport(e.to_string()))?;
        if bytes.len() as u64 > most {
            return Err(Error::Decode { message: "The file is too large to show.".into(), body: String::new() });
        }
        Ok(bytes)
    }

    pub(crate) fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        Self::decode(self.send(self.request("GET", path), None)?)
    }

    pub(crate) fn post<T: DeserializeOwned>(&self, path: &str, body: Option<&impl Serialize>) -> Result<T> {
        let body = body
            .map(|b| serde_json::to_string(b).map_err(|e| Error::Decode { message: e.to_string(), body: String::new() }))
            .transpose()?;
        Self::decode(self.send(self.request("POST", path), body)?)
    }

    pub(crate) fn post_empty<T: DeserializeOwned>(&self, path: &str) -> Result<T> {
        self.post(path, None::<&()>)
    }

    pub fn health(&self) -> Result<Health> {
        self.get("/api/health")
    }

    pub fn list_projects(&self) -> Result<Vec<Project>> {
        self.get("/api/projects")
    }

    pub fn get_project(&self, project_id: &str) -> Result<Project> {
        self.get(&format!("/api/projects/{}", encode(project_id)))
    }

    /// Creates the project and seeds its default pipeline and agents.
    pub fn create_project(&self, input: &NewProject) -> Result<Project> {
        self.post("/api/projects", Some(input))
    }

    pub fn pipeline(&self, project_id: &str) -> Result<Pipeline> {
        self.get(&format!("/api/projects/{}/pipeline", encode(project_id)))
    }

    pub fn list_features(&self, project_id: &str) -> Result<Vec<Feature>> {
        self.get(&format!("/api/features?projectId={}", encode(project_id)))
    }

    /// Each card's newest run status, cost and latest line, in one request.
    pub fn board_runs(&self, project_id: &str) -> Result<HashMap<String, CardRun>> {
        let text = self.send(self.request("GET", &format!("/api/projects/{}/board/plain", encode(project_id))), None)?;
        Ok(parse_board_plain(&text))
    }

    /// The pipeline, the cards and their runs: three requests.
    pub fn board(&self, project_id: &str) -> Result<Board> {
        Ok(Board {
            pipeline: self.pipeline(project_id)?,
            features: self.list_features(project_id)?,
            runs: self.board_runs(project_id)?,
        })
    }

    pub fn get_feature(&self, feature_id: &str) -> Result<FeatureDetail> {
        self.get(&format!("/api/features/{}", encode(feature_id)))
    }

    /// The new card lands in the backlog. The server emits no board event for
    /// a create, so refetch or insert it.
    pub fn create_feature(&self, input: &NewFeature) -> Result<Feature> {
        self.post("/api/features", Some(input))
    }

    /// Files the card under a board lane, or the backlog with None. A label only.
    pub fn set_lane(&self, feature_id: &str, stage_id: Option<&str>) -> Result<Feature> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            stage_id: Option<&'a str>,
        }
        self.post(&format!("/api/features/{}/lane", encode(feature_id)), Some(&Body { stage_id }))
    }

    /// Reopens a done card.
    pub fn reopen_feature(&self, feature_id: &str) -> Result<Feature> {
        self.post_empty(&format!("/api/features/{}/back", encode(feature_id)))
    }

    /// Marks the card done from any lane.
    pub fn finish_feature(&self, feature_id: &str) -> Result<Feature> {
        self.post_empty(&format!("/api/features/{}/finish", encode(feature_id)))
    }

    pub fn conversation(&self, feature_id: &str) -> Result<Conversation> {
        self.get(&format!("/api/features/{}/conversation", encode(feature_id)))
    }

    /// A text file of the card's work, by the path an agent wrote for it. 404 for anything
    /// outside the card's repositories.
    pub fn feature_file(&self, feature_id: &str, path: &str) -> Result<CardFile> {
        self.get(&format!("/api/features/{}/file?path={}", encode(feature_id), encode(path)))
    }

    /// A picture in the card's work, by the path an agent wrote for it. 404 for anything that
    /// is not a PNG, JPEG, GIF or WebP inside the card's repositories.
    pub fn feature_image(&self, feature_id: &str, path: &str) -> Result<Vec<u8>> {
        self.bytes(&format!("/api/features/{}/image?path={}", encode(feature_id), encode(path)), CARD_IMAGE_MAX_BYTES)
    }

    /// Says something to the card's agent: resumes an idle session, or is
    /// delivered to or queued behind a working one.
    /// `agent` hands the conversation to that saved agent from this message on.
    pub fn message_feature(&self, feature_id: &str, text: &str, attachments: &[Attachment], agent: Option<&str>) -> Result<MessageResult> {
        #[derive(Serialize)]
        struct Body<'a> {
            text: &'a str,
            #[serde(skip_serializing_if = "<[_]>::is_empty")]
            attachments: &'a [Attachment],
            #[serde(rename = "agentProfileId", skip_serializing_if = "Option::is_none")]
            agent: Option<&'a str>,
        }
        self.post(&format!("/api/features/{}/message", encode(feature_id)), Some(&Body { text, attachments, agent }))
    }

    /// Starts an agent on a card's stage. 409 when the card already has an
    /// active run.
    pub fn start_run(&self, input: &StartRun) -> Result<AgentRun> {
        self.post("/api/runs", Some(input))
    }

    pub fn get_run(&self, run_id: &str) -> Result<AgentRun> {
        self.get(&format!("/api/runs/{}", encode(run_id)))
    }

    pub fn cancel_run(&self, run_id: &str) -> Result<AgentRun> {
        self.post_empty(&format!("/api/runs/{}/cancel", encode(run_id)))
    }

    /// Stops the current turn and keeps the session open. 409 unless it is a
    /// running live stage run on an agent that supports it.
    pub fn interrupt_run(&self, run_id: &str) -> Result<InterruptResult> {
        self.post_empty(&format!("/api/runs/{}/interrupt", encode(run_id)))
    }

    pub fn profiles(&self) -> Result<Vec<AgentProfile>> {
        self.get("/api/profiles")
    }

    /// Follows the project's board on its own thread until the handle is
    /// dropped. Board events are not persisted, so refetch after
    /// `BoardUpdate::Reconnected`.
    pub fn stream_board(&self, project_id: &str, on_update: impl FnMut(BoardUpdate) + Send + 'static) -> Result<StreamHandle> {
        stream::board(self, project_id, Box::new(on_update))
    }

    /// Replays a run's events after `since` and follows it until it ends,
    /// reconnecting from the last seq delivered.
    pub fn stream_run(&self, run_id: &str, since: u64, on_update: impl FnMut(RunUpdate) + Send + 'static) -> Result<StreamHandle> {
        stream::run(self, run_id, since, Box::new(on_update))
    }

    /// `stream_board` delivering into a channel.
    pub fn board_channel(&self, project_id: &str) -> Result<(StreamHandle, std::sync::mpsc::Receiver<BoardUpdate>)> {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = self.stream_board(project_id, move |u| {
            let _ = tx.send(u);
        })?;
        Ok((handle, rx))
    }

    /// `stream_run` delivering into a channel.
    pub fn run_channel(&self, run_id: &str, since: u64) -> Result<(StreamHandle, std::sync::mpsc::Receiver<RunUpdate>)> {
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = self.stream_run(run_id, since, move |u| {
            let _ = tx.send(u);
        })?;
        Ok((handle, rx))
    }
}

/// Sends a request, and once more on a fresh connection when the first hit a
/// pooled connection the server had dropped. ureq 2 returns that reset as an
/// error, and its own retry skips non-idempotent requests. Every request
/// through the pool must come through here.
#[allow(clippy::result_large_err)] // ureq's own error type
pub(crate) fn dispatch(
    req: ureq::Request,
    body: Option<&str>,
) -> std::result::Result<ureq::Response, ureq::Error> {
    let attempt = |req: ureq::Request| match body {
        Some(b) => req.send_string(b),
        None => req.call(),
    };
    match attempt(req.clone()) {
        Err(ureq::Error::Transport(t)) if retry_after(&t, is_idempotent(req.method())) => {
            attempt(on_fresh_connection(&req))
        }
        other => other,
    }
}

fn agent_builder() -> ureq::AgentBuilder {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(5))
        .timeout_read(Duration::from_secs(60))
        .timeout_write(Duration::from_secs(60))
}

/// The same request on an agent with no pool, so the retry always dials a new
/// connection, never another dead pooled socket.
fn on_fresh_connection(req: &ureq::Request) -> ureq::Request {
    static UNPOOLED: std::sync::OnceLock<ureq::Agent> = std::sync::OnceLock::new();
    let agent = UNPOOLED.get_or_init(|| agent_builder().max_idle_connections(0).build());
    req.header_names().iter().fold(agent.request(req.method(), req.url()), |fresh, name| {
        match req.header(name) {
            Some(value) => fresh.set(name, value),
            None => fresh,
        }
    })
}

fn is_idempotent(method: &str) -> bool {
    matches!(method, "GET" | "HEAD" | "PUT" | "DELETE" | "OPTIONS")
}

/// Whether a transport failure can safely be repeated on a fresh connection.
/// An idempotent request: after any dropped connection. Any other: only on
/// the OS's own reset or broken pipe, raised before the request was written.
/// A failure while reading may follow a POST the server carried out.
fn retry_after(t: &ureq::Transport, idempotent: bool) -> bool {
    use std::error::Error as _;
    use std::io::ErrorKind;
    if t.kind() != ureq::ErrorKind::Io {
        return false;
    }
    let Some(io) = t.source().and_then(|e| e.downcast_ref::<std::io::Error>()) else {
        return false;
    };
    let dropped = matches!(
        io.kind(),
        ErrorKind::ConnectionReset
            | ErrorKind::ConnectionAborted
            | ErrorKind::BrokenPipe
            | ErrorKind::UnexpectedEof
    );
    let before_the_server_read_it = io.get_ref().is_none()
        && matches!(
            io.kind(),
            ErrorKind::ConnectionReset | ErrorKind::BrokenPipe
        );
    dropped && (idempotent || before_the_server_read_it)
}

fn read_body(res: ureq::Response) -> Result<String> {
    let mut body = String::new();
    res.into_reader()
        .take(MAX_BODY)
        .read_to_string(&mut body)
        .map_err(|e| Error::Transport(e.to_string()))?;
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_url_is_validated_and_trimmed() {
        assert_eq!(Client::new("http://127.0.0.1:4400/").unwrap().base_url(), "http://127.0.0.1:4400");
        assert!(matches!(Client::new("127.0.0.1:4400"), Err(Error::Url(_))));
        assert!(matches!(Client::new("http://"), Err(Error::Url(_))));
    }

    #[test]
    fn encoding_leaves_ids_alone_and_escapes_the_rest() {
        assert_eq!(encode("d65bccc0-5ece-4277-bfe1-d25527e9b933"), "d65bccc0-5ece-4277-bfe1-d25527e9b933");
        assert_eq!(encode("a b/c?&"), "a%20b%2Fc%3F%26");
    }

    #[test]
    fn transport_failure_is_its_own_kind() {
        // Port 9 (discard) on loopback is closed on a normal machine.
        let err = Client::new("http://127.0.0.1:9").unwrap().health().unwrap_err();
        assert!(matches!(err, Error::Transport(_)), "{err:?}");
    }

    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::atomic::{AtomicUsize, Ordering};

    const OK: &[u8] = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 11\r\n\r\n{\"ok\":true}";

    /// Reads one request's head, and its body when `whole`. False when the
    /// client closed without sending one.
    fn read_request(conn: &TcpStream, whole: bool) -> bool {
        let mut reader = BufReader::new(conn);
        let mut length = 0usize;
        let mut line = String::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).unwrap_or(0) == 0 {
                return false;
            }
            if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = v.trim().parse().unwrap();
            }
            if line == "\r\n" {
                break;
            }
        }
        if whole {
            let mut body = vec![0; length];
            reader.read_exact(&mut body).unwrap();
        }
        true
    }

    /// The first connection answers one request and is then reset while
    /// pooled, as a dropped keep-alive connection looks. Later connections
    /// answer normally.
    fn server_that_resets_the_pooled_connection() -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let served = Arc::new(AtomicUsize::new(0));
        let count = served.clone();
        std::thread::spawn(move || {
            for (i, conn) in listener.incoming().enumerate() {
                let mut conn = conn.unwrap();
                if i == 0 {
                    // Answer without reading the body: closing a socket with
                    // unread input sends a reset, not a FIN.
                    read_request(&conn, false);
                    conn.write_all(OK).unwrap();
                    std::thread::sleep(Duration::from_millis(50));
                    drop(conn);
                    continue;
                }
                while read_request(&conn, true) {
                    count.fetch_add(1, Ordering::SeqCst);
                    conn.write_all(OK).unwrap();
                }
            }
        });
        (url, served)
    }

    #[test]
    fn a_post_on_a_reset_pooled_connection_is_sent_again() {
        let (url, served) = server_that_resets_the_pooled_connection();
        let client = Client::new(&url).unwrap();
        let _: serde_json::Value = client
            .post(
                "/first",
                Some(&serde_json::json!({"pad": "x".repeat(64 * 1024)})),
            )
            .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let got: serde_json::Value = client
            .post("/cards", Some(&serde_json::json!({"title": "t"})))
            .unwrap();
        assert_eq!(got["ok"], true);
        assert_eq!(
            served.load(Ordering::SeqCst),
            1,
            "the card was created exactly once"
        );
    }

    #[test]
    fn a_get_on_a_reset_pooled_connection_is_sent_again() {
        let (url, _) = server_that_resets_the_pooled_connection();
        let client = Client::new(&url).unwrap();
        let _: serde_json::Value = client
            .post(
                "/first",
                Some(&serde_json::json!({"pad": "x".repeat(64 * 1024)})),
            )
            .unwrap();
        std::thread::sleep(Duration::from_millis(200));
        let got: serde_json::Value = client.get("/api/projects/p/artifacts").unwrap();
        assert_eq!(got["ok"], true);
    }

    #[test]
    fn the_retry_keeps_the_method_address_and_headers() {
        let client = Client::new("http://127.0.0.1:4400").unwrap().with_token("t");
        let req = client.request("POST", "/api/secrets").set("content-type", "application/json");
        let fresh = on_fresh_connection(&req);
        assert_eq!(fresh.method(), "POST");
        assert_eq!(fresh.url(), "http://127.0.0.1:4400/api/secrets");
        assert_eq!(fresh.header("authorization"), Some("Bearer t"));
        assert_eq!(fresh.header("content-type"), Some("application/json"));
        assert_eq!(fresh.header("accept"), Some("application/json"));
    }

    /// A server that reads each request whole and then closes without
    /// answering, counting what it received.
    fn server_that_hangs_up_after_reading() -> (String, Arc<AtomicUsize>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let received = Arc::new(AtomicUsize::new(0));
        let count = received.clone();
        std::thread::spawn(move || {
            for conn in listener.incoming() {
                let conn = conn.unwrap();
                if read_request(&conn, true) {
                    count.fetch_add(1, Ordering::SeqCst);
                }
            }
        });
        (url, received)
    }

    #[test]
    fn a_post_the_server_may_have_acted_on_is_not_sent_twice() {
        let (url, received) = server_that_hangs_up_after_reading();
        let client = Client::new(&url).unwrap();
        let err = client
            .post::<serde_json::Value>("/cards", Some(&serde_json::json!({"title": "t"})))
            .unwrap_err();
        assert!(matches!(err, Error::Transport(_)), "{err:?}");
        assert_eq!(received.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_get_whose_connection_dropped_mid_answer_is_sent_again() {
        let (url, received) = server_that_hangs_up_after_reading();
        let client = Client::new(&url).unwrap();
        assert!(client.get::<serde_json::Value>("/api/health").is_err());
        assert_eq!(received.load(Ordering::SeqCst), 2);
    }
}
