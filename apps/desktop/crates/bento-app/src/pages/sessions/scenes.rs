//! Headless fixture scenes. Nothing here reaches a server.

use bento_client::{AgentEvent, AgentProfile, FeatureChanges, FeatureDetail, MessageRole, ProjectSession, RunStatus, ToolPhase};
use rune_kit::diff::DiffState;
use serde_json::json;

use super::{Archive, Compose, List, Open, Pane};
use crate::data;
use crate::pages::Scene;
use crate::state::{Block, Screen, State, Transcript};

const DIFF: &str = "diff --git a/webhook/sender.ts b/webhook/sender.ts
--- a/webhook/sender.ts
+++ b/webhook/sender.ts
@@ -41,5 +41,10 @@ export async function deliver(row: Delivery) {
   const res = await post(row.url, body)
-  if (!res.ok) return markFailed(row)
+  if (!res.ok) {
+    if (row.attempts >= MAX_ATTEMPTS) return markFailed(row)
+    return scheduleRetry(row, backoff(row.attempts))
+  }
   return markDelivered(row)
 }
diff --git a/webhook/backoff.ts b/webhook/backoff.ts
new file mode 100644
--- /dev/null
+++ b/webhook/backoff.ts
@@ -0,0 +1,3 @@
+export const MAX_ATTEMPTS = 12
+
+export const backoff = (n: number) => Math.min(2 ** n * 1000, 3_600_000)
";

fn iso(ago: i64) -> String {
    let t = super::now_unix() - ago;
    let (days, secs) = (t.div_euclid(86_400), t.rem_euclid(86_400));
    // Civil from days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.000Z", secs / 3600, secs / 60 % 60, secs % 60)
}

fn session(id: &str, title: &str, status: &str, agent: &str, ago: i64, runs: u64, cost: Option<f64>) -> ProjectSession {
    let cli = match id { "contributing" => "codex", "events" => "opencode", "copy" => "pi", "launcher" => "cursor", _ => "claude-code" };
    serde_json::from_value(json!({
        "featureId": id, "title": title, "runCount": runs, "totalCostUsd": cost,
        "latestRun": {"id": format!("run-{id}"), "status": status, "agentProfileId": "engineer", "queuedAt": iso(ago), "agentName": agent, "agentCli": cli, "agentModel": "claude-sonnet-5"}
    }))
    .unwrap()
}

fn sessions() -> Vec<ProjectSession> {
    vec![
        session("webhooks", "Retry failed webhook deliveries", "running", "Software Engineer", 60, 2, Some(1.84)),
        session("launcher", "Dark blue theme for the launcher", "running", "Claude Code (claude-sonnet-5)", 200, 1, None),
        session("contributing", "Add a CONTRIBUTING guide", "succeeded", "Product Manager", 7200, 2, Some(0.31)),
        session("events", "Paginate run events", "failed", "Code Reviewer", 90_000, 4, Some(2.07)),
        session("copy", "Rename stage gate copy", "cancelled", "Software Engineer", 9 * 86_400, 1, Some(0.12)),
    ]
}

fn open(s: &mut State, status: &str, live: bool) {
    let msg = |role, text: &str| AgentEvent::Message { role, text: text.into() };
    let tool = |name: &str| AgentEvent::Tool { name: name.into(), phase: ToolPhase::Start, detail: None, raw: None };
    let mut detail: FeatureDetail = serde_json::from_value(json!({
        "id": "webhooks", "projectId": "bento", "title": "Retry failed webhook deliveries", "status": "active",
        "currentStageId": "implementation", "branchName": "bento/retry-failed-webhook-deliveries-1f2a",
        "runs": [
            {"id": "run-webhooks", "featureId": "webhooks", "agentProfileId": "engineer", "status": status, "costUsd": "1.12", "liveSession": false, "role": "stage"},
            {"id": "run-0", "featureId": "webhooks", "agentProfileId": "engineer", "status": "succeeded", "costUsd": "0.72"}
        ]
    }))
    .unwrap();
    detail.feature.description = "Failed deliveries are dropped. Retry them with backoff and stop after a day.".into();
    let profiles: Vec<AgentProfile> = serde_json::from_value(json!([{"id": "engineer", "name": "Software Engineer", "cli": "claude-code", "model": "claude-sonnet-5"}])).unwrap();
    let changes: FeatureChanges = serde_json::from_value(json!({"branch": "bento/retry", "repositories": [{
        "name": "bento", "branch": "bento/retry", "diff": DIFF, "truncated": false,
        "files": [{"path": "webhook/sender.ts", "additions": 4, "deletions": 1}, {"path": "webhook/backoff.ts", "additions": 3, "deletions": 0}]
    }]}))
    .unwrap();
    let first = Block {
        agent: "Software Engineer".into(),
        status: RunStatus::Succeeded,
        continues: false,
        entries: data::entries(&[
            msg(MessageRole::User, "Failed deliveries are dropped. Retry them with backoff and stop after a day."),
            tool("Read"),
            tool("Read"),
            tool("Grep"),
            msg(MessageRole::Assistant, "The sender marks a delivery failed on the first error and never looks at it again. I'll add a retry queue and keep the delivery row as the record of each attempt."),
        ]),
    };
    let follow_up = data::entries(&[msg(MessageRole::User, "Cap it at twelve attempts."), tool("Edit"), tool("Edit"), tool("Bash")]);
    let mut o = Open::new("webhooks");
    o.detail = Some(detail);
    o.profiles = profiles;
    o.tokens = 64_612;
    o.transcript = if live {
        Transcript {
            feature: "webhooks".into(),
            blocks: vec![first],
            live: Some(Block { agent: "Software Engineer".into(), status: RunStatus::Running, continues: true, entries: follow_up }),
            draft: "Running the webhook tests now. Two of them".into(),
            ..Transcript::default()
        }
    } else {
        let mut entries = follow_up;
        entries.extend(data::entries(&[msg(MessageRole::Assistant, "Done. Deliveries now retry with exponential backoff and stop after **twelve** attempts; the tests pass.")]));
        Transcript { feature: "webhooks".into(), blocks: vec![first, Block { agent: "Software Engineer".into(), status: RunStatus::Succeeded, continues: true, entries }], ..Transcript::default() }
    };
    o.streaming = live.then(|| "run-webhooks".into());
    s.sessions.diff = crate::screens::drawer::changes::wrapped(DiffState::new(crate::screens::drawer::changes::parse(DIFF)));
    o.changes = Some(changes);
    s.sessions.open = Some(o);
}

/// A conversation started from the Sessions page, which never joined the pipeline.
fn outside_pipeline(s: &mut State) {
    let Some(o) = s.sessions.open.as_mut() else { return };
    o.can_publish = Some(true);
    if let Some(d) = o.detail.as_mut() {
        d.feature.current_stage_id = None;
        d.feature.standalone = true;
    }
}

/// A finished turn that sent a mockup and got a screenshot and a PDF back.
fn session_media(s: &mut State) {
    base(s);
    open(s, "succeeded", false);
    let turn = crate::media::scenes::turn(s);
    if let Some(o) = s.sessions.open.as_mut() {
        if let Some(b) = o.transcript.blocks.last_mut() {
            b.entries = data::entries(&turn);
        }
        let row = |id: &str, path: &str, kind: &str, mime: &str| -> bento_client::RunArtifact {
            serde_json::from_value(json!({"id": id, "runId": "run-webhooks", "stageSlug": "session", "stageName": "Session", "path": path, "kind": kind, "mime": mime, "size": 1024, "createdAt": iso(60)})).unwrap()
        };
        o.artifacts = Some(vec![
            row("shot", "artifacts/board-header.png", "image", "image/png"),
            row("notes", "artifacts/review-notes.pdf", "file", "application/pdf"),
            row("plan", "artifacts/retry-plan.md", "markdown", "text/markdown"),
        ]);
    }
}

fn session_diagram(s: &mut State) {
    base(s);
    open(s, "succeeded", false);
    let answer = format!("A delivery is retried until it succeeds or runs out of attempts.\n\n```mermaid\n{}```\n\nOnly a 5xx or a timeout is retried.", crate::fixtures::RETRY_FLOW);
    if let Some(b) = s.sessions.open.as_mut().and_then(|o| o.transcript.blocks.last_mut()) {
        b.entries = vec![crate::model::Entry::User("How does a webhook delivery get retried?".into(), None), crate::model::Entry::Agent(answer, None)];
    }
}

/// A finished answer that holds a view.
fn session_view(s: &mut State, answer: &str) {
    session_answer(s, crate::view::fixtures::QUESTION, answer);
}

fn session_answer(s: &mut State, question: &str, answer: &str) {
    base(s);
    open(s, "succeeded", false);
    if let Some(b) = s.sessions.open.as_mut().and_then(|o| o.transcript.blocks.last_mut()) {
        b.entries = vec![crate::model::Entry::User(question.into(), None), crate::model::Entry::Agent(answer.into(), None)];
    }
}

fn base(s: &mut State) {
    crate::fixtures::board(s);
    s.screen = Screen::Sessions;
    s.sessions.project = s.project.clone();
    s.sessions.list = List::Ready(sessions());
    s.sessions.archived_count = Some(3);
}

fn archived() -> Vec<ProjectSession> {
    vec![
        session("webhooks", "Retry failed webhook deliveries", "succeeded", "Software Engineer", 3 * 86_400, 2, Some(1.84)),
        session("webhook-docs", "Document the webhook payloads", "succeeded", "Product Manager", 12 * 86_400, 1, Some(0.22)),
        session("copy", "Rename stage gate copy", "cancelled", "Software Engineer", 20 * 86_400, 1, Some(0.12)),
    ]
}

/// The Archived view with `query` typed, its rows filtered as the server filters titles.
fn archive_view(s: &mut State, query: &str) {
    base(s);
    let q = query.to_lowercase();
    let rows = archived().into_iter().filter(|r| r.title.to_lowercase().contains(&q)).collect();
    let mut edit = rune::TextEdit::new(query);
    edit.focused = true;
    s.sessions.archive = Some(Archive { query: edit, list: List::Ready(rows), asked: 1 });
}

/// The finished session picked up a day later: its first run said yesterday, the follow up today.
fn over_two_days(s: &mut State) {
    base(s);
    open(s, "succeeded", false);
    let now = super::now_unix();
    let Some(o) = s.sessions.open.as_mut() else { return };
    for (i, b) in o.transcript.blocks.iter_mut().enumerate() {
        let start = if i == 0 { now - 22 * 3600 } else { now - 40 * 60 };
        let mut n = 0;
        for e in &mut b.entries {
            if let crate::model::Entry::User(_, at) | crate::model::Entry::Agent(_, at) = e {
                *at = Some(start + n * 90);
                n += 1;
            }
        }
    }
}

/// The finished session with `text` in its composer and the saved agents read.
fn agent_typed(s: &mut State, text: &str) {
    base(s);
    open(s, "succeeded", false);
    outside_pipeline(s);
    crate::agent_command::scenes::agents(s);
    if let Some(o) = s.sessions.open.as_mut() {
        o.composer = crate::agent_command::scenes::typed(text);
    }
}

pub const SCENES: &[Scene] = &[
    ("sessions/days", over_two_days),
    ("sessions/archived-footer", base),
    ("sessions/agent-menu", |s| agent_typed(s, "/agent-")),
    ("sessions/agent-menu-typed", |s| agent_typed(s, "/agent-re")),
    ("sessions/agent-switch", |s| agent_typed(s, "/agent-reviewer Review the retry change before I merge it.")),
    ("sessions/agent-same-harness", |s| agent_typed(s, "/agent-release-notes Draft the notes for this change.")),
    ("sessions/agent-switch-quiet", |s| {
        agent_typed(s, "/agent-reviewer Review the retry change before I merge it.");
        s.settings.agent_switch_quiet = true;
    }),
    ("sessions/agent-new", |s| {
        base(s);
        crate::agent_command::scenes::agents(s);
        let mut c = Compose::new(None);
        c.prompt = crate::agent_command::scenes::typed("/agent-ui-designer Tighten the spacing on the settings page.");
        s.sessions.compose = Some(c);
    }),
    ("sessions/archived-footer-empty", |s| {
        base(s);
        s.sessions.list = List::Ready(Vec::new());
        s.sessions.compose = Some(Compose::new(None));
    }),
    ("sessions/archive-header", |s| {
        base(s);
        open(s, "succeeded", false);
        outside_pipeline(s);
    }),
    ("sessions/archived", |s| archive_view(s, "")),
    ("sessions/archived-search", |s| archive_view(s, "webhook")),
    ("sessions/archived-search-empty", |s| archive_view(s, "billing")),
    ("sessions/archived-open", |s| {
        archive_view(s, "webhook");
        open(s, "succeeded", false);
        outside_pipeline(s);
        if let Some(d) = s.sessions.open.as_mut().and_then(|o| o.detail.as_mut()) {
            d.feature.archived_at = Some(iso(3 * 86_400));
        }
    }),
    ("sessions", |s| {
        base(s);
        open(s, "running", true);
    }),
    ("sessions/details-hidden", |s| {
        base(s);
        open(s, "running", true);
        s.session_inspector.set_open(false);
    }),
    ("sessions/media", session_media),
    ("sessions/diagram", session_diagram),
    ("sessions/view", |s| session_view(s, crate::view::fixtures::ANSWER)),
    ("sessions/view-picked", |s| {
        use crate::view::{fixtures::ANSWER, place};
        session_view(s, ANSWER);
        let views = std::rc::Rc::make_mut(&mut s.views);
        let src = crate::view::fixtures::block(ANSWER);
        views.pick_tab(place(ANSWER, 0, src, &[1]), 1);
        views.set_open(place(ANSWER, 0, src, &[4]), true);
    }),
    ("sessions/view-code", |s| session_answer(s, crate::view::fixtures::CODE_QUESTION, crate::view::fixtures::CODE_ANSWER)),
    ("sessions/view-data", |s| session_answer(s, crate::view::fixtures::DATA_QUESTION, crate::view::fixtures::DATA_ANSWER)),
    ("sessions/view-data-hard", |s| session_answer(s, crate::view::fixtures::DATA_QUESTION, crate::view::fixtures::DATA_HARD_ANSWER)),
    ("sessions/view-state", |s| session_answer(s, crate::view::fixtures::STATE_QUESTION, crate::view::fixtures::STATE_ANSWER)),
    ("sessions/view-actions", |s| session_answer(s, crate::view::fixtures::ACT_QUESTION, crate::view::fixtures::ACT_ANSWER)),
    ("sessions/view-chosen", |s| {
        use crate::view::fixtures::{ACT_ANSWER, ACT_QUESTION};
        session_answer(s, ACT_QUESTION, ACT_ANSWER);
        if let Some(tr) = s.sessions.open.as_mut().map(|o| &mut o.transcript) {
            tr.sent.push("Make it a setting".into());
        }
    }),
    ("sessions/view-picture", |s| {
        use crate::view::fixtures::{PICTURE_ANSWER, PICTURE_QUESTION, PICTURE_SRC};
        session_answer(s, PICTURE_QUESTION, PICTURE_ANSWER);
        let feature = s.sessions.open.as_ref().map(|o| o.feature.clone()).unwrap_or_default();
        crate::media::scenes::card_image(s, &feature, PICTURE_SRC);
    }),
    ("sessions/view-file", |s| {
        session_answer(s, crate::view::fixtures::ACT_QUESTION, crate::view::fixtures::ACT_ANSWER);
        crate::reader::fixtures::file(s);
    }),
    ("sessions/view-file-long", |s| {
        session_answer(s, crate::view::fixtures::ACT_QUESTION, crate::view::fixtures::ACT_ANSWER);
        crate::reader::fixtures::long_file(s);
    }),
    ("sessions/view-file-missing", |s| {
        session_answer(s, crate::view::fixtures::ACT_QUESTION, crate::view::fixtures::ACT_ANSWER);
        crate::reader::fixtures::missing(s);
    }),
    ("sessions/view-large", |s| {
        use crate::view::fixtures::{DATA_ANSWER, DATA_QUESTION, block};
        session_answer(s, DATA_QUESTION, DATA_ANSWER);
        let view = crate::reader::LargeView { src: block(DATA_ANSWER).into(), at: crate::view::place(DATA_ANSWER, 0, block(DATA_ANSWER), &[]), feature: None, answered: None };
        crate::reader::open_view(s, view);
    }),
    ("sessions/view-refused", |s| session_view(s, &crate::view::fixtures::refused())),
    ("sessions/view-arriving", |s| {
        base(s);
        open(s, "running", true);
        if let Some(tr) = s.sessions.open.as_mut().map(|o| &mut o.transcript) {
            tr.draft = crate::view::fixtures::arriving().into();
        }
    }),
    ("sessions/media-zoom", |s| {
        session_media(s);
        s.media.zoomed = Some(crate::media::scenes::image(s, "shot", "board-header.png"));
    }),
    ("sessions/sidebar-hidden", |s| {
        base(s);
        open(s, "running", true);
        s.sidebar.set_open(false);
    }),
    ("sessions/booting", |s| {
        base(s);
        open(s, "running", true);
        if let Some(tr) = s.sessions.open.as_mut().map(|o| &mut o.transcript) {
            tr.draft.clear();
            tr.live = Some(Block {
                agent: "Software Engineer".into(),
                status: RunStatus::Running,
                continues: true,
                entries: data::entries(&[
                    AgentEvent::Message { role: MessageRole::User, text: "Cap it at twelve attempts.".into() },
                    AgentEvent::Step("Starting sandbox.".into()),
                    AgentEvent::Step("Starting agent.".into()),
                    AgentEvent::Step("Agent started.".into()),
                ]),
            });
        }
    }),
    ("sessions/attach-menu", |s| {
        base(s);
        open(s, "running", true);
        s.attach.menu = Some(crate::attach::Target::Session);
    }),
    ("sessions/attached", |s| {
        base(s);
        open(s, "running", true);
        crate::attach::fixture(s, crate::attach::Target::Session);
        if let Some(o) = s.sessions.open.as_mut() {
            o.composer = rune::TextEdit::new("Match the checkout to this screenshot and the spec.");
        }
    }),
    ("sessions/attach-refused", |s| {
        base(s);
        open(s, "running", true);
        crate::attach::fixture(s, crate::attach::Target::Session);
        s.attach.note = Some((crate::attach::Target::Session, "A message carries at most 3 files.".into()));
    }),
    ("sessions/compose-attached", |s| {
        base(s);
        let mut c = Compose::new(Some(("claude-code", "claude-sonnet-5")));
        c.prompt = rune::TextEdit::new("Where does the login flow live, and why does it redirect twice?");
        s.sessions.compose = Some(c);
        crate::attach::fixture(s, crate::attach::Target::Compose);
    }),
    ("sessions/drop", |s| {
        base(s);
        open(s, "running", true);
        s.attach.drop_over = Some(crate::attach::Target::Session);
    }),
    ("sessions/compose-drop", |s| {
        base(s);
        s.sessions.compose = Some(Compose::new(Some(("claude-code", "claude-sonnet-5"))));
        s.attach.drop_over = Some(crate::attach::Target::Compose);
    }),
    ("sessions/browser-menu", |s| {
        base(s);
        open(s, "succeeded", false);
        s.browsing.supported = true;
        s.sessions.open.as_mut().unwrap().detail.as_mut().unwrap().feature.browser = Some(bento_client::BrowserChoice::Bento);
        s.browser_menu = Some(crate::browser_use::Place::Session);
    }),
    ("sessions/browser-on", |s| {
        base(s);
        open(s, "succeeded", false);
        s.sessions.open.as_mut().unwrap().detail.as_mut().unwrap().feature.browser = Some(bento_client::BrowserChoice::Own);
    }),
    ("sessions/browser-not-connected", |s| {
        base(s);
        open(s, "succeeded", false);
        s.sessions.open.as_mut().unwrap().detail.as_mut().unwrap().feature.browser = Some(bento_client::BrowserChoice::Own);
        crate::pages::settings::apply(s, crate::pages::settings::Msg::Browser(crate::pages::settings::browser::Msg::Checked { cli: "codex".into(), setup: Ok(Default::default()) }));
    }),
    ("sessions/list", base),
    ("sessions/waiting", |s| {
        base(s);
        open(s, "running", false);
        if let Some(o) = s.sessions.open.as_mut() {
            o.turn.on_turn(bento_client::TurnState::Waiting);
            if let Some(d) = o.detail.as_mut() {
                d.runs[0].live_session = Some(true);
            }
        }
    }),
    ("sessions/finished", |s| {
        base(s);
        if let List::Ready(rows) = &mut s.sessions.list {
            rows[0] = session("webhooks", "Retry failed webhook deliveries", "succeeded", "Software Engineer", 30, 2, Some(1.84));
        }
        open(s, "succeeded", false);
    }),
    ("sessions/changes", |s| {
        base(s);
        open(s, "succeeded", false);
        if let Some(o) = s.sessions.open.as_mut() {
            o.pane = Pane::Changes;
        }
    }),
    ("sessions/compose", |s| {
        base(s);
        let mut c = Compose::new(Some(("claude-code", "claude-sonnet-5")));
        c.prompt = rune::TextEdit::new("Where does the login flow live, and why does it redirect twice?");
        s.sessions.compose = Some(c);
    }),
    ("sessions/compose-free", |s| {
        base(s);
        s.sessions.list = List::Ready(Vec::new());
        crate::fixtures::free_models(s);
        crate::pages::sessions::compose(s);
        if let Some(c) = s.sessions.compose.as_mut() {
            c.prompt = rune::TextEdit::new("Plan a weekend trip to Lisbon on a small budget.");
            c.models.step(rune_kit::ComboboxEvent::Toggle { current: Some("opencode/big-pickle") });
        }
    }),
    ("sessions/compose-models", |s| {
        base(s);
        let mut c = Compose::new(Some(("claude-code", "claude-fable-5-2")));
        c.prompt = rune::TextEdit::new("Where does the login flow live, and why does it redirect twice?");
        c.models.step(rune_kit::ComboboxEvent::Toggle { current: Some("claude-fable-5-2") });
        s.sessions.compose = Some(c);
    }),
    ("sessions/compose-codex-models", |s| {
        base(s);
        let mut c = Compose::new(Some(("codex", "gpt-6.3-astra")));
        c.prompt = rune::TextEdit::new("Where does the login flow live, and why does it redirect twice?");
        c.models.step(rune_kit::ComboboxEvent::Toggle { current: Some("gpt-6.3-astra") });
        s.sessions.compose = Some(c);
    }),
    ("sessions/empty", |s| {
        base(s);
        s.sessions.list = List::Ready(Vec::new());
        s.sessions.compose = Some(Compose::new(None));
    }),
    ("sessions/error", |s| {
        base(s);
        s.sessions.list = List::Failed("connect ECONNREFUSED 127.0.0.1:4400".into());
    }),
    ("sessions/loading", |s| {
        base(s);
        s.sessions.list = List::Loading;
    }),
    ("sessions/publish", |s| {
        base(s);
        open(s, "succeeded", false);
        outside_pipeline(s);
    }),
    ("sessions/published", |s| {
        base(s);
        open(s, "succeeded", false);
        outside_pipeline(s);
        if let Some(d) = s.sessions.open.as_mut().and_then(|o| o.detail.as_mut()) {
            d.pull_requests = serde_json::from_value(json!([{"name": "bento", "number": 418, "url": "https://github.com/acme/bento/pull/418"}])).unwrap();
        }
    }),
    ("sessions/closed-pull-request", |s| {
        base(s);
        open(s, "succeeded", false);
        outside_pipeline(s);
        if let Some(o) = s.sessions.open.as_mut() {
            if let Some(d) = o.detail.as_mut() {
                d.pull_requests = serde_json::from_value(json!([{"name": "bento", "number": 418, "url": "https://github.com/acme/bento/pull/418"}])).unwrap();
            }
            o.pull_states = serde_json::from_value(json!([{"number": 418, "url": "https://github.com/acme/bento/pull/418", "state": "closed"}])).unwrap();
        }
    }),
    ("sessions/mixed-pull-requests", |s| {
        base(s);
        open(s, "succeeded", false);
        outside_pipeline(s);
        if let Some(o) = s.sessions.open.as_mut() {
            if let Some(d) = o.detail.as_mut() {
                d.pull_requests = serde_json::from_value(json!([
                    {"name": "bento", "number": 418, "url": "https://github.com/acme/bento/pull/418"},
                    {"name": "docs", "number": 418, "url": "https://github.com/acme/docs/pull/418"}
                ])).unwrap();
            }
            o.pull_states = serde_json::from_value(json!([
                {"number": 418, "url": "https://github.com/acme/bento/pull/418", "state": "merged"},
                {"number": 418, "url": "https://github.com/acme/docs/pull/418", "state": "open"}
            ])).unwrap();
        }
    }),
    ("sessions/publish-no-github", |s| {
        base(s);
        open(s, "succeeded", false);
        outside_pipeline(s);
        if let Some(o) = s.sessions.open.as_mut() {
            o.can_publish = Some(false);
        }
    }),
    ("sessions/deleted", |s| {
        base(s);
        let mut o = Open::new("gone");
        o.deleted = true;
        s.sessions.open = Some(o);
    }),
];
