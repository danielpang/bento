//! Routes behind the providers part of Settings: custom model providers, a person's own
//! endpoint and its key. Beta only; every route answers 404 when beta features are off. A key
//! is write only: the server returns that one is saved, with a masked hint.

use serde::{Deserialize, Serialize};

use crate::client::{Client, encode};
use crate::error::Result;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomProviderModel {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProvider {
    pub id: String,
    pub slug: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    #[serde(default)]
    pub models: Vec<CustomProviderModel>,
    #[serde(default)]
    pub organization_id: Option<String>,
    /// A shared organization key, which local mode never has.
    #[serde(default)]
    pub has_api_key: bool,
    #[serde(default)]
    pub has_personal_api_key: bool,
    #[serde(default)]
    pub personal_key_hint: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderList {
    pub providers: Vec<CustomProvider>,
    #[serde(default)]
    pub can_manage: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProviderInput {
    pub slug: String,
    pub name: String,
    pub protocol: String,
    pub base_url: String,
    pub models: Vec<CustomProviderModel>,
}

impl Client {
    pub fn list_custom_providers(&self) -> Result<CustomProviderList> {
        self.get("/api/custom-providers")
    }

    /// 409 when the provider ID is reserved, in use, or was removed before.
    pub fn create_custom_provider(&self, input: &CustomProviderInput) -> Result<CustomProvider> {
        self.post("/api/custom-providers", Some(input))
    }

    /// The provider ID cannot change.
    pub fn update_custom_provider(&self, id: &str, input: &CustomProviderInput) -> Result<CustomProvider> {
        self.call("PUT", &format!("/api/custom-providers/{}", encode(id)), Some(Self::json(input)?))
    }

    /// Its ID stays taken afterwards.
    pub fn delete_custom_provider(&self, id: &str) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", &format!("/api/custom-providers/{}", encode(id)), None).map(drop)
    }

    /// Saves this person's own key for the provider.
    pub fn save_custom_provider_key(&self, id: &str, api_key: &str) -> Result<CustomProvider> {
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Body<'a> {
            api_key: &'a str,
            scope: &'a str,
        }
        self.call("PUT", &format!("/api/custom-providers/{}/key", encode(id)), Some(Self::json(&Body { api_key, scope: "user" })?))
    }

    pub fn delete_custom_provider_key(&self, id: &str) -> Result<()> {
        self.call::<serde_json::Value>("DELETE", &format!("/api/custom-providers/{}/key?scope=user", encode(id)), None).map(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_provider_list_reads_without_a_key() {
        let list: CustomProviderList = serde_json::from_str(
            r#"{"providers":[{"id":"p1","ownerId":"u","organizationId":null,"slug":"my-provider","name":"Mine","protocol":"openai","baseUrl":"https://api.example.com/v1","models":[{"id":"m1","name":"Model one"}],"keyHint":null,"hasApiKey":false,"personalKeyHint":"••••••••0000","hasPersonalApiKey":true}],"canManage":true}"#,
        )
        .unwrap();
        let p = &list.providers[0];
        assert!(list.can_manage && p.has_personal_api_key && !p.has_api_key);
        assert_eq!(p.base_url, "https://api.example.com/v1");
        assert_eq!(p.models[0], CustomProviderModel { id: "m1".into(), name: "Model one".into() });
    }

    #[test]
    fn an_input_is_sent_in_camel_case() {
        let input = CustomProviderInput {
            slug: "my-provider".into(),
            name: "Mine".into(),
            protocol: "anthropic".into(),
            base_url: "https://api.example.com".into(),
            models: vec![CustomProviderModel { id: "m".into(), name: "m".into() }],
        };
        assert_eq!(
            serde_json::to_string(&input).unwrap(),
            r#"{"slug":"my-provider","name":"Mine","protocol":"anthropic","baseUrl":"https://api.example.com","models":[{"id":"m","name":"m"}]}"#
        );
    }
}
