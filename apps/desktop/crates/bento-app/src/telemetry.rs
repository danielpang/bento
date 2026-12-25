//! Anonymous usage analytics, sent to PostHog: what a person starts (sessions,
//! workstreams, threads, cards, swarms) with which agent tool and model, the
//! type of feedback they send, and once a day the server's counts of the same
//! and of every run, and whether each view an agent wrote drew as written (its
//! tag names, never its text). Never a title, prompt, path, repository, name or
//! email: an install is a random id.
//!
//! Only a build given `BENTO_POSTHOG_KEY` at compile time sends anything, and
//! only once `start` ran, which a scene or a test never does. A person turns
//! it off in the last onboarding step or in Settings, Account.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Map, Value, json};

use crate::data::{self, Msg};
use crate::state::State;

const KEY: Option<&str> = option_env!("BENTO_POSTHOG_KEY");
const HOST: Option<&str> = option_env!("BENTO_POSTHOG_HOST");
const DEFAULT_HOST: &str = "https://us.i.posthog.com";

/// How long the sender waits for more events before posting a batch.
const BATCH_WINDOW: Duration = Duration::from_secs(3);
const DAY_SECS: i64 = 24 * 60 * 60;
/// The server counts at most this many days at once (`MAX_USAGE_DAYS`).
const MAX_SUMMARY_DAYS: i64 = 31;

struct Sink {
    id: String,
    tx: Mutex<Sender<Value>>,
    common: Map<String, Value>,
}

static SINK: OnceLock<Sink> = OnceLock::new();
static ENABLED: AtomicBool = AtomicBool::new(true);
static ONCE: Mutex<Option<Vec<String>>> = Mutex::new(None);
static LAST_CHECK: Mutex<Option<Instant>> = Mutex::new(None);
const CHECK_EVERY: Duration = Duration::from_secs(60 * 60);
/// A summary is being counted, so a second poll does not count the same day twice.
static SUMMARIZING: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
struct Saved {
    id: Option<String>,
    enabled: bool,
    /// Unix seconds the last daily summary counted up to.
    summary_until: Option<i64>,
    /// Events sent at most once per install, by their key.
    once: Vec<String>,
}

fn file() -> std::path::PathBuf {
    data::data_dir().join("mac-app").join("analytics.json")
}

fn read() -> Saved {
    let Some(v) = std::fs::read_to_string(file()).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) else {
        return Saved { enabled: true, ..Saved::default() };
    };
    Saved {
        id: v["id"].as_str().filter(|s| !s.is_empty()).map(str::to_owned),
        enabled: v["enabled"].as_bool().unwrap_or(true),
        summary_until: v["summaryUntil"].as_i64(),
        once: v["once"].as_array().map(|a| a.iter().filter_map(|k| k.as_str().map(str::to_owned)).collect()).unwrap_or_default(),
    }
}

fn write(saved: &Saved) -> std::io::Result<()> {
    let path = file();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let v = json!({ "id": saved.id, "enabled": saved.enabled, "summaryUntil": saved.summary_until, "once": saved.once });
    std::fs::write(path, v.to_string())
}

/// Reads the saved choice. Every build reads it, so the switch shows the truth.
pub fn load() {
    ENABLED.store(read().enabled, Ordering::Relaxed);
}

pub fn enabled() -> bool {
    ENABLED.load(Ordering::Relaxed)
}

/// This install's random id, once `start` made the sender.
pub fn install_id() -> Option<String> {
    SINK.get().map(|s| s.id.clone())
}

/// Starts the sender, in a build that has a key and a window.
pub fn start() {
    let Some(key) = KEY.map(str::trim).filter(|k| !k.is_empty()) else { return };
    let mut saved = read();
    ENABLED.store(saved.enabled, Ordering::Relaxed);
    let id = match saved.id.clone() {
        Some(id) => id,
        None => {
            let id = random_id();
            saved.id = Some(id.clone());
            let _ = write(&saved);
            id
        }
    };
    let host = HOST.map(str::trim).filter(|h| !h.is_empty()).unwrap_or(DEFAULT_HOST).trim_end_matches('/').to_owned();
    let (tx, rx) = channel();
    let mut common = Map::new();
    common.insert("$lib".into(), "bento-mac".into());
    let version = crate::updater::app_version();
    common.insert("app_version".into(), if version.is_empty() { "development".into() } else { version.into() });
    common.insert("os".into(), std::env::consts::OS.into());
    common.insert("os_version".into(), os_version().into());
    common.insert("arch".into(), std::env::consts::ARCH.into());
    if SINK.set(Sink { id, tx: Mutex::new(tx), common }).is_ok() {
        let key = key.to_owned();
        std::thread::spawn(move || send_loop(&rx, &host, &key));
        capture("app_opened", json!({}));
    }
}

/// Queues an event. A no-op when off, when the build has no key, or in a scene or a test.
pub fn capture(event: &str, properties: Value) {
    if !enabled() {
        return;
    }
    let Some(sink) = SINK.get() else { return };
    let mut props = sink.common.clone();
    if let Value::Object(extra) = properties {
        props.extend(extra);
    }
    let body = json!({ "event": event, "distinct_id": sink.id, "properties": props, "timestamp": iso(now()) });
    let _ = sink.tx.lock().unwrap_or_else(|e| e.into_inner()).send(body);
}

/// Sends `event` the first time `key` is seen on this install, and never again.
pub fn once(key: &str, event: &str, properties: Value) {
    if !enabled() || SINK.get().is_none() {
        return;
    }
    let mut seen = ONCE.lock().unwrap_or_else(|e| e.into_inner());
    let seen = seen.get_or_insert_with(|| read().once);
    if seen.iter().any(|k| k == key) {
        return;
    }
    seen.push(key.to_owned());
    let mut saved = read();
    saved.once = seen.clone();
    let _ = write(&saved);
    capture(event, properties);
}

/// The agent a start named, as analytics records it: the tool and the model only.
pub fn agent(cli: &str, model: &str) -> Value {
    json!({ "harness": cli, "model": if model.trim().is_empty() { "default" } else { model.trim() } })
}

/// The Account switch. Turning it off drops what is queued and sends nothing more.
pub fn set_enabled(s: &mut State, on: bool) {
    let mut saved = read();
    saved.enabled = on;
    if let Err(e) = write(&saved) {
        s.toast(format!("Bento could not save that choice: {e}"));
        return;
    }
    ENABLED.store(on, Ordering::Relaxed);
    if on {
        summarize_if_due(s);
    }
}

/// Sends the server's counts since the last summary once a day has passed, and
/// counts the first day from the moment analytics first started.
pub fn summarize_if_due(s: &mut State) {
    if !enabled() || SINK.get().is_none() || SUMMARIZING.load(Ordering::Relaxed) {
        return;
    }
    let to = now();
    let mut saved = read();
    let Some(last) = saved.summary_until else {
        saved.summary_until = Some(to);
        let _ = write(&saved);
        return;
    };
    if to - last < DAY_SECS {
        return;
    }
    let from = last.max(to - MAX_SUMMARY_DAYS * DAY_SECS);
    SUMMARIZING.store(true, Ordering::Relaxed);
    let started = s.conn.spawn(move |c| Msg::UsageSummary { until: to, result: c.usage_summary(&iso(from), &iso(to)).map_err(data::err) });
    if !started {
        SUMMARIZING.store(false, Ordering::Relaxed);
    }
}

/// Looks for a due summary every hour while the app is open.
pub fn poll(s: &mut State, tx: &mut rune::Tx) {
    if SINK.get().is_none() {
        return;
    }
    let mut last = LAST_CHECK.lock().unwrap_or_else(|e| e.into_inner());
    let due = last.is_none_or(|at| at.elapsed() >= CHECK_EVERY);
    if due {
        *last = Some(Instant::now());
        drop(last);
        summarize_if_due(s);
        tx.wake_after(CHECK_EVERY);
    }
}

pub fn summarized(until: i64, result: Result<bento_client::UsageSummary, String>) {
    SUMMARIZING.store(false, Ordering::Relaxed);
    let Ok(summary) = result else { return };
    if !enabled() {
        return;
    }
    for e in summary_events(&summary) {
        capture(e.0, e.1);
    }
    let mut saved = read();
    saved.summary_until = Some(until);
    let _ = write(&saved);
}

/// One `usage_summary`, then one `agent_usage` per tool, model and job, so a
/// chart can sum `runs` by harness or by model.
fn summary_events(u: &bento_client::UsageSummary) -> Vec<(&'static str, Value)> {
    let runs: u64 = u.runs.iter().map(|r| r.runs).sum();
    let mut out = vec![(
        "usage_summary",
        json!({
            "window_from": u.from,
            "window_to": u.to,
            "projects": u.projects,
            "sessions": u.sessions,
            "threads": u.threads,
            "workstreams": u.workstreams,
            "cards": u.cards,
            "swarms": u.swarms,
            "runs": runs,
        }),
    )];
    out.extend(u.runs.iter().map(|r| {
        (
            "agent_usage",
            json!({
                "window_from": u.from,
                "window_to": u.to,
                "harness": r.cli,
                "model": r.model,
                "role": r.role,
                "runs": r.runs,
                "succeeded": r.succeeded,
                "failed": r.failed,
                "cancelled": r.cancelled,
            }),
        )
    }));
    out
}

fn send_loop(rx: &Receiver<Value>, host: &str, key: &str) {
    while let Ok(first) = rx.recv() {
        let mut batch = vec![first];
        loop {
            match rx.recv_timeout(BATCH_WINDOW) {
                Ok(e) => batch.push(e),
                Err(RecvTimeoutError::Timeout) => break,
                Err(RecvTimeoutError::Disconnected) => break,
            }
        }
        // Turned off while these waited: they go nowhere.
        if !enabled() {
            continue;
        }
        post(host, &json!({ "api_key": key, "batch": batch }));
    }
}

/// Posts with the Mac's own curl, as the background download does. A failure is dropped:
/// analytics never retries into a person's network or shows them an error.
fn post(host: &str, body: &Value) {
    use std::io::Write;
    let child = std::process::Command::new("curl")
        .args(["--silent", "--fail", "--max-time", "15", "--header", "Content-Type: application/json", "--data-binary", "@-", "--output", "/dev/null"])
        .arg(format!("{host}/batch/"))
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
    let Ok(mut child) = child else { return };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(body.to_string().as_bytes());
    }
    let _ = child.wait();
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs() as i64)
}

/// Unix seconds as an ISO 8601 UTC instant.
fn iso(unix: i64) -> String {
    let days = unix.div_euclid(DAY_SECS);
    let secs = unix.rem_euclid(DAY_SECS);
    // Howard Hinnant's civil_from_days.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", secs / 3600, secs % 3600 / 60, secs % 60)
}

fn random_id() -> String {
    let mut bytes = [0u8; 16];
    if let Ok(mut f) = std::fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut bytes);
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Linux's name for itself, such as "Ubuntu 24.04.1 LTS", from os-release.
pub fn linux_release() -> String {
    let text = std::fs::read_to_string("/etc/os-release").or_else(|_| std::fs::read_to_string("/usr/lib/os-release")).unwrap_or_default();
    let value = text.lines().find_map(|l| l.strip_prefix("PRETTY_NAME="));
    value.map(|v| v.trim().trim_matches('"').to_owned()).unwrap_or_default()
}

fn os_version() -> String {
    if cfg!(target_os = "linux") {
        return linux_release();
    }
    if !cfg!(target_os = "macos") {
        return String::new();
    }
    let out = std::process::Command::new("sw_vers").arg("-productVersion").output().ok();
    out.map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_is_utc_to_the_second() {
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso(1_766_145_611), "2025-12-19T12:00:11Z");
        assert_eq!(iso(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn an_unstarted_sink_sends_nothing() {
        capture("app_opened", json!({}));
        assert!(SINK.get().is_none(), "scenes and tests never start the sender");
    }

    #[test]
    fn a_summary_is_counts_and_one_event_per_agent() {
        let u = bento_client::UsageSummary {
            from: "a".into(),
            to: "b".into(),
            sessions: 2,
            cards: 1,
            runs: vec![
                bento_client::UsageRuns { cli: "codex".into(), model: "gpt-5.5".into(), role: "stage".into(), runs: 3, succeeded: 2, failed: 1, cancelled: 0 },
                bento_client::UsageRuns { cli: "claude-code".into(), model: "claude-opus-5-5".into(), role: "planner".into(), runs: 1, succeeded: 1, failed: 0, cancelled: 0 },
            ],
            ..Default::default()
        };
        let events = summary_events(&u);
        assert_eq!(events.iter().map(|e| e.0).collect::<Vec<_>>(), ["usage_summary", "agent_usage", "agent_usage"]);
        assert_eq!(events[0].1["runs"], 4);
        assert_eq!(events[0].1["sessions"], 2);
        assert_eq!(events[1].1["harness"], "codex");
        assert_eq!(events[2].1["model"], "claude-opus-5-5");
    }

    #[test]
    fn a_blank_model_is_the_tools_default() {
        assert_eq!(agent("codex", " ")["model"], "default");
        assert_eq!(agent("pi", "anthropic/claude")["harness"], "pi");
    }
}
