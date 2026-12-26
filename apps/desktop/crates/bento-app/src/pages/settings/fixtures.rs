//! Fixture state for the Settings scenes. Nothing here reaches a server or a file.

use rune::TextEdit;
use serde_json::json;

use super::agent_form;
use super::connections::Login;
use super::local::Options;
use super::projects::{Remove, StageDraft};
use super::{Load, Mode, Section, theme_editor};
use crate::state::{Screen, State};

macro_rules! from {
    ($v:expr) => {
        serde_json::from_value($v).expect("fixture shape")
    };
}

pub(super) fn base(s: &mut State, section: Section) {
    crate::fixtures::board(s);
    s.screen = Screen::Settings;
    let p = &mut s.settings;
    p.section = section;
    p.agents.profiles = Load::Ready(from!(json!([
        {"id": "pm", "name": "Product Manager", "cli": "claude-code", "model": "claude-opus-4-1"},
        {"id": "se", "name": "Software Engineer", "cli": "codex", "model": "gpt-5-codex"},
        {"id": "judge", "name": "Reviewer", "cli": "pi", "model": "anthropic/claude-sonnet-4-5", "skill": "Review the diff against the card. Your write-up must list what blocks a merge, then what can wait."},
    ])));
    p.agents.catalog = Load::Ready(from!(json!([
        {"id": "anthropic", "name": "Anthropic", "models": [
            {"id": "claude-sonnet-5", "name": "Claude Sonnet 5"}, {"id": "claude-opus-5", "name": "Claude Opus 5"}, {"id": "claude-sonnet-4-5", "name": "Claude Sonnet 4.5"}]},
        {"id": "openai", "name": "OpenAI", "models": [{"id": "gpt-5-codex", "name": "GPT-5 Codex"}, {"id": "gpt-5.4", "name": "GPT-5.4"}]},
        {"id": "google", "name": "Google", "models": [{"id": "gemini-3.1-pro", "name": "Gemini 3.1 Pro"}]},
        {"id": "openrouter", "name": "OpenRouter", "models": [{"id": "z-ai/glm-4.6", "name": "GLM 4.6"}]},
        {"id": "opencode-go", "name": "OpenCode Go", "models": [{"id": "kimi-k3", "name": "Kimi K3"}, {"id": "glm-5.3", "name": "GLM 5.3"}, {"id": "deepseek-v4-pro", "name": "DeepSeek V4 Pro"}]},
        {"id": "ollama", "name": "Ollama", "models": [{"id": "glm-5.1", "name": "GLM 5.1"}]},
    ])));
    p.agents.tools = Load::Ready(from!(json!([
        {"cli": "claude-code", "label": "Claude Code", "installed": true},
        {"cli": "codex", "label": "Codex CLI", "installed": true},
        {"cli": "cursor", "label": "Cursor CLI", "installed": false, "installUrl": "https://cursor.com/cli", "installCommand": "curl -fsS https://cursor.com/install | bash"},
    ])));
    p.agents.connections.accounts = Load::Ready(Vec::new());
    p.agents.connections.machine = Some(from!(json!({"mode": "local", "shareAgentAuth": false, "pinnedByEnv": false, "canShareMachineLogin": true, "claude": {"loggedIn": false}})));
    // The hint is the server's mask of a fake value.
    p.agents.secrets = Load::Ready(from!(json!([{"id": "k1", "name": "ANTHROPIC_API_KEY", "hint": "••••••••0000", "scope": "user"}])));
    p.projects.list = Load::Ready(from!(json!([
        {"id": "bento", "name": "bento", "localPath": "/Users/me/projects/bento"},
        {"id": "site", "name": "usebento.ai", "localPath": "/Users/me/projects/site"},
    ])));
    p.local.running = Some(Options::DEFAULT);
    p.local.draft = Some(Options::DEFAULT);
    p.local.health = Load::Ready(from!(json!({"ok": true, "mode": "local", "driver": "local-process"})));
}

pub fn skills(s: &mut State) {
    base(s, Section::Skills);
}

pub fn agents(s: &mut State) {
    base(s, Section::Agents);
}

pub fn agent_new(s: &mut State) {
    agents(s);
    agent_form::open_new(s);
}

fn edit(s: &mut State, id: &str) {
    agents(s);
    let Load::Ready(list) = &s.settings.agents.profiles else { return };
    let p = list.iter().find(|p| p.id == id).cloned().expect("fixture agent");
    agent_form::open_edit(s, &p);
}

pub fn agent_edit(s: &mut State) {
    edit(s, "judge");
}

/// opencode on the OpenCode Go plan.
pub fn agent_opencode_go(s: &mut State) {
    agents(s);
    let p = from!(json!({"id": "go", "name": "Go builder", "cli": "opencode", "model": "opencode-go/kimi-k3"}));
    agent_form::open_edit(s, &p);
}

/// DeepSeek Harness on the OpenCode Go plan.
pub fn agent_dsh_opencode_go(s: &mut State) {
    agents(s);
    let p = from!(json!({"id": "dg", "name": "DeepSeek on Go", "cli": "dsh", "model": "opencode-go/deepseek-v4-pro"}));
    agent_form::open_edit(s, &p);
}

/// A model the catalog does not list, on a tool the sandbox lacks.
pub fn agent_typed(s: &mut State) {
    agents(s);
    let p = from!(json!({"id": "cu", "name": "Cursor agent", "cli": "cursor", "model": "composer-3-preview"}));
    agent_form::open_edit(s, &p);
}

/// The custom providers Settings, Providers would have loaded.
fn with_custom(s: &mut State) {
    agents(s);
    s.settings.providers.list = Load::Ready(from!(json!([
        {"id": "p1", "slug": "gpu-box", "name": "GPU box", "protocol": "openai", "baseUrl": "https://inference.example.com/v1",
         "models": [{"id": "qwen3-coder", "name": "Qwen3 Coder"}, {"id": "glm-5", "name": "GLM 5"}]},
        {"id": "p2", "slug": "claude-proxy", "name": "Claude proxy", "protocol": "anthropic", "baseUrl": "https://proxy.example.com",
         "models": [{"id": "claude-sonnet-5", "name": "Claude Sonnet 5"}]},
    ])));
}

pub fn agent_custom(s: &mut State) {
    with_custom(s);
    agent_form::open_new(s);
    s.settings.agents.form.as_mut().expect("open").name = TextEdit::new("Proxy implementer");
    agent_form::pick_provider(s, "claude-proxy");
}

pub fn agent_custom_edit(s: &mut State) {
    with_custom(s);
    let p = from!(json!({"id": "gb", "name": "GPU agent", "cli": "pi", "model": "gpu-box/glm-5"}));
    agent_form::open_edit(s, &p);
}

/// fx on an OpenAI compatible custom provider, which needs a preview build.
pub fn agent_custom_fx(s: &mut State) {
    with_custom(s);
    let p = from!(json!({"id": "fx", "name": "fx agent", "cli": "fx", "model": "gpu-box/qwen3-coder"}));
    agent_form::open_edit(s, &p);
}

/// The agent's custom provider was removed since: its model string stays, typed.
pub fn agent_custom_removed(s: &mut State) {
    agents(s);
    s.settings.providers.list = Load::Ready(Vec::new());
    let p = from!(json!({"id": "gb", "name": "GPU agent", "cli": "pi", "model": "gpu-box/glm-5"}));
    agent_form::open_edit(s, &p);
}

pub fn agent_refused(s: &mut State) {
    agent_new(s);
    let f = s.settings.agents.form.as_mut().expect("open");
    f.name = TextEdit::new("Implementer");
    f.error = Some("This tool cannot run Anthropic models. It reaches OpenAI, OpenRouter, Vercel AI Gateway.".into());
}

pub fn claude_login(s: &mut State) {
    agents(s);
    let c = &mut s.settings.agents.connections;
    c.accounts = Load::Ready(from!(json!([{"id": "a1", "provider": "openai-codex", "reconnectRequired": false}])));
    c.login = Some(Login::new("anthropic", from!(json!({"id": "l1", "url": "https://claude.ai/oauth/authorize", "userCode": null, "interval": 0}))));
    c.machine = Some(from!(json!({"mode": "local", "shareAgentAuth": true, "pinnedByEnv": false, "canShareMachineLogin": true,
        "claude": {"loggedIn": true, "subscriptionType": "max", "email": "me@example.com"}})));
    if let Load::Ready(list) = &mut s.settings.agents.secrets {
        list.push(from!(json!({"id": "k2", "name": "CLAUDE_CODE_OAUTH_TOKEN", "hint": "••••••••0000", "scope": "user"})));
    }
}

/// Claude connected, ChatGPT not, and the other ways to reach Claude open.
pub fn subscriptions(s: &mut State) {
    agents(s);
    let c = &mut s.settings.agents.connections;
    c.accounts = Load::Ready(from!(json!([{"id": "a1", "provider": "anthropic", "reconnectRequired": false}])));
    c.other_open = true;
}

pub fn chatgpt_login(s: &mut State) {
    agents(s);
    let c = &mut s.settings.agents.connections;
    c.login = Some(Login::new("openai-codex", from!(json!({"id": "l2", "url": "https://auth.openai.com/codex/device", "userCode": "ABCD-1234", "interval": 5}))));
}

pub fn opencode_login(s: &mut State) {
    agents(s);
    let c = &mut s.settings.agents.connections;
    c.accounts = Load::Ready(from!(json!([{"id": "a1", "provider": "anthropic", "reconnectRequired": false}])));
    c.login = Some(Login::new("opencode", from!(json!({"id": "l3", "url": "https://opencode.ai/console/device?user_code=WXYZ-9876", "userCode": "WXYZ-9876", "interval": 5}))));
}

pub fn projects(s: &mut State) {
    base(s, Section::Projects);
}

pub fn project(s: &mut State) {
    base(s, Section::Projects);
    let p = &mut s.settings.projects;
    p.open = Some("bento".into());
    let pipeline = from!(json!({"id": "pl", "name": "Default", "stages": [
        {"id": "s1", "pipelineId": "pl", "position": 0, "name": "Product investigation", "defaultAgentProfileId": "pm", "gateType": "manual", "gateCriteria": [], "createPr": false},
        {"id": "s2", "pipelineId": "pl", "position": 1, "name": "Implementation", "defaultAgentProfileId": "se", "gateType": "auto",
         "gateCriteria": [{"type": "run_succeeded"}, {"type": "command", "cmd": "pnpm test", "timeoutSec": 600}], "createPr": true},
        {"id": "s3", "pipelineId": "pl", "position": 2, "name": "Code review", "defaultAgentProfileId": null, "gateType": "manual", "gateCriteria": [], "createPr": true},
    ]}));
    let features = from!(json!([{"id": "f1", "projectId": "bento", "title": "x", "status": "active", "boardStageId": "s2"}]));
    p.pipeline = Load::Ready((pipeline, features));
}

pub fn stage(s: &mut State) {
    project(s);
    let Load::Ready((pipeline, _)) = &s.settings.projects.pipeline else { return };
    let st = pipeline.stages[1].clone();
    s.settings.projects.stage = Some(StageDraft {
        id: Some(st.id.clone()),
        title: format!("Rename {}", st.name),
        name: TextEdit::new(&st.name),
    });
}

pub fn remove_project(s: &mut State) {
    projects(s);
    s.settings.projects.remove = Some(Remove { id: "site".into(), name: "usebento.ai".into(), cards: Some(3), typed: TextEdit::new("usebento") });
}

pub fn local(s: &mut State) {
    base(s, Section::Local);
}

pub fn local_changed(s: &mut State) {
    local(s);
    s.settings.local.draft = Some(Options { sandbox: super::local::Sandbox::Sandboxed, beta: true, model_proxy: true });
}

pub fn appearance(s: &mut State) {
    base(s, Section::Appearance);
    s.settings.mode = Mode::Dark;
    s.settings.theme = "catppuccin".into();
}

pub fn appearance_light(s: &mut State) {
    base(s, Section::Appearance);
    s.settings.mode = Mode::Light;
    s.settings.theme = "gruvbox".into();
}

pub fn appearance_glass(s: &mut State) {
    appearance(s);
    crate::backdrop::fixtures::glass(s);
}

pub fn appearance_icon(s: &mut State) {
    appearance(s);
    crate::app_icon::fixtures::chosen(s, "midnight");
}

pub fn appearance_icon_light(s: &mut State) {
    appearance_light(s);
    crate::app_icon::fixtures::chosen(s, "cobalt");
}

pub fn appearance_picture(s: &mut State) {
    appearance(s);
    crate::backdrop::fixtures::picture(s);
}

/// The window under animated theme `id`, its moving background on.
pub fn animated(s: &mut State, id: &str, mode: Mode) {
    s.settings.mode = mode;
    s.settings.theme = id.into();
    s.backdrop.kind = crate::backdrop::Kind::Scene;
}

pub fn appearance_animated(s: &mut State) {
    base(s, Section::Appearance);
    animated(s, "daybreak", Mode::Dark);
}

pub fn appearance_animated_light(s: &mut State) {
    base(s, Section::Appearance);
    animated(s, "riso", Mode::Light);
}

fn customs(s: &mut State) {
    use crate::theme::custom::{Custom, set};
    let mut ember = Custom::new("custom-1".into(), "Ember".into(), crate::theme::catalog::variants("bento"));
    for (i, v) in [(0, 0x120d14), (1, 0x1a1320), (2, 0x221a2a), (3, 0x33283d), (6, 0xff5f8f), (7, 0x6fb7ff)] {
        set(&mut ember.dark, i, v);
    }
    let mut sea = Custom::new("custom-2".into(), "Deep sea".into(), crate::theme::catalog::variants("nord"));
    sea.scene = rune_fx::fill_style("waves").map(|style| crate::theme::scene::in_colors(style, &sea.dark, &sea.light));
    s.settings.custom = vec![ember, sea];
    s.settings.rotation = vec!["tide".into(), "custom-1".into()];
}

/// A theme whose file has a mistake in it, beside the ones that read.
pub fn appearance_yours(s: &mut State) {
    appearance_custom(s);
    let mut dusk = crate::theme::custom::Custom::based_on("dusk".into(), "Dusk".into(), "tokyonight");
    dusk.problem = Some("colors.dark.accent is not a color.".into());
    s.settings.custom.push(dusk);
}

pub fn appearance_custom(s: &mut State) {
    base(s, Section::Appearance);
    s.settings.mode = Mode::Dark;
    customs(s);
    s.settings.theme = "custom-1".into();
}

pub fn appearance_editor(s: &mut State) {
    appearance_custom(s);
    theme_editor::edit(s, "custom-1", true);
    if let Some(e) = s.settings.editor.as_mut() {
        e.style = 6;
        e.hsv = rune_kit::Hsv::from_hex("#ff5f8f").unwrap_or(e.hsv);
    }
    s.settings.theme_code = rune::TextEdit::new("#ff5f8f");
}

/// The editor on a theme's moving background, in style `style`.
fn editing_scene(s: &mut State, style: &str, dark: bool) {
    appearance_custom(s);
    if !dark {
        s.settings.mode = Mode::Light;
    }
    let ember = &mut s.settings.custom[0];
    ember.scene = rune_fx::fill_style(style).map(|style| crate::theme::scene::in_colors(style, &ember.dark, &ember.light));
    theme_editor::edit(s, "custom-1", dark);
    if let Some(e) = s.settings.editor.as_mut() {
        e.tab = theme_editor::Tab::Background;
        e.place.1 = 1;
    }
    theme_editor::aim(s);
}

/// A theme of the person's own with a moving background, read from a theme file as written.
pub fn own_animated(s: &mut State) {
    let file = r##"{"version":2,"name":"Aurora","base":"nord","scene":{"style":"swirl","dark":{"colors":["#041018","#0f6e5c","#7be0a8","#3a2a7a"],"speed":0.1,"scale":400}}}"##;
    s.settings.custom = crate::theme::file::read("aurora", file).into_iter().collect();
    animated(s, "aurora", Mode::Dark);
}

/// A theme of the person's own whose background is starter shader `i`, read from a theme
/// file as written.
pub fn own_shader(s: &mut State, i: usize, mode: Mode) {
    let (.., source) = crate::theme::shader::STARTERS[i];
    let file = serde_json::json!({ "version": 2, "name": "Northern lights", "base": "nord", "scene": { "kind": "shader", "source": source, "dark": { "colors": ["#3ddc97", "#5b8cff", "#b06cff", "#ffd166"] }, "light": { "colors": ["#0f9d6b", "#2f5fd0", "#7a3fd0", "#c98a00"] }, "params": [0.5, 0.5] } });
    s.settings.custom = crate::theme::file::read("northern-lights", &file.to_string()).into_iter().collect();
    animated(s, "northern-lights", mode);
}

/// The editor on a theme whose background is a shader. `source` stands in for its file.
fn editing_shader(s: &mut State, source: Option<&str>) {
    use crate::theme::shader::Shader;
    appearance_custom(s);
    let ember = &mut s.settings.custom[0];
    let starter = Shader::starter(0, &ember.dark, &ember.light);
    let mut shader = match source {
        Some(source) => Shader::new(source, starter.file.clone(), starter.dark.clone(), starter.light.clone(), starter.params.clone()),
        None => starter,
    };
    shader.unsaved = false;
    ember.shader = Some(shader);
    theme_editor::edit(s, "custom-1", true);
    if let Some(e) = s.settings.editor.as_mut() {
        e.tab = theme_editor::Tab::Background;
    }
    theme_editor::aim(s);
}

pub fn appearance_shader(s: &mut State) {
    editing_shader(s, None);
}

pub fn appearance_shader_own(s: &mut State) {
    editing_shader(s, Some("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {\n    let ring = fract(length(uv - 0.5) * 6.0 - t * 0.2);\n    return mix(bento_bg(), bento_color(0u), smoothstep(0.4, 0.5, ring) * 0.6);\n}\n"));
}

pub fn appearance_shader_broken(s: &mut State) {
    editing_shader(s, Some("fn scene(uv: vec2<f32>, t: f32) -> vec3<f32> {\n    let glow = bento_colour(0u);\n    return glow * uv.x;\n}\n"));
}

pub fn appearance_scene(s: &mut State) {
    editing_scene(s, "swirl", true);
}

pub fn appearance_scene_light(s: &mut State) {
    editing_scene(s, "mesh_gradient", false);
}

pub fn appearance_scene_dither(s: &mut State) {
    editing_scene(s, "dither", true);
}

pub fn appearance_scene_grain(s: &mut State) {
    editing_scene(s, "grain_gradient", true);
}

pub fn appearance_editor_new(s: &mut State) {
    base(s, Section::Appearance);
    s.settings.mode = Mode::Light;
    s.settings.theme = "github".into();
    theme_editor::create(s, "github", false);
    if let Some(e) = s.settings.editor.as_mut() {
        crate::theme::custom::set(&mut e.draft.light, 4, 0x8a8a8a);
        e.style = 4;
        e.hsv = rune_kit::Hsv::from_hex("#8a8a8a").unwrap_or(e.hsv);
    }
    s.settings.theme_code = rune::TextEdit::new("138, 138, 138");
}

pub fn shortcuts(s: &mut State) {
    base(s, Section::Shortcuts);
}

pub fn loading(s: &mut State) {
    base(s, Section::Agents);
    s.settings.agents.profiles = Load::Loading;
    s.settings.agents.secrets = Load::Loading;
}

pub fn failed(s: &mut State) {
    base(s, Section::Agents);
    s.settings.agents.profiles = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
    s.settings.agents.secrets = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
}

pub fn no_projects(s: &mut State) {
    base(s, Section::Projects);
    s.projects.clear();
    s.project = None;
    s.lanes.clear();
    s.settings.projects.list = Load::Ready(Vec::new());
    s.settings.agents.profiles = Load::Ready(Vec::new());
}
