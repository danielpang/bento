//! Routes behind the requirements part of Settings.

use serde::Serialize;
use serde_json::Value;

use crate::api::settings::StagePatch;
use crate::client::{Client, encode};
use crate::error::{Error, Result};
use crate::types::{GateCriterion, Stage};

/// A `PATCH /api/stages/:id` that may also replace the stage's requirements.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequirementsPatch {
    #[serde(flatten)]
    pub stage: StagePatch,
    /// The whole list, in order. Absent leaves the stage's requirements as they are.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub gate_criteria: Option<Vec<Value>>,
}

impl Client {
    /// The stage's requirements as the server stores them, including kinds this client cannot read.
    pub fn stage_requirements(&self, id: &str) -> Result<Vec<Value>> {
        let stage: Value = self.get(&format!("/api/stages/{}", encode(id)))?;
        Ok(match stage.get("gateCriteria") {
            Some(Value::Array(list)) => list.clone(),
            _ => Vec::new(),
        })
    }

    pub fn update_stage_requirements(&self, id: &str, patch: &RequirementsPatch) -> Result<Stage> {
        self.call("PATCH", &format!("/api/stages/{}", encode(id)), Some(Self::json(patch)?))
    }
}

/// The list to send for `draft`. A requirement this client cannot read goes back exactly as the
/// server sent it: the `n`th unreadable entry of the draft is the `n`th of `stored`.
pub fn requirements_payload(draft: &[GateCriterion], stored: &[Value]) -> Result<Vec<Value>> {
    let mut unknown = stored.iter().filter(|v| serde_json::from_value::<GateCriterion>((*v).clone()).is_ok_and(|c| c == GateCriterion::Unknown));
    draft
        .iter()
        .map(|c| match c {
            GateCriterion::Unknown => unknown.next().cloned().ok_or_else(|| Error::Decode {
                message: "the stage's requirements changed while you were editing them; close the editor and try again".into(),
                body: String::new(),
            }),
            known => {
                let mut v = serde_json::to_value(known).map_err(|e| Error::Decode { message: e.to_string(), body: String::new() })?;
                // The server fills a missing timeout with its default but refuses a null one.
                if let Value::Object(fields) = &mut v {
                    fields.retain(|_, field| !field.is_null());
                }
                Ok(v)
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requirements_go_in_the_console_shape() {
        let draft = [
            GateCriterion::RunSucceeded,
            GateCriterion::PrCommentsResolved,
            GateCriterion::ChecksPass,
            GateCriterion::AgentJudge { agent_profile_id: "55a014b4".into() },
            GateCriterion::Command { cmd: "pnpm test".into(), timeout_sec: Some(600) },
        ];
        let sent = requirements_payload(&draft, &[]).unwrap();
        assert_eq!(
            Value::Array(sent),
            json!([
                {"type": "run_succeeded"},
                {"type": "pr_comments_resolved"},
                {"type": "checks_pass"},
                {"type": "agent_judge", "agentProfileId": "55a014b4"},
                {"type": "command", "cmd": "pnpm test", "timeoutSec": 600},
            ])
        );
    }

    #[test]
    fn an_unreadable_requirement_survives() {
        let stored = [json!({"type": "from_the_future", "x": 1}), json!({"type": "checks_pass"})];
        let sent = requirements_payload(&[GateCriterion::Unknown, GateCriterion::RunSucceeded], &stored).unwrap();
        assert_eq!(sent[0], json!({"type": "from_the_future", "x": 1}));
        assert!(requirements_payload(&[GateCriterion::Unknown], &[]).is_err());
        let sent = requirements_payload(&[GateCriterion::Command { cmd: "make".into(), timeout_sec: None }], &[]).unwrap();
        assert_eq!(sent[0], json!({"type": "command", "cmd": "make"}));
    }

    #[test]
    fn a_patch_leaves_requirements_alone_unless_asked() {
        let patch = RequirementsPatch { stage: StagePatch { name: Some("Review".into()), ..StagePatch::default() }, gate_criteria: None };
        assert_eq!(serde_json::to_string(&patch).unwrap(), r#"{"name":"Review"}"#);
        let patch = RequirementsPatch { gate_criteria: Some(vec![json!({"type": "checks_pass"})]), ..RequirementsPatch::default() };
        assert_eq!(serde_json::to_string(&patch).unwrap(), r#"{"gateCriteria":[{"type":"checks_pass"}]}"#);
    }
}
