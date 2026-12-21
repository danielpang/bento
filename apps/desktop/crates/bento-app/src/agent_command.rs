//! `/agent-<name>` in a conversation's composer. In Sessions the named agent
//! answers from that message on; in a workstream the message becomes a new
//! thread on it. Typing `/` offers the saved agents, narrowed as the name is
//! typed.

use bento_client::AgentProfile;
use rune::{Align, El, Key, KeyEvent, Side, TextEdit, Tx, col, row};
use rune_kit::{Checkbox, Kit, PopupItem, PopupList};

use crate::data::data_dir;
use crate::pages::settings::Load;
use crate::pages::sessions::view::harness_name;
use crate::state::State;
use crate::theme::{Tokens, label};

pub const PREFIX: &str = "/agent-";

/// The suggestions under one composer.
#[derive(Default)]
pub struct Menu {
    pub active: usize,
    /// The text Escape closed the menu on; it stays closed until the text changes.
    pub closed_on: Option<String>,
}

/// How an agent is typed: its name lowercased, every run of other characters one hyphen.
pub fn slug(name: &str) -> String {
    let mut out = String::new();
    for c in name.trim().chars().flat_map(char::to_lowercase) {
        if c.is_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_end_matches('-').to_owned()
}

/// A session makes a skill-less agent named for its tool and model; those are not offered.
fn made_for_a_session(p: &AgentProfile) -> bool {
    p.skill.as_deref().is_none_or(|x| x.trim().is_empty()) && p.name.ends_with(&format!("({})", p.model))
}

/// The agents the menu offers, by name.
pub fn offered(profiles: &[AgentProfile]) -> Vec<&AgentProfile> {
    let mut all: Vec<&AgentProfile> = profiles.iter().filter(|p| !made_for_a_session(p) && !slug(&p.name).is_empty()).collect();
    all.sort_by_key(|p| p.name.to_lowercase());
    all
}

/// The name being typed after the prefix: "" from the first `/`, None once a
/// space ends the command or the text is not one.
pub fn typing(text: &str) -> Option<&str> {
    if text.is_empty() || text.contains(char::is_whitespace) {
        return None;
    }
    if let Some(name) = text.strip_prefix(PREFIX) {
        return Some(name);
    }
    PREFIX.starts_with(text).then_some("")
}

/// The offered agents for what is typed: names that start with it, then names that hold it.
pub fn matches<'a>(profiles: &'a [AgentProfile], query: &str) -> Vec<&'a AgentProfile> {
    let q = query.to_lowercase();
    let all = offered(profiles);
    let (mut first, mut rest) = (Vec::new(), Vec::new());
    for p in all {
        let s = slug(&p.name);
        if s.starts_with(&q) {
            first.push(p);
        } else if s.contains(&q) || p.name.to_lowercase().contains(&q) {
            rest.push(p);
        }
    }
    first.extend(rest);
    first
}

/// What a message names.
#[derive(Debug)]
pub enum Named<'a> {
    /// No command: the conversation's own agent answers.
    Nobody,
    /// The agent, and the message after the command.
    Agent(&'a AgentProfile, &'a str),
    /// A command naming no saved agent.
    Unknown(&'a str),
}

pub fn named<'a>(text: &'a str, profiles: &'a [AgentProfile]) -> Named<'a> {
    let Some(after) = text.trim_start().strip_prefix(PREFIX) else { return Named::Nobody };
    let end = after.find(char::is_whitespace).unwrap_or(after.len());
    let (name, rest) = after.split_at(end);
    let wanted = name.to_lowercase();
    match profiles.iter().find(|p| slug(&p.name) == wanted) {
        Some(p) => Named::Agent(p, rest.trim()),
        None => Named::Unknown(name),
    }
}

/// The agent a composer's text names, if any.
pub fn agent_in<'a>(text: &'a str, profiles: &'a [AgentProfile]) -> Option<&'a AgentProfile> {
    match named(text, profiles) {
        Named::Agent(p, _) => Some(p),
        _ => None,
    }
}

/// Why a message that names an agent cannot go, said before anything is sent.
pub fn refusal(text: &str, profiles: &[AgentProfile], has_files: bool) -> Option<String> {
    match named(text, profiles) {
        Named::Nobody => None,
        Named::Unknown(name) if name.is_empty() => Some("Type the agent's name after /agent-, or pick one from the list.".into()),
        Named::Unknown(name) => Some(format!("You have no agent called {PREFIX}{name}. Type / to see your agents.")),
        Named::Agent(p, rest) if rest.is_empty() && !has_files => Some(format!("What should {} work on? Write it after {PREFIX}{}.", p.name, slug(&p.name))),
        Named::Agent(..) => None,
    }
}

/// The saved agents, read once a composer that offers them opens.
pub fn profiles(s: &State) -> &[AgentProfile] {
    match &s.settings.agents.profiles {
        Load::Ready(all) => all,
        _ => &[],
    }
}

fn read(s: &State) -> bool {
    matches!(s.settings.agents.profiles, Load::Ready(_))
}

pub fn load(s: &mut State) {
    if !read(s) {
        crate::pages::settings::agents::reload_profiles(s);
    }
}

/// A new harness cannot read the conversation's session, and a new model on a
/// harness that cannot switch is started fresh: the conversation is compacted and moved.
pub fn moves(from: (&str, &str), to: &AgentProfile) -> bool {
    from.0 != to.cli || !resumes_on_model(&to.cli, from.1, &to.model)
}

/// The server's `resumesOnModel`: a harness that names the model on resume, at the same provider.
pub fn resumes_on_model(cli: &str, from: &str, to: &str) -> bool {
    fn provider(m: &str) -> &str {
        m.split_once('/').map_or("", |(p, _)| p)
    }
    from == to || (matches!(cli, "claude-code" | "codex" | "opencode" | "pi") && provider(from) == provider(to))
}

fn quiet_file() -> std::path::PathBuf {
    data_dir().join("mac-app").join("agent-switch-quiet")
}

pub fn load_quiet(s: &mut State) {
    s.settings.agent_switch_quiet = quiet_file().exists();
}

fn set_quiet(s: &mut State, on: bool) {
    s.settings.agent_switch_quiet = on;
    let path = quiet_file();
    let result = if on {
        path.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&path, ""))
    } else {
        std::fs::remove_file(&path).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) })
    };
    if let Err(e) = result {
        s.toast(e.to_string());
    }
}

/// Where one composer keeps its text and its menu.
#[derive(Clone, Copy)]
pub struct Field {
    pub edit: fn(&mut State) -> &mut TextEdit,
    pub menu: fn(&mut State) -> &mut Menu,
}

fn open_on(text: &str, menu: &Menu) -> bool {
    typing(text).is_some() && menu.closed_on.as_deref() != Some(text)
}

fn choose(s: &mut State, f: Field, name: &str) {
    let mut edit = TextEdit::new(format!("{PREFIX}{} ", slug(name)));
    edit.focused = true;
    *(f.edit)(s) = edit;
    *(f.menu)(s) = Menu::default();
}

/// The composer's keys while the menu shows: arrows move, Tab and Return
/// complete, Escape closes. False leaves the key to the field.
pub fn on_key(s: &mut State, f: Field, ev: &KeyEvent) -> bool {
    let text = (f.edit)(s).text.clone();
    if !open_on(&text, (f.menu)(s)) {
        return false;
    }
    let found: Vec<String> = matches(profiles(s), typing(&text).unwrap_or("")).iter().map(|p| p.name.clone()).collect();
    let menu = (f.menu)(s);
    let n = found.len();
    match ev.key {
        Key::Escape => menu.closed_on = Some(text),
        Key::Down if n > 0 => menu.active = (menu.active + 1) % n,
        Key::Up if n > 0 => menu.active = (menu.active + n - 1) % n,
        Key::Tab | Key::Enter if n > 0 && !ev.mods.shift => {
            let name = found[menu.active.min(n - 1)].clone();
            choose(s, f, &name);
        }
        _ => return false,
    }
    true
}

/// Every edit starts the highlight over at the first match.
pub fn edited(s: &mut State, f: Field) {
    (f.menu)(s).active = 0;
}

/// The menu above the composer keyed `anchor`, while a command is being typed.
pub fn popup(s: &State, key: &str, anchor: &str, text: &str, menu: &Menu, f: Field, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    if !open_on(text, menu) {
        return;
    }
    let all = profiles(s);
    let found = matches(all, typing(text).unwrap_or(""));
    let items: Vec<PopupItem> = found
        .iter()
        .map(|p| {
            let mark = match crate::agent_marks::mark(&p.cli) {
                Some(m) => rune::icon(m, 14.0).color(t.dim),
                None => label(crate::agent_marks::letters(&p.cli), 10.0, 650.0, t.dim),
            };
            let command = label(format!("{PREFIX}{}", slug(&p.name)), 11.5, 450.0, t.faint);
            PopupItem::new(p.name.clone(), p.name.clone())
                .description(p.model.clone())
                .leading(row().w(18.0).center().child(mark))
                .trailing(command)
        })
        .collect();
    let empty = if !read(s) {
        "Loading your agents."
    } else if offered(all).is_empty() {
        "No saved agents yet. Add one in Settings, Agents."
    } else {
        "No agent has that name."
    };
    PopupList::new(key.to_owned(), anchor.to_owned())
        .anchored(anchor.to_owned(), Side::Top, Align::Start, 6.0)
        .label("Agents")
        .width(440.0)
        .max_height(264.0)
        .padding(5.0)
        .items(items)
        .active((!found.is_empty()).then_some(menu.active.min(found.len().saturating_sub(1))))
        .empty_message(empty)
        .on_active(move |s: &mut State, i| (f.menu)(s).active = i)
        .on_choose(move |s: &mut State, name: &str, _: &mut Tx| choose(s, f, name))
        .on_close(move |s: &mut State| {
            let text = (f.edit)(s).text.clone();
            (f.menu)(s).closed_on = Some(text);
        })
        .build(k, layer);
}

/// Under the composer, in place of the conversation's agent: who the named one is, and what it does here.
pub fn line(p: &AgentProfile, what: &'static str, t: &Tokens) -> El {
    let mark = match crate::agent_marks::mark(&p.cli) {
        Some(m) => rune::icon(m, 12.0).color(t.brand),
        None => label(crate::agent_marks::letters(&p.cli), 9.5, 650.0, t.brand),
    };
    row()
        .key("agent-command-line")
        .shrink()
        .min_w(0.0)
        .gap(6.0)
        .center_y()
        .child(label(what, 11.5, 400.0, t.faint))
        .child(mark)
        .child(label(p.name.clone(), 11.5, 600.0, t.text))
        .child(label(format!("{} · {}", harness_name(&p.cli), p.model), 11.5, 400.0, t.faint).truncate().shrink().min_w(0.0))
}

/// Above the composer when the named agent runs on another harness or model:
/// the conversation is compacted and moved, which a person can stop being told.
pub fn notice(s: &State, from: Option<(&str, &str)>, to: &AgentProfile, t: &Tokens, k: &Kit) -> Option<El> {
    let from = from?;
    if s.settings.agent_switch_quiet || !moves(from, to) {
        return None;
    }
    let what = if from.0 != to.cli {
        format!(
            "{} runs on {} with {}, which cannot continue this {} session. Sending starts it on a compacted copy of the conversation, and it answers from then on.",
            to.name,
            harness_name(&to.cli),
            to.model,
            harness_name(from.0)
        )
    } else {
        format!(
            "{} runs on {} instead of {}. Sending starts a new session on a compacted copy of the conversation, and {} answers from then on.",
            to.name, to.model, from.1, to.name
        )
    };
    let quiet = Checkbox::new(false)
        .label("Don't show this again")
        .on_toggle(|s: &mut State| set_quiet(s, true))
        .build(k)
        .key("agent-switch-quiet");
    Some(
        col()
            .key("agent-switch-notice")
            .w_full()
            .gap(8.0)
            .padding(12.0)
            .radius(10.0)
            .fill(t.panel)
            .border(1.0, t.line)
            .child(
                row()
                    .w_full()
                    .gap(8.0)
                    .child(rune::icon(&crate::icons::SWITCH, 14.0).color(t.brand))
                    .child(
                        col()
                            .grow(1.0)
                            .shrink()
                            .min_w(0.0)
                            .gap(3.0)
                            .child(label("This moves the conversation", 12.5, 600.0, t.text))
                            .child(label(what, 12.0, 400.0, t.dim).wrap()),
                    ),
            )
            .child(row().pl(18.0).child(quiet)),
    )
}

/// Saved agents for the scenes, with the composer's text typed and focused.
pub mod scenes {
    use super::*;

    pub fn agents(s: &mut State) {
        let profiles = serde_json::from_value(serde_json::json!([
            {"id": "engineer", "name": "Software Engineer", "cli": "claude-code", "model": "claude-sonnet-5", "skill": "Ship small, tested changes."},
            {"id": "reviewer", "name": "Reviewer", "cli": "codex", "model": "gpt-5-codex", "skill": "Review the diff. List what blocks a merge, then what can wait."},
            {"id": "release", "name": "Release Notes", "cli": "claude-code", "model": "claude-haiku-5", "skill": "Write release notes from the merged pull requests."},
            {"id": "designer", "name": "UI Designer", "cli": "opencode", "model": "anthropic/claude-opus-5", "skill": "Hold every screen to the design system."},
            {"id": "researcher", "name": "Researcher", "cli": "pi", "model": "anthropic/claude-sonnet-5", "skill": "Read widely, cite what you read."},
            {"id": "bare", "name": "Claude Code (claude-sonnet-5)", "cli": "claude-code", "model": "claude-sonnet-5"},
        ]))
        .unwrap();
        s.settings.agents.profiles = Load::Ready(profiles);
    }

    pub fn typed(text: &str) -> TextEdit {
        let mut edit = TextEdit::new(text);
        edit.focused = true;
        edit
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agents() -> Vec<AgentProfile> {
        serde_json::from_value(serde_json::json!([
            {"id": "1", "name": "Reviewer", "cli": "codex", "model": "gpt-5-codex", "skill": "Review the diff."},
            {"id": "2", "name": "Release Notes", "cli": "claude-code", "model": "claude-sonnet-5", "skill": "Write release notes."},
            {"id": "3", "name": "Claude Code (claude-sonnet-5)", "cli": "claude-code", "model": "claude-sonnet-5"},
            {"id": "4", "name": "Quick fixer", "cli": "pi", "model": "anthropic/claude-haiku-5"},
        ]))
        .unwrap()
    }

    fn names(found: Vec<&AgentProfile>) -> Vec<&str> {
        found.into_iter().map(|p| p.name.as_str()).collect()
    }

    #[test]
    fn a_name_is_typed_lowercase_with_hyphens() {
        assert_eq!(slug("Release Notes"), "release-notes");
        assert_eq!(slug("  QA / E2E bot! "), "qa-e2e-bot");
    }

    #[test]
    fn the_menu_opens_from_the_first_slash_and_closes_at_a_space() {
        assert_eq!(typing("/"), Some(""));
        assert_eq!(typing("/age"), Some(""));
        assert_eq!(typing("/agent-rev"), Some("rev"));
        assert_eq!(typing("/agent-reviewer fix"), None);
        assert_eq!(typing("/review"), None);
        assert_eq!(typing("hello"), None);
    }

    #[test]
    fn offers_saved_agents_by_prefix_then_by_contained_name() {
        let all = agents();
        assert_eq!(names(matches(&all, "")), ["Quick fixer", "Release Notes", "Reviewer"]);
        assert_eq!(names(matches(&all, "re")), ["Release Notes", "Reviewer"]);
        assert_eq!(names(matches(&all, "fix")), ["Quick fixer"]);
    }

    #[test]
    fn reads_the_agent_and_the_message_after_it() {
        let all = agents();
        assert!(matches!(named("/agent-reviewer look at the diff", &all), Named::Agent(p, "look at the diff") if p.id == "1"));
        assert!(matches!(named("/agent-Release-Notes", &all), Named::Agent(p, "") if p.id == "2"));
        assert!(matches!(named("/agent-nobody hi", &all), Named::Unknown("nobody")));
        assert!(matches!(named("just a message", &all), Named::Nobody));
        assert!(refusal("/agent-reviewer", &all, false).is_some());
        assert!(refusal("/agent-reviewer", &all, true).is_none());
        assert!(refusal("/agent-x hi", &all, false).unwrap().contains("/agent-x"));
    }

    #[test]
    fn another_harness_or_model_moves_the_conversation() {
        let all = agents();
        assert!(moves(("claude-code", "claude-sonnet-5"), &all[0]));
        assert!(!moves(("claude-code", "claude-sonnet-5"), &all[1]));
        // The same harness resumes onto another model, where it can.
        assert!(!moves(("claude-code", "claude-opus-5"), &all[1]));
        assert!(moves(("claude-code", "claude-sonnet-5"), &all[3]));
        let cursor: AgentProfile = serde_json::from_value(serde_json::json!({"id": "5", "name": "C", "cli": "cursor", "model": "b"})).unwrap();
        assert!(moves(("cursor", "a"), &cursor));
        assert!(moves(("pi", "openai/gpt-5.5"), &all[3]));
        assert!(!moves(("pi", "anthropic/claude-opus-5"), &all[3]));
    }
}
