//! `/api/skills`: the person's own agent skills, SKILL.md files in their home directory.

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode};
use crate::error::Result;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillSummary {
    pub name: String,
    #[serde(default)]
    pub description: String,
    /// In ~/.agents/skills. Otherwise only in ~/.claude/skills, where Codex and pi do not look.
    #[serde(default)]
    pub shared: bool,
    /// In ~/.claude/skills. Otherwise only in ~/.agents/skills, where Claude Code does not look.
    #[serde(default)]
    pub claude: bool,
    /// An agent may not start it by itself.
    #[serde(default)]
    pub manual_only: bool,
}

/// Which skill a request is about. The two folders can hold different skills under one name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillRef {
    pub name: String,
    /// In ~/.agents/skills, rather than ~/.claude/skills.
    pub shared: bool,
}

impl SkillRef {
    fn path(&self) -> String {
        format!("/api/skills/{}?folder={}", encode(&self.name), if self.shared { "agents" } else { "claude" })
    }
}

impl Skill {
    pub fn at(&self) -> SkillRef {
        SkillRef { name: self.name.clone(), shared: self.shared }
    }
}

impl SkillSummary {
    pub fn at(&self) -> SkillRef {
        SkillRef { name: self.name.clone(), shared: self.shared }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillList {
    pub skills: Vec<SkillSummary>,
    /// False when agents run in containers, which do not see this home directory.
    pub reach_agents: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Skill {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub shared: bool,
    pub instructions: String,
    pub path: String,
    /// What was read; a save names it so it does not undo an edit made meanwhile.
    pub version: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NewSkill {
    pub name: String,
    pub description: String,
    pub instructions: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct SkillEdit {
    pub description: String,
    pub instructions: String,
    pub version: String,
}

/// A skill an agent suggested in a conversation. Nothing is written until it is saved.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SkillProposal {
    pub id: String,
    pub name: String,
    pub description: String,
    pub instructions: String,
    /// Saving replaces a skill the person already has, which keeps its name.
    #[serde(default)]
    pub replaces: bool,
}

impl Client {
    pub fn skill_proposals(&self, feature: &str) -> Result<Vec<SkillProposal>> {
        self.get(&format!("/api/features/{}/skill-proposals", encode(feature)))
    }

    /// Saves `reviewed`, the text the person saw and may have changed.
    pub fn save_skill_proposal(&self, feature: &str, id: &str, reviewed: &NewSkill) -> Result<Skill> {
        self.post(&format!("/api/features/{}/skill-proposals/{}/save", encode(feature), encode(id)), Some(reviewed))
    }

    pub fn dismiss_skill_proposal(&self, feature: &str, id: &str) -> Result<()> {
        let path = format!("/api/features/{}/skill-proposals/{}/dismiss", encode(feature), encode(id));
        self.post::<serde_json::Value>(&path, Some(&serde_json::json!({}))).map(drop)
    }

    pub fn skills(&self) -> Result<SkillList> {
        self.get("/api/skills")
    }

    pub fn skill(&self, at: &SkillRef) -> Result<Skill> {
        self.get(&at.path())
    }

    /// 409 when a skill has the name already.
    pub fn create_skill(&self, input: &NewSkill) -> Result<Skill> {
        self.post("/api/skills", Some(input))
    }

    /// 409 when the file changed since `version` was read.
    pub fn update_skill(&self, at: &SkillRef, input: &SkillEdit) -> Result<Skill> {
        self.call("PUT", &at.path(), Some(Self::json(input)?))
    }

    pub fn delete_skill(&self, at: &SkillRef) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", &at.path(), None).map(drop)
    }
}
