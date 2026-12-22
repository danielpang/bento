//! Error tracking, sent to Sentry: a panic, with its backtrace, and a server
//! that could not start. Sent only while usage analytics is on (Settings,
//! Account), checked as each event leaves, so turning it off stops the next one.
//!
//! Only a build given `BENTO_SENTRY_DSN` at compile time sends anything, and
//! only once `start` ran, which a scene or a test never does. An event carries
//! the analytics install id and nothing that names the person: the home folder
//! is replaced with `~` everywhere in it, and the machine's name is dropped.

use std::borrow::Cow;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, Sender, channel};
use std::time::Duration;

use sentry::protocol::{Event, Level};
use sentry::{ClientInitGuard, ClientOptions, Envelope, Transport, TransportFactory, TransportOptions};
use serde_json::Value;

const DSN: Option<&str> = option_env!("BENTO_SENTRY_DSN");

/// Starts the client, in a build that has a DSN and a window. Keep the guard
/// until the app ends: dropping it sends what is queued.
pub fn start() -> Option<ClientInitGuard> {
    let dsn = DSN.map(str::trim).filter(|d| !d.is_empty())?.parse().ok()?;
    let version = crate::updater::app_version();
    let mut options = ClientOptions::default();
    options.dsn = Some(dsn);
    options.release = (!version.is_empty()).then(|| Cow::Owned(format!("bento-desktop@{version}")));
    options.environment = Some(if version.is_empty() { "development" } else { "production" }.into());
    options.send_default_pii = false;
    options.before_send = Some(Arc::new(|event| if crate::telemetry::enabled() { Some(scrub(event, &home())) } else { None }));
    options.transport = Some(Arc::new(Factory));
    let guard = sentry::init(options);
    sentry::configure_scope(|scope| {
        scope.set_tag("os", std::env::consts::OS);
        scope.set_tag("arch", std::env::consts::ARCH);
        if let Some(id) = crate::telemetry::install_id() {
            scope.set_user(Some(sentry::User { id: Some(id), ..Default::default() }));
        }
    });
    Some(guard)
}

/// Reports the local server failing to start or stopping on its own. A no-op
/// before `start`, and for a boot the person cancelled.
pub fn server_failed(message: &str) {
    if message == crate::sidecar::CANCELLED {
        return;
    }
    sentry::with_scope(
        |scope| {
            scope.set_tag("kind", "server");
            scope.set_fingerprint(Some(&["local-server-failed", &fingerprint(message)]));
        },
        || sentry::capture_message(&format!("The local server could not run: {message}"), Level::Error),
    );
}

/// Groups by the message with its numbers taken out, so ports and exit codes
/// do not split one failure into many issues.
fn fingerprint(message: &str) -> String {
    message.chars().filter(|c| !c.is_ascii_digit()).take(120).collect()
}

fn home() -> String {
    std::env::var("HOME").unwrap_or_default().trim_end_matches('/').to_owned()
}

/// The event without the machine's name, and with every mention of the home
/// folder (a path that holds the person's account name) written as `~`.
fn scrub(mut event: Event<'static>, home: &str) -> Event<'static> {
    event.server_name = None;
    if home.len() < 2 {
        return event;
    }
    let Ok(mut value) = serde_json::to_value(&event) else { return event };
    replace_home(&mut value, home);
    serde_json::from_value(value).unwrap_or(event)
}

fn replace_home(value: &mut Value, home: &str) {
    match value {
        Value::String(s) if s.contains(home) => *s = without_home(s, home),
        Value::Array(items) => items.iter_mut().for_each(|v| replace_home(v, home)),
        Value::Object(map) => map.values_mut().for_each(|v| replace_home(v, home)),
        _ => {}
    }
}

/// `home` as `~` where it is the whole folder name, so `/Users/dana` leaves
/// `/Users/danae` alone.
fn without_home(text: &str, home: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(home) {
        let after = &rest[at + home.len()..];
        let whole = !after.starts_with(|c: char| c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '@'));
        out.push_str(&rest[..at]);
        out.push_str(if whole { "~" } else { home });
        rest = after;
    }
    out.push_str(rest);
    out
}

struct Factory;

impl TransportFactory for Factory {
    fn create_transport_with_options(&self, options: TransportOptions) -> Arc<dyn Transport> {
        let url = options.dsn.envelope_api_url().to_string();
        let auth = options.dsn.to_auth(Some(&options.user_agent)).to_string();
        let (tx, rx) = channel();
        std::thread::spawn(move || send_loop(&rx, &url, &auth));
        Arc::new(Queue { tx: std::sync::Mutex::new(tx) })
    }
}

enum Job {
    Send(Vec<u8>),
    Flushed(Sender<()>),
}

/// Sends off the calling thread, in order, so a flush returns once everything
/// before it was posted.
struct Queue {
    tx: std::sync::Mutex<Sender<Job>>,
}

impl Queue {
    fn push(&self, job: Job) -> bool {
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).send(job).is_ok()
    }
}

impl Transport for Queue {
    fn send_envelope(&self, envelope: Envelope) {
        let mut body = Vec::new();
        if envelope.to_writer(&mut body).is_ok() {
            self.push(Job::Send(body));
        }
    }

    fn flush(&self, timeout: Duration) -> bool {
        let (done, wait) = channel();
        self.push(Job::Flushed(done)) && wait.recv_timeout(timeout).is_ok()
    }
}

fn send_loop(rx: &Receiver<Job>, url: &str, auth: &str) {
    while let Ok(job) = rx.recv() {
        match job {
            Job::Send(body) => post(url, auth, &body),
            Job::Flushed(done) => {
                let _ = done.send(());
            }
        }
    }
}

/// Linux packages do not promise curl, so Linux posts with the updater's ureq.
#[cfg(target_os = "linux")]
fn post(url: &str, auth: &str, body: &[u8]) {
    let agent = ureq::AgentBuilder::new().timeout(Duration::from_secs(15)).build();
    let _ = agent.post(url).set("X-Sentry-Auth", auth).set("Content-Type", "application/x-sentry-envelope").send_bytes(body);
}

/// Posts with the Mac's own curl, as analytics does. A failure is dropped.
#[cfg(not(target_os = "linux"))]
fn post(url: &str, auth: &str, body: &[u8]) {
    use std::io::Write;
    let child = std::process::Command::new("curl")
        .args(["--silent", "--fail", "--max-time", "15", "--output", "/dev/null", "--data-binary", "@-"])
        .args(["--header", "Content-Type: application/x-sentry-envelope", "--header"])
        .arg(format!("X-Sentry-Auth: {auth}"))
        .arg(url)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(body);
    }
    let _ = child.wait();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_home_folder_and_machine_name_are_scrubbed() {
        let mut event = Event { server_name: Some("Daniels-MacBook".into()), message: Some("could not read /Users/dana/projects/app/.git".into()), ..Default::default() };
        event.extra.insert("path".into(), Value::String("/Users/dana".into()));
        event.extra.insert("quoted".into(), Value::String("'/Users/dana' and \"/Users/dana/x\"".into()));
        event.extra.insert("other".into(), Value::String("/Users/danabc".into()));
        let event = scrub(event, "/Users/dana");
        assert_eq!(event.server_name, None);
        assert_eq!(event.message.as_deref(), Some("could not read ~/projects/app/.git"));
        assert_eq!(event.extra["path"], "~");
        assert_eq!(event.extra["quoted"], "'~' and \"~/x\"");
        assert_eq!(event.extra["other"], "/Users/danabc");
    }

    #[test]
    fn numbers_do_not_split_a_failure() {
        assert_eq!(fingerprint("The local server stopped (exit code 1)."), fingerprint("The local server stopped (exit code 137)."));
    }

    #[test]
    fn an_unstarted_client_sends_nothing() {
        server_failed("The local server stopped.");
        assert!(sentry::Hub::current().client().is_none());
    }
}
