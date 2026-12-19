//! The signed in person's own preferences (`/api/account`), keyed by the
//! caller alone.

use serde::{Deserialize, Serialize};

use crate::client::Client;
use crate::error::Result;

#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Onboarding {
    #[serde(default)]
    pub walkthrough: bool,
}

impl Client {
    pub fn onboarding(&self) -> Result<Onboarding> {
        self.get("/api/account/onboarding")
    }

    /// Off when the walkthrough is skipped or finished; on again from Settings, Account.
    pub fn set_onboarding(&self, walkthrough: bool) -> Result<Onboarding> {
        self.set_onboarding_decision(walkthrough, None, None)
    }

    pub fn set_onboarding_decision(
        &self,
        walkthrough: bool,
        outcome: Option<&str>,
        source: Option<&str>,
    ) -> Result<Onboarding> {
        #[derive(Serialize)]
        struct Body<'a> {
            walkthrough: bool,
            #[serde(skip_serializing_if = "Option::is_none")]
            outcome: Option<&'a str>,
            #[serde(skip_serializing_if = "Option::is_none")]
            source: Option<&'a str>,
        }
        let body = Self::json(&Body { walkthrough, outcome, source })?;
        self.call("PATCH", "/api/account/onboarding", Some(body))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_flag_reads_and_defaults_to_off() {
        let on: Onboarding = serde_json::from_str(r#"{"walkthrough":true}"#).unwrap();
        assert!(on.walkthrough);
        let missing: Onboarding = serde_json::from_str("{}").unwrap();
        assert!(!missing.walkthrough);
    }
}
