//! The person's own skills: SKILL.md files their agents load by themselves.
//! One dialog writes them, opened from Settings, Skills or from `/` in a
//! composer, over whatever page is showing. A skill an agent suggested is
//! reviewed in the same dialog, from its card in the conversation.

use bento_client::{AgentEvent, MessageRole, NewSkill, Skill, SkillEdit, SkillList, SkillProposal, SkillRef, SkillSummary};
use rune::{El, ScrollSpec, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Dialog, Field as FormField, Kit, TextArea, TextInput};

use crate::agent_command::Field;
use crate::data;
use crate::icons;
use crate::metal::{self, ring};
use crate::pages::Scene;
use crate::pages::settings::{self, Load};
use crate::screens::parts::{key, primary};
use crate::state::State;
use crate::theme::{Tokens, label};

/// How the server's transcript line for a suggestion opens.
const SUGGESTED_LINE: &str = "Suggested a skill: ";
const NAME_MAX: usize = 64;
/// The tools whose skill folders the server writes to, checked against each CLI.
const TOOLS: [(&str, &str); 4] = [("claude-code", "Claude Code"), ("codex", "Codex"), ("opencode", "opencode"), ("pi", "pi")];

pub enum Msg {
    Opened(Result<Skill, String>),
    Saved(Result<Skill, String>),
    Suggested { feature: String, result: Result<Vec<SkillProposal>, String> },
    Dismissed { feature: String, id: String, result: Result<(), String> },
}

/// The composer a new skill was asked for in, and the text it held.
struct Asked {
    field: Field,
    typed: String,
}

enum Target {
    New,
    Edit(Skill),
    /// An agent's suggestion, in the conversation `feature`.
    Suggested { feature: String, proposal: SkillProposal },
}

pub struct Editor {
    target: Target,
    name: TextEdit,
    description: TextEdit,
    instructions: TextEdit,
    asked: Option<Asked>,
    busy: bool,
    error: Option<String>,
}

/// A skill's folder name: lowercase ASCII letters and digits, every run of others one hyphen.
pub fn folder(name: &str) -> String {
    let mut out = String::new();
    for c in name.chars().map(|c| c.to_ascii_lowercase()) {
        if c.is_ascii_alphanumeric() {
            out.push(c);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.truncate(NAME_MAX);
    out.trim_end_matches('-').to_owned()
}

/// The message that names a skill. Said in words, since each tool has its own command for one.
pub fn mention(name: &str) -> String {
    format!("Use the {name} skill. ")
}

/// Read again whenever a composer or Settings opens: agents and terminals change these files too.
pub fn load(s: &mut State) {
    s.conn.spawn(|c| settings::Msg::Skills(c.skills().map_err(data::err)));
}

pub fn listed(s: &State) -> &[SkillSummary] {
    match &s.settings.skills {
        Load::Ready(l) => &l.skills,
        _ => &[],
    }
}

fn blank(asked: Option<Asked>) -> Editor {
    let mut name = TextEdit::new("");
    name.focused = true;
    Editor { target: Target::New, name, description: TextEdit::new(""), instructions: TextEdit::new(""), asked, busy: false, error: None }
}

pub fn open_new(s: &mut State) {
    s.skill = Some(blank(None));
}

/// From `/` in a composer: the saved skill is named in it afterwards.
pub fn open_from(s: &mut State, field: Field) {
    let typed = (field.edit)(s).text.clone();
    s.skill = Some(blank(Some(Asked { field, typed })));
}

pub fn open_edit(s: &mut State, at: &SkillRef) {
    let at = at.clone();
    s.conn.spawn(move |c| data::Msg::Skill(Msg::Opened(c.skill(&at).map_err(data::err))));
}

fn editor(s: &mut State) -> &mut Editor {
    s.skill.as_mut().expect("the skill dialog is open")
}

fn close(s: &mut State) {
    if !s.skill.as_ref().is_some_and(|e| e.busy) {
        s.skill = None;
    }
}

impl Editor {
    fn of(skill: Skill) -> Editor {
        let (name, description, instructions) = (skill.name.clone(), skill.description.clone(), skill.instructions.clone());
        Editor::holding(Target::Edit(skill), &name, &description, &instructions)
    }

    fn reviewing(feature: String, proposal: SkillProposal) -> Editor {
        let (name, description, instructions) = (proposal.name.clone(), proposal.description.clone(), proposal.instructions.clone());
        Editor::holding(Target::Suggested { feature, proposal }, &name, &description, &instructions)
    }

    fn holding(target: Target, name: &str, description: &str, instructions: &str) -> Editor {
        Editor {
            target,
            name: TextEdit::new(name),
            description: TextEdit::new(description),
            instructions: TextEdit::new(instructions),
            asked: None,
            busy: false,
            error: None,
        }
    }

    /// A skill that exists keeps its name: its folder is what agents know it by.
    fn names_it(&self) -> bool {
        match &self.target {
            Target::New => true,
            Target::Edit(_) => false,
            Target::Suggested { proposal, .. } => !proposal.replaces,
        }
    }

    fn ready(&self) -> bool {
        !self.busy && !folder(&self.name.text).is_empty() && !self.description.text.trim().is_empty() && !self.instructions.text.trim().is_empty()
    }
}

fn saved(result: bento_client::Result<Skill>) -> data::Msg {
    data::Msg::Skill(Msg::Saved(result.map_err(data::err)))
}

fn submit(s: &mut State) {
    let Some(e) = s.skill.as_mut().filter(|e| e.ready()) else { return };
    e.busy = true;
    e.error = None;
    let (description, instructions) = (e.description.text.trim().to_owned(), e.instructions.text.trim().to_owned());
    let written = NewSkill { name: folder(&e.name.text), description, instructions };
    let sent = match &e.target {
        Target::New => s.conn.spawn(move |c| saved(c.create_skill(&written))),
        Target::Edit(skill) => {
            let (at, version) = (skill.at(), skill.version.clone());
            let NewSkill { description, instructions, .. } = written;
            s.conn.spawn(move |c| saved(c.update_skill(&at, &SkillEdit { description, instructions, version })))
        }
        Target::Suggested { feature, proposal } => {
            let (feature, id) = (feature.clone(), proposal.id.clone());
            s.conn.spawn(move |c| saved(c.save_skill_proposal(&feature, &id, &written)))
        }
    };
    if !sent {
        let e = editor(s);
        e.busy = false;
        e.error = Some("Bento's server is not running.".into());
    }
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Opened(Ok(skill)) => s.skill = Some(Editor::of(skill)),
        Msg::Opened(Err(e)) => s.toast(e),
        Msg::Saved(Ok(skill)) => {
            let Some(e) = s.skill.take() else { return };
            s.toast(match &e.target {
                Target::New => "Skill created. Agents have it from their next session.",
                Target::Edit(_) => "Skill saved.",
                Target::Suggested { .. } => "Skill saved. Agents have it from their next session.",
            });
            load(s);
            if let Target::Suggested { feature, proposal } = &e.target {
                forget(s, feature, &proposal.id);
            }
            if let Some(a) = e.asked
                && (a.field.shown)(s)
                && (a.field.edit)(s).text == a.typed
            {
                crate::agent_command::fill(s, a.field, mention(&skill.name));
            }
        }
        Msg::Saved(Err(error)) => {
            if let Some(e) = s.skill.as_mut() {
                e.busy = false;
                e.error = Some(error);
            }
        }
        // A failed read leaves the cards as they were; the next event asks again.
        Msg::Suggested { feature, result } => {
            if let (Some(o), Ok(list)) = (conversation(s, &feature), result) {
                o.suggested = list;
            }
        }
        Msg::Dismissed { feature, id, result: Ok(()) } => forget(s, &feature, &id),
        Msg::Dismissed { result: Err(e), .. } => s.toast(e),
    }
}

fn conversation<'a>(s: &'a mut State, feature: &str) -> Option<&'a mut crate::pages::sessions::Open> {
    crate::pages::sessions::page!(s).open.as_mut().filter(|o| o.feature == feature)
}

fn forget(s: &mut State, feature: &str, id: &str) {
    if let Some(o) = conversation(s, feature) {
        o.suggested.retain(|p| p.id != id);
    }
}

pub fn load_suggested(s: &mut State, feature: &str) {
    let feature = feature.to_owned();
    s.conn.spawn(move |c| data::Msg::Skill(Msg::Suggested { result: c.skill_proposals(&feature).map_err(data::err), feature }));
}

/// The server marks a suggestion with a system line in the transcript.
pub fn on_event(s: &mut State, feature: &str, e: &AgentEvent) {
    if matches!(e, AgentEvent::Message { role: MessageRole::System, text, .. } if text.starts_with(SUGGESTED_LINE)) {
        load_suggested(s, feature);
    }
}

fn review(s: &mut State, feature: &str, id: &str) {
    let Some(proposal) = conversation(s, feature).and_then(|o| o.suggested.iter().find(|p| p.id == id).cloned()) else { return };
    s.skill = Some(Editor::reviewing(feature.to_owned(), proposal));
}

fn dismiss(s: &mut State, feature: &str, id: &str) {
    let (feature, id) = (feature.to_owned(), id.to_owned());
    s.conn.spawn(move |c| data::Msg::Skill(Msg::Dismissed { result: c.dismiss_skill_proposal(&feature, &id).map_err(data::err), feature, id }));
}

/// Over the composer: the skills this conversation's agent suggested, each waiting for a review.
pub fn suggestions(o: &crate::pages::sessions::Open, agent: &str, t: &Tokens, k: &Kit) -> Option<El> {
    if o.suggested.is_empty() {
        return None;
    }
    Some(o.suggested.iter().enumerate().fold(col().key("skill-suggestions").w_full().gap(10.0), |c, (n, p)| c.child(suggestion(&o.feature, p, n, agent, t, k))))
}

fn suggestion(feature: &str, p: &SkillProposal, n: usize, agent: &str, t: &Tokens, k: &Kit) -> El {
    let title = if p.replaces { format!("{agent} suggests a change to {}", p.name) } else { format!("{agent} suggests a skill: {}", p.name) };
    let (feature, id) = (feature.to_owned(), p.id.clone());
    let open = {
        let (feature, id) = (feature.clone(), id.clone());
        move |s: &mut State, _: &mut Tx| review(s, &feature, &id)
    };
    let words = col()
        .grow(1.0)
        .shrink()
        .min_w(0.0)
        .gap(3.0)
        .child(label(title.clone(), 13.0, 600.0, t.text).wrap())
        .child(label(p.description.clone(), 12.0, 400.0, t.dim).wrap().max_lines(2));
    row()
        .key(format!("skill-suggestion-{n}"))
        .w_full()
        .padding(12.0)
        .gap(10.0)
        .center_y()
        .radius(10.0)
        .fill(t.panel)
        .border(1.0, t.line)
        .role("group")
        .label(title)
        .child(ring(metal::GOLD, 2.0, 0.0, 10.0))
        .child(rune::icon(&icons::BOOK, 16.0).color(t.dim))
        .child(words)
        .child(icons::button(&icons::CLOSE, "Dismiss").on_press(move |s: &mut State| dismiss(s, &feature, &id)).build(k).key(format!("skill-dismiss-{n}")))
        .child(key("Review", metal::KEY_GOLD, t, Some(open)).key(format!("skill-review-{n}")))
}

fn unreachable(s: &State) -> bool {
    matches!(&s.settings.skills, Load::Ready(l) if !l.reach_agents)
}

const UNREACHABLE: &str = "Bento runs agents in Docker here, and a container cannot see skills on this computer.";

/// Which tools load these skills, or that none can.
pub fn reach(s: &State, t: &Tokens) -> El {
    if unreachable(s) {
        return label(UNREACHABLE, 12.0, 450.0, t.gated).wrap().key("skill-reach");
    }
    let names: Vec<&str> = TOOLS.iter().map(|x| x.1).collect();
    let words = format!("Works in {}", names.join(", "));
    let mut r = row().key("skill-reach").gap(8.0).center_y().role("img").label(words.clone()).help(words).child(label("Works in", 12.0, 450.0, t.faint));
    for (cli, _) in TOOLS {
        if let Some(mark) = crate::agent_marks::mark(cli) {
            r = r.child(rune::icon(mark, 14.0).color(t.dim));
        }
    }
    r
}

pub fn dialog(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let Some(e) = &s.skill else { return };
    let go = |s: &mut State, _: &mut Tx| submit(s);
    let small = |text: String| label(text, 12.0, 400.0, t.faint).wrap();
    let mut body = col().w_full().px(16.0).gap(14.0);
    if e.names_it() {
        let name = FormField::new()
            .label("Name")
            .control(
                TextInput::new(&e.name)
                    .label("Name")
                    .placeholder("Release notes")
                    .width(None)
                    .disabled(e.busy)
                    .on_edit(|s: &mut State| &mut editor(s).name)
                    .on_submit(go)
                    .build(k)
                    .key("skill-name"),
            )
            .build(k);
        let folder = folder(&e.name.text);
        let at = if folder.is_empty() { "Saved in ~/.agents/skills".into() } else { format!("Saved as ~/.agents/skills/{folder}") };
        body = body.child(col().w_full().gap(6.0).child(name).child(small(at).key("skill-path")));
    }
    let area = |edit: &TextEdit, name: &str, placeholder: &str, (min, max): (usize, usize), key: &str, field: fn(&mut State) -> &mut TextEdit| {
        TextArea::new(edit)
            .label(name)
            .placeholder(placeholder)
            .width(None)
            .auto_grow(min, max)
            .disabled(e.busy)
            .on_edit(field)
            .build(k)
            .key(key.to_owned())
    };
    let when = FormField::new()
        .label("When to use it")
        .control(area(&e.description, "When to use it", "Use when I ask for release notes or a changelog.", (2, 5), "skill-description", |s| &mut editor(s).description))
        .build(k);
    let what = FormField::new()
        .label("Instructions")
        .control(area(
            &e.instructions,
            "Instructions",
            "1. List the pull requests merged since the last tag.\n2. Group them into Added, Changed and Fixed.\n3. Write one plain sentence for each.",
            (6, 16),
            "skill-instructions",
            |s| &mut editor(s).instructions,
        ))
        .build(k);
    body = body
        .child(col().w_full().gap(6.0).child(when).child(small("Agents read this line to decide when to load the skill.".into())))
        .child(what);
    if let Some(error) = &e.error {
        body = body.child(label(error.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("skill-error"));
    }
    let save = match &e.target {
        _ if e.busy => "Saving…",
        Target::New => "Create skill",
        Target::Edit(_) => "Save changes",
        Target::Suggested { .. } => "Save skill",
    };
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .center_y()
        .child(col().shrink().min_w(0.0).child(reach(s, t)))
        .child(spacer())
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(e.busy).on_press(close).build(k).key("skill-cancel"))
        .child(primary(save, t, e.ready(), go).key("skill-save"));
    let (title, about) = match &e.target {
        Target::New => ("New skill".into(), "Steps your agents follow when a task calls for them.".into()),
        Target::Edit(skill) => (format!("Edit {}", skill.name), skill.path.clone()),
        Target::Suggested { proposal, .. } if proposal.replaces => {
            (format!("Review the change to {}", proposal.name), "An agent wrote this. Saving it replaces the whole skill.".into())
        }
        Target::Suggested { .. } => ("Review the suggested skill".into(), "An agent wrote this. Your agents follow it once you save it.".into()),
    };
    let mut dialog = Dialog::new("skill-editor", title).description(about);
    dialog = dialog.width(crate::theme::dialog::FORM).fit().open(true).close_disabled(e.busy).on_close(close);
    dialog
        .child(col().key("skill-editor-body").w_full().shrink().min_h(0.0).scroll(ScrollSpec::default()).child(body))
        .child(buttons)
        .build(k, layer);
}

pub mod scenes {
    use super::*;

    pub fn some(s: &mut State) {
        s.settings.skills = Load::Ready(SkillList {
            skills: serde_json::from_value(serde_json::json!([
                {"name": "database-migration", "description": "Use when a change adds or alters a table. Writes the migration and checks it against a copy of the data.", "shared": true, "claude": true},
                {"name": "incident-review", "description": "Use after an outage to write the timeline, the cause and the follow ups.", "shared": true, "claude": true},
                {"name": "release-notes", "description": "Use when I ask for release notes or a changelog.", "shared": true, "claude": true},
                {"name": "stacked-prs", "description": "Use when a plan has several milestones: one pull request each, stacked.", "shared": false, "claude": true},
            ]))
            .expect("fixture shape"),
            reach_agents: true,
        });
    }

    fn filled(e: &mut Editor) {
        e.name = TextEdit::new("Release notes");
        e.description = TextEdit::new("Use when I ask for release notes or a changelog.");
        e.instructions = TextEdit::new(
            "1. List the pull requests merged since the last tag.\n2. Group them into Added, Changed and Fixed.\n3. Write one plain sentence for each, in the words a user would use.\n4. Leave out refactors and dependency bumps.",
        );
    }

    fn session(s: &mut State) {
        let base = crate::pages::sessions::SCENES.iter().find(|x| x.0 == "sessions/agent-menu").expect("the scene exists").1;
        base(s);
        some(s);
    }

    fn typed(s: &mut State, text: &str) {
        session(s);
        if let Some(o) = s.sessions.open.as_mut() {
            o.composer = crate::agent_command::scenes::typed(text);
        }
    }

    fn asking(s: &mut State) {
        typed(s, "/");
        if let Some(o) = s.sessions.open.as_mut() {
            o.agents.closed_on = Some("/".into());
        }
        open_new(s);
    }

    fn suggested(s: &mut State, replaces: bool) {
        session(s);
        let mut e = blank(None);
        filled(&mut e);
        let proposal = SkillProposal {
            id: "p1".into(),
            name: folder(&e.name.text),
            description: e.description.text.clone(),
            instructions: e.instructions.text.clone(),
            replaces,
        };
        if let Some(o) = s.sessions.open.as_mut() {
            o.composer = TextEdit::new("");
            o.suggested = vec![proposal];
        }
    }

    fn reviewed(s: &mut State, replaces: bool) {
        suggested(s, replaces);
        let feature = s.sessions.open.as_ref().expect("the scene opens one").feature.clone();
        review(s, &feature, "p1");
    }

    fn page(s: &mut State) {
        settings::fixtures::skills(s);
        some(s);
    }

    pub const SCENES: &[Scene] = &[
        ("skills/menu", |s| typed(s, "/")),
        ("skills/menu-typed", |s| typed(s, "/re")),
        ("skills/new", asking),
        ("skills/new-filled", |s| {
            asking(s);
            filled(editor(s));
        }),
        ("skills/new-refused", |s| {
            asking(s);
            filled(editor(s));
            editor(s).error = Some("You already have a skill called release-notes.".into());
        }),
        ("skills/new-docker", |s| {
            asking(s);
            if let Load::Ready(l) = &mut s.settings.skills {
                l.reach_agents = false;
            }
        }),
        ("skills/suggested", |s| suggested(s, false)),
        ("skills/suggested-change", |s| suggested(s, true)),
        ("skills/review", |s| reviewed(s, false)),
        ("skills/review-change", |s| reviewed(s, true)),
        ("settings/skills", page),
        ("settings/skills-same-name", |s| {
            page(s);
            if let Load::Ready(l) = &mut s.settings.skills {
                l.skills[2].claude = false;
                let mut other = l.skills[2].clone();
                (other.shared, other.claude) = (false, true);
                other.description = "Use after a release to post the notes to the team.".into();
                l.skills.insert(3, other);
            }
        }),
        ("settings/skills-empty", |s| {
            page(s);
            s.settings.skills = Load::Ready(SkillList { skills: Vec::new(), reach_agents: true });
        }),
        ("settings/skills-edit", |s| {
            page(s);
            let mut e = blank(None);
            filled(&mut e);
            s.skill = Some(Editor::of(Skill {
                name: "release-notes".into(),
                description: e.description.text.clone(),
                instructions: e.instructions.text.clone(),
                shared: true,
                path: "~/.agents/skills/release-notes/SKILL.md".into(),
                version: "1".into(),
            }));
        }),
    ];
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_becomes_a_folder_the_server_takes() {
        assert_eq!(folder("Release notes"), "release-notes");
        assert_eq!(folder("  QA / E2E: Überprüfung! "), "qa-e2e-berpr-fung");
        assert_eq!(folder("日本"), "");
        let long = folder(&"ab ".repeat(40));
        assert!(long.len() <= NAME_MAX && !long.ends_with('-'));
    }
}
