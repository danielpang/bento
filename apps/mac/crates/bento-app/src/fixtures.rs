//! Fixture state for headless scenes. Nothing here reaches a server.

use bento_client::{AgentEvent, MessageRole, RunStatus, ToolPhase};

use crate::data;
use crate::model::{AUTO_RULE, Card, Lane, LaneKind, NO_AGENT, REVIEW_RULE, Status};
use crate::state::{Block, NewCard, Phase, ProjectRow, State, Transcript};

fn card(id: &str, title: &str, note: &str, agent: &str, status: Status) -> Card {
    let run_status = match status {
        Status::Running => Some(RunStatus::Running),
        Status::Gated | Status::Succeeded => Some(RunStatus::Succeeded),
        Status::Failed => Some(RunStatus::Failed),
        Status::Idle => None,
    };
    Card {
        id: id.into(),
        title: title.into(),
        description: String::new(),
        note: note.into(),
        agent: agent.into(),
        status,
        run_id: run_status.map(|_| format!("run-{id}")),
        run_status,
        pr: None,
        stageless: false,
    }
}

fn stage(id: &str, name: &str, manual: bool, agent: Option<&str>, cards: Vec<Card>) -> Lane {
    Lane {
        kind: LaneKind::Stage(id.into()),
        name: name.into(),
        rule: if manual { REVIEW_RULE } else { AUTO_RULE }.into(),
        agent: agent.unwrap_or(NO_AGENT).into(),
        agent_profile_id: agent.map(|_| format!("agent-{id}")),
        cards,
    }
}

/// The models the server's catalog lists, as the app loads them once it connects.
pub fn model_catalog(s: &mut State) {
    s.settings.agents.catalog = crate::pages::settings::Load::Ready(
        serde_json::from_value(serde_json::json!([
            {"id": "anthropic", "name": "Anthropic", "models": [
                {"id": "claude-sonnet-5", "name": "Claude Sonnet 5"}, {"id": "claude-opus-5", "name": "Claude Opus 5"}, {"id": "claude-haiku-5", "name": "Claude Haiku 5"}]},
            {"id": "openai", "name": "OpenAI", "models": [{"id": "gpt-5-codex", "name": "GPT-5 Codex"}, {"id": "gpt-5.4", "name": "GPT-5.4"}]},
            {"id": "openrouter", "name": "OpenRouter", "models": [{"id": "z-ai/glm-4.6", "name": "GLM 4.6"}]},
            {"id": "ollama", "name": "Ollama", "models": [{"id": "glm-5.1", "name": "GLM 5.1"}]},
        ]))
        .expect("the fixture catalog"),
    );
}

/// What a local server answers once it has asked Claude Code and Codex for their models.
pub fn listed_models(s: &mut State) {
    let list = |v: serde_json::Value| serde_json::from_value(v).expect("the fixture list");
    s.settings.agents.listed.insert(
        "claude-code".into(),
        list(serde_json::json!([
            {"id": "anthropic", "name": "Anthropic", "models": [
                {"id": "claude-fable-5-2", "name": "Claude Fable 5.2"}, {"id": "claude-opus-5-5", "name": "Claude Opus 5.5"},
                {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5"}, {"id": "claude-haiku-5-5", "name": "Claude Haiku 5.5"},
                {"id": "claude-fable-5-1", "name": "Claude Fable 5.1"}, {"id": "claude-sonnet-5", "name": "Claude Sonnet 5"}]},
            {"id": "openrouter", "name": "OpenRouter", "models": [{"id": "z-ai/glm-4.6", "name": "GLM 4.6"}]},
            {"id": "ollama", "name": "Ollama", "models": [{"id": "glm-5.1", "name": "GLM 5.1"}]},
        ])),
    );
    s.settings.agents.listed.insert(
        "codex".into(),
        list(serde_json::json!([
            {"id": "openai", "name": "OpenAI", "models": [
                {"id": "gpt-6.3-astra", "name": "GPT-6.3 Astra"}, {"id": "gpt-6.2-sol", "name": "GPT-6.2 Sol"}, {"id": "gpt-6.2-astra", "name": "GPT-6.2 Astra"}]},
            {"id": "openrouter", "name": "OpenRouter", "models": [{"id": "z-ai/glm-4.6", "name": "GLM 4.6"}]},
        ])),
    );
}

/// The board with the sidebar hidden: its pages and live cards as a rail of icons.
pub fn sidebar_hidden(s: &mut State) {
    board(s);
    s.sidebar.set_open(false);
}

/// The hidden sidebar with its live cards turned on in Settings, Appearance.
pub fn sidebar_hidden_live(s: &mut State) {
    sidebar_hidden(s);
    s.settings.rail_live = true;
}

pub fn board(s: &mut State) {
    s.phase = Phase::Ready;
    s.loaded = true;
    s.projects = vec![ProjectRow { id: "bento".into(), name: "bento".into() }, ProjectRow { id: "site".into(), name: "usebento.ai".into() }];
    s.project = Some("bento".into());
    model_catalog(s);
    listed_models(s);
    let other = |id, name| Lane { kind: id, name, rule: String::new(), agent: String::new(), agent_profile_id: None, cards: Vec::new() };
    let mut backlog = other(LaneKind::Backlog, "Backlog".into());
    backlog.cards = vec![card("image", "Audit sandbox image size", "", "", Status::Idle)];
    let mut completed = other(LaneKind::Completed, "Completed".into());
    completed.cards = vec![card("copy", "Rename stage gate copy", "Pull request created", "", Status::Succeeded)];
    s.lanes = vec![
        backlog,
        stage(
            "investigation",
            "Product investigation",
            true,
            Some("Product Manager"),
            vec![card("contributing", "Add a CONTRIBUTING guide", "Write-up ready. Two open questions.", "", Status::Gated)],
        ),
        stage(
            "implementation",
            "Implementation",
            false,
            Some("Software Engineer"),
            vec![
                card("webhooks", "Retry failed webhook deliveries", "Editing webhook/sender.ts", "Software Engineer", Status::Running),
                card("launcher", "Dark blue theme for the launcher", "Reading launcher/styles.css", "Software Engineer", Status::Running),
            ],
        ),
        stage(
            "review",
            "Code review",
            true,
            None,
            vec![card("events", "Paginate run events", "Checks failed on the pull request.", "", Status::Failed)],
        ),
        completed,
    ];
    s.selected = Some("webhooks".into());
    let msg = |role, text: &str| AgentEvent::Message { role, text: text.into() };
    let tool = |name: &str| AgentEvent::Tool { name: name.into(), phase: ToolPhase::Start, detail: None, raw: None };
    s.transcript = Transcript {
        feature: "webhooks".into(),
        blocks: vec![Block {
            agent: "Software Engineer".into(),
            status: RunStatus::Succeeded,
            continues: false,
            entries: data::entries(&[
                msg(MessageRole::User, "Retry deliveries that fail with a 5xx, with backoff, at most five times."),
                tool("Read"),
                tool("Read"),
                tool("Grep"),
                msg(MessageRole::Assistant, "The sender gives up after the first failure. I will add a retry loop in `webhook/sender.ts` with exponential backoff, capped at **five** attempts."),
            ]),
        }],
        live: Some(Block {
            agent: "Software Engineer".into(),
            status: RunStatus::Running,
            continues: false,
            entries: data::entries(&[tool("Edit"), tool("Bash")]),
        }),
        draft: "Running the webhook tests now".into(),
        ..Transcript::default()
    };
}

pub fn no_inspector(s: &mut State) {
    board(s);
    s.inspector = rune_kit::shell::PaneState::new(400.0).range(320.0, 560.0).collapsed();
}

pub fn boot(s: &mut State) {
    s.phase = Phase::Booting("Starting the local database.".into());
}

pub fn boot_failed(s: &mut State) {
    s.phase = Phase::Failed("BENTO_SANDBOX_DRIVER must be \"local-process\" or \"docker\", not \"sprite\".".into());
}

pub fn empty(s: &mut State) {
    s.phase = Phase::Ready;
}

pub fn new_card(s: &mut State) {
    board(s);
    s.new_card = Some(NewCard::new());
}

pub fn new_card_typed(s: &mut State) {
    board(s);
    let mut form = NewCard::new();
    form.message = rune::TextEdit::new(
        "Add a rate limit to the public API\nLimit each API key to 100 requests a minute on the public routes. Return 429 with a Retry-After header. Leave the webhooks alone.",
    );
    s.new_card = Some(form);
}

pub fn gated(s: &mut State) {
    board(s);
    s.selected = Some("contributing".into());
    s.transcript = Transcript { feature: "contributing".into(), ..Transcript::default() };
    s.toast("feature is not in a stage");
}

/// The new card chat starting pi on a computer that does not have it: said before sending.
pub fn new_card_missing_tool(s: &mut State) {
    new_card(s);
    s.card.start_now.on = true;
    s.card.start_now.cli = "pi";
    s.card.start_now.model = rune::TextEdit::new("anthropic/claude-sonnet-5");
    s.settings.agents.tools = crate::pages::settings::Load::Ready(
        serde_json::from_value(serde_json::json!([
            {"cli": "claude-code", "label": "Claude Code", "installed": true},
            {"cli": "pi", "label": "pi", "installed": false, "installUrl": "https://pi.dev", "installCommand": "npm install -g @earendil-works/pi-coding-agent"},
        ]))
        .expect("tools"),
    );
}

/// The board with a notice too long for one line, which the toast shows whole.
pub fn toast_long(s: &mut State) {
    board(s);
    s.toast("Could not start the agent: git refused the checkout of /Users/ada/code/bento/.bento/worktrees/add-rate-limit because the branch is already checked out in another worktree. Remove that worktree, or pick another branch.");
}

/// The board with an update downloaded and waiting for a restart.
pub fn update_ready(s: &mut State) {
    board(s);
    s.updates = crate::updates::Updates::new(None);
    s.updates.apply(crate::updates::Event::Ready("0.4.0".into()));
}

/// The board with an update Sparkle has not downloaded (it needs a password to install).
pub fn update_available(s: &mut State) {
    board(s);
    s.updates = crate::updates::Updates::new(None);
    s.updates.apply(crate::updates::Event::Available("0.4.0".into()));
}

/// The board after Restart, while Sparkle quits Bento to install.
pub fn update_installing(s: &mut State) {
    update_ready(s);
    s.updates.restart();
    s.toast("Copied the branch name.");
}
