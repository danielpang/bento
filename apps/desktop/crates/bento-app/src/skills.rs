//! The person's own skills: SKILL.md files their agents load by themselves.
//! One dialog writes them, opened from Settings, Skills or from `/` in a
//! composer, over whatever page is showing.

use bento_client::{NewSkill, Skill, SkillEdit, SkillList, SkillRef, SkillSummary};
use rune::{El, ScrollSpec, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Dialog, Field as FormField, Kit, TextArea, TextInput};

use crate::agent_command::Field;
use crate::data;
use crate::pages::Scene;
use crate::pages::settings::{self, Load};
use crate::screens::parts::primary;
use crate::state::State;
use crate::theme::{Tokens, label};

const NAME_MAX: usize = 64;
/// The tools whose skill folders the server writes to, checked against each CLI.
const TOOLS: [(&str, &str); 4] = [("claude-code", "Claude Code"), ("codex", "Codex"), ("opencode", "opencode"), ("pi", "pi")];

pub enum Msg {
    Opened(Result<Skill, String>),
    Saved(Result<Skill, String>),
}

/// The composer a new skill was asked for in, and the text it held.
struct Asked {
    field: Field,
    typed: String,
}

pub struct Editor {
    /// The skill being changed; none makes a new one.
    editing: Option<Skill>,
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
    Editor { editing: None, name, description: TextEdit::new(""), instructions: TextEdit::new(""), asked, busy: false, error: None }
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
        Editor {
            name: TextEdit::new(&skill.name),
            description: TextEdit::new(&skill.description),
            instructions: TextEdit::new(&skill.instructions),
            editing: Some(skill),
            asked: None,
            busy: false,
            error: None,
        }
    }

    fn ready(&self) -> bool {
        !self.busy && !folder(&self.name.text).is_empty() && !self.description.text.trim().is_empty() && !self.instructions.text.trim().is_empty()
    }
}

fn submit(s: &mut State) {
    let Some(e) = s.skill.as_mut().filter(|e| e.ready()) else { return };
    e.busy = true;
    e.error = None;
    let (description, instructions) = (e.description.text.trim().to_owned(), e.instructions.text.trim().to_owned());
    let edited = e.editing.as_ref().map(|x| (x.at(), x.version.clone()));
    let name = folder(&e.name.text);
    let sent = s.conn.spawn(move |c| {
        let result = match edited {
            Some((at, version)) => c.update_skill(&at, &SkillEdit { description, instructions, version }),
            None => c.create_skill(&NewSkill { name, description, instructions }),
        };
        data::Msg::Skill(Msg::Saved(result.map_err(data::err)))
    });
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
            s.toast(if e.editing.is_some() { "Skill saved." } else { "Skill created. Agents have it from their next session." });
            load(s);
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
    }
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
    if e.editing.is_none() {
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
    let save = match (&e.editing, e.busy) {
        (_, true) => "Saving…",
        (Some(_), _) => "Save changes",
        (None, _) => "Create skill",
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
    let mut dialog = match &e.editing {
        Some(skill) => Dialog::new("skill-editor", format!("Edit {}", skill.name)).description(skill.path.clone()),
        None => Dialog::new("skill-editor", "New skill").description("Steps your agents follow when a task calls for them."),
    };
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
