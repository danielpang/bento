//! The signed in person's own preferences (`/api/account`). Keyed by the caller alone, so a
//! request can only ever read or change its own row.

use serde::{Deserialize, Serialize};

use crate::client::Client;
use crate::error::Result;

/// Whether the board opens the onboarding walkthrough for this person.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct Onboarding {
    #[serde(default)]
    pub walkthrough: bool,
}

impl Client {
    /// Whether the board should open the onboarding walkthrough.
    pub fn onboarding(&self) -> Result<Onboarding> {
        self.get("/api/account/onboarding")
    }

    /// Off when the walkthrough is skipped or finished; on again from Settings, Account.
    pub fn set_onboarding(&self, walkthrough: bool) -> Result<Onboarding> {
        #[derive(Serialize)]
        struct Body {
            walkthrough: bool,
        }
        let body = Self::json(&Body { walkthrough })?;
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
