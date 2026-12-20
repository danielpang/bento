//! Fixture state for the MCP scenes. Nothing here reaches a server; hints are masks of fakes.

use rune::TextEdit;
use serde_json::json;

use super::{AddForm, Confirm, Pending, Waiting, form, page};
use crate::pages::settings::fixtures::base;
use crate::pages::settings::{Load, Section};
use crate::state::State;

macro_rules! from {
    ($v:expr) => {
        serde_json::from_value($v).expect("fixture shape")
    };
}

fn servers() -> serde_json::Value {
    json!([
        {"id": "s1", "name": "Notion", "slug": "notion", "url": "https://mcp.notion.com/mcp", "transport": "http", "authType": "oauth",
         "credentialScope": "user", "personal": true, "mine": true, "enabled": true, "apiKeyHeader": "Authorization",
         "userCredential": {"connected": true, "hint": null}},
        {"id": "s2", "name": "Sentry", "slug": "sentry", "url": "https://mcp.sentry.dev/mcp", "transport": "http", "authType": "oauth",
         "credentialScope": "user", "personal": true, "mine": true, "enabled": true, "apiKeyHeader": "Authorization",
         "userCredential": {"connected": false, "hint": null}},
        {"id": "s3", "name": "Docs search", "slug": "docs-search", "url": "https://docs.example.com/mcp", "transport": "http", "authType": "api_key",
         "credentialScope": "user", "personal": true, "mine": true, "enabled": true, "apiKeyHeader": "X-Api-Key",
         "userCredential": {"connected": true, "hint": "••••••••0000"}},
        {"id": "s4", "name": "Weather", "slug": "weather", "url": "http://localhost:8800/sse", "transport": "sse", "authType": "none",
         "credentialScope": "user", "personal": true, "mine": true, "enabled": false, "apiKeyHeader": "Authorization",
         "userCredential": {"connected": true, "hint": null}},
        {"id": "s5", "name": "Team wiki", "slug": "wiki", "url": "https://wiki.example.com/mcp", "transport": "http", "authType": "api_key",
         "credentialScope": "org", "personal": false, "mine": false, "enabled": true, "apiKeyHeader": "Authorization",
         "orgCredential": {"connected": true, "hint": "••••0000"}},
    ])
}

fn catalog() -> serde_json::Value {
    json!({"reachable": true, "entries": [
        {"name": "com.notion/mcp", "title": "Notion", "description": "Search, read and update pages in your workspace.", "url": "https://mcp.notion.com/mcp",
         "transport": "http", "publisher": "com.notion", "slug": "notion", "featured": true, "category": "Docs", "added": true},
        {"name": "com.linear/mcp", "title": "Linear", "description": "Find, create and update issues and projects.", "url": "https://mcp.linear.app/mcp",
         "transport": "http", "publisher": "app.linear", "slug": "linear", "featured": true, "category": "Project", "added": false},
        {"name": "io.github.example/db", "title": "Postgres explorer", "description": "Read only queries against a database you point it at.", "url": "https://db.example.com/mcp",
         "transport": "http", "publisher": "io.github.example", "slug": "db", "featured": false, "category": "Data", "added": false},
    ]})
}

fn mcp(s: &mut State) {
    base(s, Section::Mcp);
    let p = page(s);
    p.servers = Load::Ready(from!(servers()));
    p.catalog = Some(from!(catalog()));
}

pub fn filled(s: &mut State) {
    mcp(s);
}

pub fn empty(s: &mut State) {
    mcp(s);
    page(s).servers = Load::Ready(Vec::new());
}

pub fn loading(s: &mut State) {
    base(s, Section::Mcp);
}

pub fn failed(s: &mut State) {
    base(s, Section::Mcp);
    page(s).servers = Load::Failed("could not reach the server: connect ECONNREFUSED 127.0.0.1:64500".into());
}

pub fn catalog_loading(s: &mut State) {
    empty(s);
    page(s).catalog = None;
}

pub fn unreachable(s: &mut State) {
    empty(s);
    page(s).catalog = Some(from!(json!({"reachable": false, "entries": []})));
}

pub fn no_match(s: &mut State) {
    empty(s);
    let p = page(s);
    p.query = TextEdit::new("nothing like this");
    p.search = "nothing like this".into();
    p.catalog = Some(from!(json!({"reachable": true, "entries": []})));
}

pub fn custom(s: &mut State) {
    empty(s);
    page(s).custom = Some(AddForm { name: TextEdit::new("My Docs"), url: TextEdit::new("https://docs.example.com/mcp"), ..AddForm::default() });
}

pub fn custom_key(s: &mut State) {
    empty(s);
    page(s).custom = Some(AddForm { name: TextEdit::new("Docs search"), url: TextEdit::new("https://docs.example.com/mcp"), auth: "api_key", advanced: true, ..AddForm::default() });
}

fn open_edit(s: &mut State, id: &str) {
    mcp(s);
    let Load::Ready(list) = &page(s).servers else { return };
    let x = list.iter().find(|x| x.id == id).cloned().expect("fixture server");
    form::open_edit(s, &x);
}

pub fn edit(s: &mut State) {
    open_edit(s, "s3");
}

pub fn edit_refused(s: &mut State) {
    open_edit(s, "s3");
    let f = page(s).edit.as_mut().expect("open");
    f.url = TextEdit::new("docs.example.com");
    f.error = Some("url: not a valid URL".into());
}

pub fn remove(s: &mut State) {
    mcp(s);
    page(s).confirm = Some(Confirm {
        title: "Remove Sentry?".into(),
        description: "This disconnects it and deletes its stored credentials. Agents lose the server on their next run.",
        label: "Remove",
        action: Pending::Remove("s2".into()),
    });
}

pub fn disconnect(s: &mut State) {
    mcp(s);
    page(s).confirm = Some(Confirm {
        title: "Disconnect Notion?".into(),
        description: "This drops the stored sign in. Agents lose this server on their next run until you connect it again. The server itself stays in the list.",
        label: "Disconnect",
        action: Pending::Disconnect { id: "s1".into(), user: true },
    });
}

pub fn waiting(s: &mut State) {
    mcp(s);
    page(s).waiting = Some(Waiting::new("s2".into(), "Sentry".into(), "https://sentry.example.com/oauth/authorize".into()));
}
