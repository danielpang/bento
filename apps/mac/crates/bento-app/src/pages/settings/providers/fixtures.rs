//! Fixture state for the Providers scenes. Nothing here reaches a server.

use serde_json::json;

use super::super::fixtures::base;
use super::super::{Load, Section};
use super::{Removing, SELECT, edit};
use crate::state::State;

fn start(s: &mut State) {
    base(s, Section::Providers);
    s.settings.beta = true;
    s.settings.providers.can_manage = true;
}

pub fn filled(s: &mut State) {
    start(s);
    // The hint is the server's mask of a fake value.
    s.settings.providers.list = Load::Ready(
        serde_json::from_value(json!([
            {"id": "p1", "slug": "gpu-box", "name": "GPU box", "protocol": "openai", "baseUrl": "https://inference.example.com/v1",
             "models": [{"id": "qwen3-coder", "name": "Qwen3 Coder"}, {"id": "glm-5", "name": "GLM 5"}],
             "organizationId": null, "hasApiKey": false, "hasPersonalApiKey": true, "personalKeyHint": "••••••••0000"},
            {"id": "p2", "slug": "claude-proxy", "name": "Claude proxy", "protocol": "anthropic", "baseUrl": "https://proxy.example.com",
             "models": [{"id": "claude-sonnet-5", "name": "claude-sonnet-5"}],
             "organizationId": null, "hasApiKey": false, "hasPersonalApiKey": false, "personalKeyHint": null},
        ]))
        .expect("fixture shape"),
    );
}

pub fn empty(s: &mut State) {
    start(s);
    s.settings.providers.list = Load::Ready(Vec::new());
}

pub fn loading(s: &mut State) {
    start(s);
    s.settings.providers.list = Load::Loading;
}

pub fn failed(s: &mut State) {
    start(s);
    s.settings.providers.list = Load::Failed("connect ECONNREFUSED 127.0.0.1:64500".into());
}

fn first(s: &State) -> bento_client::CustomProvider {
    let Load::Ready(list) = &s.settings.providers.list else { unreachable!("filled") };
    list[0].clone()
}

pub fn editing(s: &mut State) {
    filled(s);
    let p = first(s);
    edit(s, &p);
}

pub fn adding(s: &mut State) {
    filled(s);
    super::open_new(s);
}

pub fn protocol(s: &mut State) {
    empty(s);
    super::open_new(s);
    s.settings.open_select = Some(SELECT);
}

pub fn remove(s: &mut State) {
    filled(s);
    s.settings.providers.removing = Some(Removing::Provider { id: "p1".into(), name: "GPU box".into() });
}

pub fn remove_key(s: &mut State) {
    filled(s);
    s.settings.providers.removing = Some(Removing::Key { id: "p1".into(), name: "GPU box".into() });
}
