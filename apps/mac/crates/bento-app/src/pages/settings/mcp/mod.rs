//! The MCP section of Settings: the outside tool servers agents can call during a run, as the
//! console's `McpPanel` shows them in local mode. Your own servers with their credentials, and
//! a catalog from the public MCP registry with a by URL form beside it. Keys are write-only.

mod fixtures;
mod form;

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bento_client::{Client, McpCatalog, McpServer};
use rune::{El, TextEdit, Tx, col, el, row};
use rune_kit::{Button, ButtonVariant, Dialog, IconButton, IconButtonVariant, Kit, TextInput};

pub use form::{AddForm, EditForm};

use super::{Load, heading, note, panel, state_line, title_row};
use crate::icons;
use crate::data;
use crate::pages::Scene;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

const REGISTRY: &str = "https://registry.modelcontextprotocol.io/";

/// The server's OAuth state lapses after ten minutes, so waiting longer cannot succeed.
const SIGN_IN_TTL: Duration = Duration::from_secs(10 * 60);
const SIGN_IN_EVERY: Duration = Duration::from_secs(3);

/// Mirrors `CATALOG_CATEGORIES` on the server, as an order only.
const CATEGORIES: [&str; 7] = ["Analytics", "Dev tools", "Data", "Design", "Docs", "Project", "Payments"];

pub enum Pending {
    Disconnect { id: String, user: bool },
    Remove(String),
}

pub struct Confirm {
    pub title: String,
    pub description: &'static str,
    pub label: &'static str,
    pub action: Pending,
}

/// A browser sign in in progress, and the thread asking whether it has finished.
pub struct Waiting {
    pub id: String,
    pub name: String,
    pub url: String,
    /// The site the sign in page is on, shown so the person can see where the link went.
    host: Option<String>,
    stop: Arc<AtomicBool>,
}

impl Waiting {
    fn new(id: String, name: String, url: String) -> Waiting {
        let host = safe_sign_in(&url).then(|| sign_in_host(&url)).flatten();
        Waiting { id, name, url, host, stop: Arc::new(AtomicBool::new(false)) }
    }
}

impl Drop for Waiting {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

#[derive(Default)]
pub struct Page {
    pub servers: Load<Vec<McpServer>>,
    /// None while the catalog loads.
    pub catalog: Option<McpCatalog>,
    pub query: TextEdit,
    pub search: String,
    pub category: Option<&'static str>,
    pub busy: bool,
    pub keys: HashMap<String, TextEdit>,
    pub revealed: HashSet<String>,
    /// The by URL form, which takes the catalog card over while open.
    pub custom: Option<AddForm>,
    pub edit: Option<EditForm>,
    pub confirm: Option<Confirm>,
    pub waiting: Option<Waiting>,
    /// A sign in page to open on the next poll, where a `Tx` is at hand.
    open: Option<String>,
}

pub enum End {
    Connected,
    Expired,
    Stopped,
}

pub enum Msg {
    Servers(Result<Vec<McpServer>, String>),
    Catalog { search: String, result: Result<McpCatalog, String> },
    /// `note` is toasted on success.
    Acted { note: Option<&'static str>, result: Result<(), String> },
    Added(Result<(), String>),
    Edited(Result<bool, String>),
    KeySaved { id: String, result: Result<(), String> },
    Started { id: String, name: String, result: Result<String, String> },
    Waited { id: String, result: Result<End, String> },
}

impl From<Msg> for data::Msg {
    fn from(m: Msg) -> Self {
        super::Msg::Mcp(m).into()
    }
}

pub(super) fn page(s: &mut State) -> &mut Page {
    &mut s.settings.mcp
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Servers(r) => page(s).servers = r.into(),
        Msg::Catalog { search, result } => {
            let p = page(s);
            if p.search == search {
                p.catalog = Some(result.unwrap_or(McpCatalog { reachable: false, entries: Vec::new() }));
            }
        }
        Msg::Acted { note, result } => {
            page(s).busy = false;
            match result {
                Ok(()) => {
                    if let Some(n) = note {
                        s.toast(n);
                    }
                }
                Err(e) => s.toast(e),
            }
            reload(s);
        }
        Msg::Added(result) => {
            page(s).busy = false;
            match result {
                Ok(()) => {
                    page(s).custom = None;
                    reload(s);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Edited(result) => {
            page(s).busy = false;
            match result {
                Ok(reconnect) => {
                    page(s).edit = None;
                    s.settings.open_select = None;
                    if reconnect {
                        s.toast("Saved. The stored credentials were dropped, so connect it again.");
                    }
                    reload(s);
                }
                Err(e) => {
                    if let Some(f) = page(s).edit.as_mut() {
                        f.error = Some(e);
                    }
                }
            }
        }
        Msg::KeySaved { id, result } => {
            page(s).busy = false;
            match result {
                Ok(()) => {
                    let p = page(s);
                    p.keys.remove(&id);
                    p.revealed.remove(&id);
                    s.toast("The key checked out against the server and is stored encrypted.");
                    load_servers(s);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Started { id, name, result } => {
            page(s).busy = false;
            match result {
                Ok(url) => {
                    let w = Waiting::new(id.clone(), name, url.clone());
                    let stop = w.stop.clone();
                    let p = page(s);
                    p.waiting = Some(w);
                    p.open = Some(url);
                    s.conn.spawn(move |c| Msg::Waited { id: id.clone(), result: wait_for_sign_in(&c, &id, &stop) });
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Waited { id, result } => {
            if page(s).waiting.as_ref().is_none_or(|w| w.id != id) {
                return;
            }
            page(s).waiting = None;
            match result {
                Ok(End::Connected) => {
                    s.toast("MCP server connected.");
                    load_servers(s);
                }
                Ok(End::Expired) => s.toast("That connection link had expired. Start it again."),
                Ok(End::Stopped) => {}
                Err(e) => s.toast(e),
            }
        }
    }
}

pub fn enter(s: &mut State) {
    let p = page(s);
    p.servers = Load::Loading;
    p.busy = false;
    p.custom = None;
    p.edit = None;
    p.confirm = None;
    p.waiting = None;
    reload(s);
}

fn reload(s: &mut State) {
    load_servers(s);
    load_catalog(s);
}

fn load_servers(s: &mut State) {
    s.conn.spawn(|c| Msg::Servers(c.mcp_status().map(|st| st.servers).map_err(data::err)));
}

fn load_catalog(s: &mut State) {
    let search = page(s).search.clone();
    s.conn.spawn(move |c| {
        let result = c.mcp_catalog(&search).map_err(data::err);
        Msg::Catalog { search, result }
    });
}

/// The sign in address comes from the MCP server, so only a web page is opened: https, or
/// http on this machine.
fn safe_sign_in(url: &str) -> bool {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("https://") {
        return true;
    }
    let Some(rest) = lower.strip_prefix("http://") else { return false };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains('@') {
        return false;
    }
    let host = authority.strip_prefix("[::1]").map_or_else(|| authority.split(':').next().unwrap_or_default(), |_| "[::1]");
    matches!(host, "localhost" | "127.0.0.1" | "[::1]")
}

/// The host a browser reaches for a sign in address, read the way a browser reads it: tabs and
/// newlines dropped, the authority ending at a slash, backslash, `?` or `#`, and any user part
/// before the last `@` left out.
fn sign_in_host(url: &str) -> Option<String> {
    let url: String = url.trim().chars().filter(|c| !matches!(c, '\t' | '\n' | '\r')).collect();
    let (_, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '\\', '?', '#']).next()?;
    let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
    let host = if host_port.starts_with('[') { host_port.split_once(']').map(|(h, _)| format!("{h}]"))? } else { host_port.split(':').next()?.to_owned() };
    let host = host.to_ascii_lowercase();
    (!host.is_empty() && !host.chars().any(char::is_control)).then_some(host)
}

fn open_sign_in(s: &mut State, tx: &mut Tx, url: &str) {
    if !safe_sign_in(url) {
        s.toast("This sign in address is not a secure web address, so it was not opened.");
        return;
    }
    if let Err(e) = tx.open_url(url) {
        s.toast(e.to_string());
    }
}

/// Opens a sign in page the last message asked for.
pub fn poll(s: &mut State, tx: &mut Tx) -> bool {
    let Some(url) = page(s).open.take() else { return false };
    open_sign_in(s, tx, &url);
    true
}

/// Asks until the server holds a credential for this server, the attempt lapses, or it is
/// cancelled. The browser comes back to the server, not to this app, so nothing else says so.
fn wait_for_sign_in(c: &Client, id: &str, stop: &AtomicBool) -> Result<End, String> {
    let until = Instant::now() + SIGN_IN_TTL;
    loop {
        let wake = Instant::now() + SIGN_IN_EVERY;
        while Instant::now() < wake {
            if stop.load(Ordering::Relaxed) {
                return Ok(End::Stopped);
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if Instant::now() >= until {
            return Ok(End::Expired);
        }
        let status = c.mcp_status().map_err(data::err)?;
        match status.servers.iter().find(|x| x.id == id) {
            Some(x) if connected(x) => return Ok(End::Connected),
            Some(_) => {}
            None => return Ok(End::Stopped),
        }
    }
}

/// Whose servers these are: your own, plus team servers you sign in to yourself.
fn yours(servers: &[McpServer]) -> impl Iterator<Item = &McpServer> {
    servers.iter().filter(|x| (x.personal && x.mine) || (!x.personal && x.user_credential.is_some()))
}

fn per_member(x: &McpServer) -> bool {
    x.auth_type == "oauth" && x.credential_scope == "user"
}

fn connected(x: &McpServer) -> bool {
    if x.personal || per_member(x) {
        x.user_credential.as_ref().is_some_and(|c| c.connected)
    } else {
        x.org_credential.as_ref().is_some_and(|c| c.connected)
    }
}

/// What a row says under its address; none for a connected OAuth server.
fn status_line(x: &McpServer) -> Option<String> {
    let on = connected(x);
    match x.auth_type.as_str() {
        "none" => Some("No sign in needed.".into()),
        "api_key" if on => {
            let hint = if x.personal { x.user_credential.as_ref().and_then(|c| c.hint.clone()) } else { x.org_credential.as_ref().map(|c| c.hint.clone()) };
            Some(format!("Your key is stored: {}", hint.unwrap_or_default()))
        }
        "api_key" => Some("No key stored, so your runs do not get this server.".into()),
        _ if on => None,
        _ => Some("Not connected".into()),
    }
}

fn scope(x: &McpServer) -> &'static str {
    if x.personal {
        "personal"
    } else if x.credential_scope == "user" {
        "each member"
    } else {
        "team"
    }
}

fn key_draft<'a>(s: &'a mut State, id: &str) -> &'a mut TextEdit {
    page(s).keys.entry(id.to_owned()).or_insert_with(|| TextEdit::new(""))
}

fn act(s: &mut State, note: Option<&'static str>, work: impl FnOnce(&Client) -> bento_client::Result<()> + Send + 'static) {
    if page(s).busy {
        return;
    }
    page(s).busy = true;
    if !s.conn.spawn(move |c| Msg::Acted { note, result: work(&c).map_err(data::err) }) {
        page(s).busy = false;
    }
}

fn save_key(s: &mut State, id: &str) {
    let value = key_draft(s, id).text.trim().to_owned();
    if value.is_empty() || page(s).busy {
        return;
    }
    page(s).busy = true;
    let id = id.to_owned();
    if !s.conn.spawn(move |c| {
        let result = c.set_mcp_api_key(&id, &value).map_err(data::err);
        Msg::KeySaved { id, result }
    }) {
        page(s).busy = false;
    }
}

fn connect(s: &mut State, id: &str, name: &str) {
    if page(s).busy {
        return;
    }
    page(s).busy = true;
    page(s).waiting = None;
    let (id, name) = (id.to_owned(), name.to_owned());
    if !s.conn.spawn(move |c| {
        let result = c.start_mcp_connect(&id).map(|r| r.url).map_err(data::err);
        Msg::Started { id, name, result }
    }) {
        page(s).busy = false;
    }
}

fn set_enabled(s: &mut State, id: String, enabled: bool) {
    let patch = bento_client::McpServerPatch { enabled: Some(enabled), ..Default::default() };
    act(s, None, move |c| c.update_mcp_server(&id, &patch).map(drop));
}

fn search(s: &mut State) {
    let p = page(s);
    let q = p.query.text.trim().to_owned();
    p.search = q;
    p.catalog = None;
    p.category = None;
    load_catalog(s);
}

fn add_from_catalog(s: &mut State, entry: &bento_client::McpCatalogEntry) {
    // No questions: the server asks the MCP server itself how it authenticates.
    let input = bento_client::McpServerInput {
        name: entry.title.chars().take(120).collect(),
        slug: entry.slug.clone(),
        url: entry.url.clone(),
        transport: entry.transport.clone(),
        auth_type: None,
        credential_scope: None,
        personal: true,
        api_key_header: None,
    };
    act(s, None, move |c| c.create_mcp_server(&input));
}

pub fn view(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.mcp;
    form::edit_dialog(s, t, k, layer);
    confirm(s, k, layer);
    let out = col().w_full().gap(14.0).child(heading("MCP", "Give agents access to the tools and services they need.", t));
    let servers = match &p.servers {
        Load::Loading => return out.child(panel("mcp-servers", t).child(title_row("Existing connections", None, t)).child(state_line("Loading MCP servers.", t))),
        Load::Failed(e) => {
            return out.child(
                panel("mcp-servers", t)
                    .child(title_row("MCP servers", None, t))
                    .child(label("Could not reach the server, so this cannot list MCP servers.", 12.5, 450.0, t.failed).wrap())
                    .child(note(e.clone(), t).selectable(true))
                    .child(row().child(icons::button(&icons::RETRY, "Retry").variant(IconButtonVariant::Neutral).disabled(p.busy).on_press(reload).build(k).key("mcp-retry"))),
            );
        }
        Load::Ready(list) => list,
    };
    let mut mine = panel("mcp-servers", t)
        .child(title_row("Existing connections", None, t))
        .child(note("Servers your runs get, with the credentials you connect here. Every run you start uses them.", t));
    let mut any = false;
    for x in yours(servers) {
        any = true;
        mine = mine.child(server_row(s, x, t, k));
    }
    if !any {
        mine = mine.child(note("Nothing to connect yet.", t));
    }
    out.child(mine).child(catalog(s, t, k, layer))
}

fn chip(text: &str, t: &Tokens) -> El {
    row().h(18.0).px(7.0).radius(9.0).center_y().border(1.0, t.line).child(label(text.to_owned(), 11.0, 500.0, t.dim))
}

/// A service's monogram. Icons are third party files, so none is fetched or drawn here.
fn mark(title: &str, t: &Tokens) -> El {
    let letter = title.trim().chars().next().map_or('?', |c| c.to_ascii_uppercase());
    el().size(20.0, 20.0).radius(5.0).center().fill(t.raised).border(1.0, t.line).child(label(letter.to_string(), 11.0, 650.0, t.dim))
}

fn dot(x: &McpServer, needs_me: bool, t: &Tokens) -> El {
    let color = if !x.enabled {
        t.idle
    } else if x.auth_type == "none" || connected(x) {
        t.succeeded
    } else if needs_me {
        t.failed
    } else {
        t.idle
    };
    el().size(7.0, 7.0).radius(3.5).fill(color)
}

fn server_row(s: &State, x: &McpServer, t: &Tokens, k: &Kit) -> El {
    let p = &s.settings.mcp;
    let busy = p.busy;
    let on = connected(x);
    let needs_me = !on && x.auth_type != "none";
    let mut head = row().w_full().gap(8.0).center_y().child(dot(x, needs_me, t)).child(mark(&x.name, t)).child(label(x.name.clone(), 13.0, 600.0, t.text).truncate().shrink()).child(chip(scope(x), t));
    if !x.enabled {
        head = head.child(chip("off", t));
    }
    let mut info = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(head).child(mono(x.url.clone(), 11.5, t.faint).truncate().selectable(true));
    if let Some(line) = status_line(x) {
        info = info.child(label(line, 12.0, 450.0, if needs_me { t.failed } else { t.faint }).wrap().key(format!("mcp-status-{}", x.id)));
    }
    if x.auth_type == "api_key" {
        info = info.child(key_field(s, x, on, k));
    }
    let mut actions = row().w_full().gap(8.0).center_y().flex_wrap();
    if x.auth_type == "oauth" && !on {
        let (id, name) = (x.id.clone(), x.name.clone());
        actions = actions.child(Button::new("Connect").variant(ButtonVariant::Contrast).disabled(busy).on_press(move |s: &mut State| connect(s, &id, &name)).build(k).key(format!("mcp-connect-{}", x.id)));
    }
    if x.auth_type == "oauth" && on {
        let (id, title, user) = (x.id.clone(), format!("Disconnect {}?", x.name), per_member(x) || x.personal);
        actions = actions.child(
            Button::new("Disconnect")
                .variant(ButtonVariant::Ghost)
                .disabled(busy)
                .on_press(move |s: &mut State| {
                    page(s).confirm = Some(Confirm {
                        title: title.clone(),
                        description: "This drops the stored sign in. Agents lose this server on their next run until you connect it again. The server itself stays in the list.",
                        label: "Disconnect",
                        action: Pending::Disconnect { id: id.clone(), user },
                    })
                })
                .build(k)
                .key(format!("mcp-disconnect-{}", x.id)),
        );
    }
    let (id, enabled) = (x.id.clone(), x.enabled);
    actions = actions.child(
        Button::new(if x.enabled { "Disable" } else { "Enable" })
            .variant(ButtonVariant::Neutral)
            .disabled(busy)
            .on_press(move |s: &mut State| set_enabled(s, id.clone(), !enabled))
            .build(k)
            .key(format!("mcp-toggle-{}", x.id)),
    );
    let edited = x.clone();
    actions = actions.child(icons::button(&icons::EDIT, "Edit").disabled(busy).on_press(move |s: &mut State| form::open_edit(s, &edited)).build(k).key(format!("mcp-edit-{}", x.id)));
    let (id, title) = (x.id.clone(), format!("Remove {}?", x.name));
    actions = actions.child(
        icons::button(&icons::REMOVE, "Remove")
            .disabled(busy)
            .on_press(move |s: &mut State| {
                page(s).confirm = Some(Confirm {
                    title: title.clone(),
                    description: "This disconnects it and deletes its stored credentials. Agents lose the server on their next run.",
                    label: "Remove",
                    action: Pending::Remove(id.clone()),
                })
            })
            .build(k)
            .key(format!("mcp-remove-{}", x.id)),
    );
    let mut r = col().key(format!("mcp-server-{}", x.id)).w_full().gap(10.0).padding(12.0).radius(8.0).border(1.0, t.line).child(info).child(actions);
    if let Some(w) = p.waiting.as_ref().filter(|w| w.id == x.id) {
        r = r.child(waiting(w, t, k));
    }
    r
}

fn key_field(s: &State, x: &McpServer, on: bool, k: &Kit) -> El {
    let p = &s.settings.mcp;
    let empty = TextEdit::new("");
    let edit = p.keys.get(&x.id).unwrap_or(&empty);
    let revealed = p.revealed.contains(&x.id);
    let toggle = x.id.clone();
    let eye = IconButton::new(if revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if revealed { "Hide the key" } else { "Show the key" })
        .help(if revealed { "Hide" } else { "Show" })
        .on_press(move |s: &mut State| {
            let r = &mut page(s).revealed;
            if !r.remove(&toggle) {
                r.insert(toggle.clone());
            }
        })
        .build(k)
        .key(format!("mcp-reveal-{}", x.id));
    let (edit_id, submit_id, press_id) = (x.id.clone(), x.id.clone(), x.id.clone());
    let field = TextInput::new(edit)
        .label(format!("API key for {}", x.name))
        .placeholder(if on { "Replace your stored key" } else { "Paste the API key" })
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(revealed)
        .trailing(eye)
        .disabled(p.busy)
        .on_edit(move |s: &mut State| key_draft(s, &edit_id))
        .on_submit(move |s: &mut State, _: &mut Tx| save_key(s, &submit_id))
        .build(k)
        .key(format!("mcp-key-{}", x.id));
    row()
        .w_full()
        .gap(8.0)
        .center_y()
        .child(col().grow(1.0).shrink().child(field))
        .child(
            Button::new(if on { "Replace" } else { "Save" })
                .variant(ButtonVariant::Neutral)
                .disabled(p.busy || edit.text.trim().is_empty())
                .on_press(move |s: &mut State| save_key(s, &press_id))
                .build(k)
                .key(format!("mcp-key-save-{}", x.id)),
        )
}

fn waiting(w: &Waiting, t: &Tokens, k: &Kit) -> El {
    let url = w.url.clone();
    col()
        .key("mcp-waiting")
        .w_full()
        .gap(8.0)
        .padding(12.0)
        .radius(8.0)
        .fill(t.raised)
        .child(note(format!("Finish signing in to {} in your browser, then return to Bento. This updates once the sign in completes.", w.name), t))
        .children(w.host.clone().map(|host| row().key("mcp-waiting-host").gap(6.0).center_y().child(note("Sign in page opened on", t)).child(mono(host, 11.5, t.dim).selectable(true))))
        .child(
            row()
                .gap(8.0)
                .child(
                    Button::new("Open the sign in page again")
                        .variant(ButtonVariant::Neutral)
                        .on_press_tx(move |s: &mut State, tx: &mut Tx| open_sign_in(s, tx, &url))
                        .build(k)
                        .key("mcp-waiting-open"),
                )
                .child(Button::new("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut State| page(s).waiting = None).build(k).key("mcp-waiting-cancel")),
        )
}

fn pill(key: String, name: &str, on: bool, t: &Tokens) -> El {
    let c = row()
        .key(key)
        .h(26.0)
        .px(10.0)
        .radius(13.0)
        .center_y()
        .border(1.0, if on { t.dim } else { t.line })
        .role("button")
        .label(name.to_owned())
        .focusable(true)
        .child(label(name.to_owned(), 12.0, if on { 600.0 } else { 450.0 }, if on { t.text } else { t.dim }));
    if on { c.fill(t.raised) } else { c }
}

fn catalog(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.mcp;
    let busy = p.busy;
    let open = p.custom.is_some();
    let mut c = panel("mcp-catalog", t).child(title_row("Add a connection", None, t));
    let toggle = Button::new(if open { "← Browse the registry" } else { "Custom MCP" })
        .variant(ButtonVariant::Ghost)
        .on_press(|s: &mut State| {
            let p = page(s);
            p.custom = if p.custom.is_some() { None } else { Some(AddForm::default()) };
            s.settings.open_select = None;
        })
        .build(k)
        .key("mcp-custom");
    if open {
        c = c.child(row().child(toggle));
        return c.child(form::add_form(s, t, k, layer));
    }
    c = c.child(
        row()
            .center_y()
            .child(note("Servers published to the\u{a0}", t))
            .child(
                label("public MCP registry", 12.0, 500.0, t.dim)
                    .role("link")
                    .focusable(true)
                    .on_press_tx(|s: &mut State, tx: &mut Tx| {
                        if let Err(e) = tx.open_url(REGISTRY) {
                            s.toast(e.to_string());
                        }
                    })
                    .key("mcp-registry"),
            )
            .child(note(".", t)),
    );
    let field = TextInput::new(&p.query)
        .label("Search connections")
        .placeholder("Search connections, like Notion or Sentry")
        .width(None)
        .spellcheck(false)
        .on_edit(|s: &mut State| &mut page(s).query)
        .on_submit(|s: &mut State, _: &mut Tx| search(s))
        .build(k)
        .key("mcp-search");
    c = c.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(col().grow(1.0).shrink().child(field))
            .child(icons::button(&icons::SEARCH, "Search").variant(IconButtonVariant::Neutral).disabled(busy).on_press(search).build(k).key("mcp-search-go"))
            .child(toggle),
    );
    let Some(cat) = &p.catalog else { return c.child(state_line("Loading connections.", t)) };
    let mut pills = row().key("mcp-categories").w_full().gap(6.0).flex_wrap().child(pill("mcp-category-all".into(), "All", p.category.is_none(), t).on_press(|s: &mut State| page(s).category = None));
    for name in CATEGORIES.into_iter().filter(|n| cat.entries.iter().any(|e| e.category.as_deref() == Some(*n))) {
        pills = pills.child(pill(format!("mcp-category-{}", name.to_lowercase().replace(' ', "-")), name, p.category == Some(name), t).on_press(move |s: &mut State| {
            let p = page(s);
            p.category = if p.category == Some(name) { None } else { Some(name) };
        }));
    }
    c = c.child(pills);
    if !cat.reachable {
        return c.child(note("The connection registry could not be reached, so there is nothing to browse right now. You can still add a server by URL with Custom MCP.", t));
    }
    if cat.entries.is_empty() {
        return c.child(note("No connections match that search.", t));
    }
    for entry in cat.entries.iter().filter(|e| p.category.is_none() || e.category.as_deref() == p.category) {
        let mut head = row().w_full().gap(8.0).center_y().child(mark(&entry.title, t)).child(label(entry.title.clone(), 13.0, 600.0, t.text).truncate().shrink());
        if entry.featured {
            head = head.child(chip("featured", t));
        }
        if !entry.publisher.is_empty() {
            head = head.child(chip(&entry.publisher, t));
        }
        if entry.added {
            head = head.child(chip("added", t));
        }
        let mut info = col().grow(1.0).shrink().min_w(0.0).gap(4.0).child(head);
        if !entry.description.is_empty() {
            info = info.child(note(entry.description.clone(), t));
        }
        let picked = entry.clone();
        let add = Button::new(if entry.added { "✓" } else { "Add" })
            .variant(ButtonVariant::Neutral)
            .disabled(busy || entry.added)
            .on_press(move |s: &mut State| add_from_catalog(s, &picked))
            .build(k)
            .key(format!("mcp-add-{}", entry.slug));
        c = c.child(row().key(format!("mcp-entry-{}", entry.slug)).w_full().gap(10.0).py(4.0).center_y().child(info).child(add));
    }
    c
}

fn confirm(s: &State, k: &Kit, layer: &mut Vec<El>) {
    let p = &s.settings.mcp;
    let Some(c) = &p.confirm else { return };
    let busy = p.busy;
    let go = |s: &mut State| {
        let Some(c) = page(s).confirm.take() else { return };
        match c.action {
            Pending::Disconnect { id, user } => act(s, None, move |c| if user { c.disconnect_mcp_user_credential(&id) } else { c.disconnect_mcp_credential(&id) }),
            Pending::Remove(id) => act(s, None, move |c| c.delete_mcp_server(&id)),
        }
    };
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| page(s).confirm = None).build(k).key("mcp-confirm-cancel"))
        .child(Button::new(c.label).variant(ButtonVariant::Danger).disabled(busy).on_press(go).build(k).key("mcp-confirm-ok"));
    Dialog::new("mcp-confirm", c.title.clone())
        .description(c.description)
        .width(440.0)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(|s: &mut State| page(s).confirm = None)
        .child(buttons)
        .build(k, layer);
}

pub const SCENES: &[Scene] = &[
    ("settings/mcp", fixtures::filled),
    ("settings/mcp-empty", fixtures::empty),
    ("settings/mcp-loading", fixtures::loading),
    ("settings/mcp-failed", fixtures::failed),
    ("settings/mcp-catalog-loading", fixtures::catalog_loading),
    ("settings/mcp-unreachable", fixtures::unreachable),
    ("settings/mcp-no-match", fixtures::no_match),
    ("settings/mcp-custom", fixtures::custom),
    ("settings/mcp-custom-key", fixtures::custom_key),
    ("settings/mcp-edit", fixtures::edit),
    ("settings/mcp-edit-refused", fixtures::edit_refused),
    ("settings/mcp-remove", fixtures::remove),
    ("settings/mcp-disconnect", fixtures::disconnect),
    ("settings/mcp-waiting", fixtures::waiting),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_web_page_is_opened_for_sign_in() {
        for ok in ["https://auth.example.com/authorize?x=1", "HTTPS://auth.example.com", "http://localhost:4000/authorize", "http://127.0.0.1/a", "http://[::1]:9/a"] {
            assert!(safe_sign_in(ok), "{ok}");
        }
        for bad in ["http://auth.example.com/authorize", "http://localhost.example.com/a", "http://user@127.0.0.1/a", "mailto:a@example.com", "file:///etc/hosts", "x-app://open", ""] {
            assert!(!safe_sign_in(bad), "{bad}");
        }
    }

    #[test]
    fn the_waiting_note_names_the_host_the_browser_goes_to() {
        let cases = [
            ("https://Auth.Example.com/authorize?x=1", Some("auth.example.com")),
            ("https://auth.example.com:8443/a", Some("auth.example.com")),
            ("http://127.0.0.1:47999/authorize", Some("127.0.0.1")),
            ("http://[::1]:9/a", Some("[::1]")),
            ("https://good.example@evil.example/a", Some("evil.example")),
            ("https://evil.example\\@good.example/a", Some("evil.example")),
            ("https://ev\nil.example/a", Some("evil.example")),
            ("https://auth.example.com#@other.example", Some("auth.example.com")),
            ("https:///nothing", None),
            ("not a url", None),
        ];
        for (url, host) in cases {
            assert_eq!(sign_in_host(url).as_deref(), host, "{url}");
        }
        let w = Waiting::new("a".into(), "A".into(), "https://sso.example.com/start".into());
        assert_eq!(w.host.as_deref(), Some("sso.example.com"));
        assert_eq!(Waiting::new("a".into(), "A".into(), "http://evil.example/a".into()).host, None);
    }

    fn server(v: serde_json::Value) -> McpServer {
        serde_json::from_value(v).expect("server shape")
    }

    #[test]
    fn rows_say_what_the_console_says() {
        let base = serde_json::json!({"id": "a", "name": "Docs", "slug": "docs", "url": "https://example.com/mcp", "transport": "http",
            "authType": "api_key", "credentialScope": "user", "personal": true, "mine": true, "enabled": true,
            "userCredential": {"connected": false, "hint": null}});
        let x = server(base.clone());
        assert_eq!(status_line(&x).as_deref(), Some("No key stored, so your runs do not get this server."));
        let mut v = base.clone();
        v["userCredential"] = serde_json::json!({"connected": true, "hint": "••••0000"});
        assert_eq!(status_line(&server(v)).as_deref(), Some("Your key is stored: ••••0000"));
        let mut v = base.clone();
        v["authType"] = "oauth".into();
        v["userCredential"] = serde_json::json!({"connected": true, "hint": null});
        assert_eq!(status_line(&server(v)), None);
        let mut v = base;
        v["authType"] = "none".into();
        assert_eq!(status_line(&server(v)).as_deref(), Some("No sign in needed."));
    }

    #[test]
    fn local_mode_lists_only_what_is_yours_to_connect() {
        let row = |id: &str, personal: bool, mine: bool, user: bool| {
            let mut v = serde_json::json!({"id": id, "name": id, "slug": id, "url": "https://example.com", "transport": "http",
                "authType": "oauth", "credentialScope": "org", "personal": personal, "mine": mine, "enabled": true});
            if user {
                v["userCredential"] = serde_json::json!({"connected": false, "hint": null});
            }
            server(v)
        };
        let list = [row("own", true, true, true), row("team", false, false, false), row("member", false, false, true)];
        let ids: Vec<&str> = yours(&list).map(|x| x.id.as_str()).collect();
        assert_eq!(ids, ["own", "member"]);
    }
}
