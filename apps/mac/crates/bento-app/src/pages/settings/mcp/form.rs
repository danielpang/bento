//! Adding a server by URL, as the console's personal Custom MCP form, and editing one.

use bento_client::{McpServer, McpServerInput, McpServerPatch};
use rune::{El, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Collapsible, Dialog, Field, Kit, RadioGroup, RadioItem, Select, SelectAppearance, TextInput};

use super::{Msg, page};
use crate::data;
use crate::screens::parts::key;
use crate::metal;
use crate::pages::settings::toggle_select;
use crate::state::State;
use crate::theme::{Tokens, label};

/// `PERSONAL_CHOICES`: (label, authType).
const AUTH: [(&str, &str); 3] = [("Sign in", "oauth"), ("API key", "api_key"), ("No auth", "none")];

const TRANSPORTS: [(&str, &str); 2] = [("Streamable HTTP", "http"), ("SSE (older servers)", "sse")];
const DEFAULT_HEADER: &str = "Authorization";

pub struct AddForm {
    pub name: TextEdit,
    pub url: TextEdit,
    pub auth: &'static str,
    pub slug: TextEdit,
    /// Once the tool name is typed, the name no longer fills it.
    pub slug_touched: bool,
    pub transport: &'static str,
    pub header: TextEdit,
    pub advanced: bool,
}

impl Default for AddForm {
    fn default() -> Self {
        AddForm {
            name: TextEdit::new(""),
            url: TextEdit::new(""),
            auth: AUTH[0].1,
            slug: TextEdit::new(""),
            slug_touched: false,
            transport: "http",
            header: TextEdit::new(DEFAULT_HEADER),
            advanced: false,
        }
    }
}

pub struct EditForm {
    pub id: String,
    pub title: String,
    pub auth: String,
    pub name: TextEdit,
    pub url: TextEdit,
    pub transport: &'static str,
    pub header: TextEdit,
    was: McpServer,
    pub error: Option<String>,
}

/// The console's `deriveSlug`.
pub fn derive_slug(from: &str) -> String {
    let mut out = String::new();
    let mut gap = false;
    for ch in from.to_lowercase().chars() {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            if gap && !out.is_empty() {
                out.push('-');
            }
            gap = false;
            out.push(ch);
        } else {
            gap = true;
        }
    }
    out.chars().take(64).collect::<String>().trim_end_matches('-').to_owned()
}

fn add(s: &mut State) -> &mut AddForm {
    page(s).custom.get_or_insert_with(AddForm::default)
}

fn edit(s: &mut State) -> &mut EditForm {
    page(s).edit.as_mut().expect("the editor is open")
}

fn transport_label(id: &str) -> &'static str {
    TRANSPORTS.iter().find(|(_, v)| *v == id).map_or(TRANSPORTS[0].0, |(l, _)| l)
}

fn transport_id(name: &str) -> &'static str {
    TRANSPORTS.iter().find(|(l, _)| *l == name).map_or("http", |(_, v)| v)
}

fn add_ready(s: &State, f: &AddForm) -> bool {
    !s.settings.mcp.busy && !f.name.text.trim().is_empty() && !slug_of(f).is_empty() && !f.url.text.trim().is_empty()
}

fn submit_add(s: &mut State) {
    let Some(f) = s.settings.mcp.custom.as_ref() else { return };
    if !add_ready(s, f) {
        return;
    }
    let header = f.header.text.trim();
    let input = McpServerInput {
        name: f.name.text.trim().to_owned(),
        slug: slug_of(f),
        url: f.url.text.trim().to_owned(),
        transport: f.transport.to_owned(),
        auth_type: Some(f.auth.to_owned()),
        credential_scope: Some("user".into()),
        personal: true,
        api_key_header: (!header.is_empty() && header != DEFAULT_HEADER).then(|| header.to_owned()),
    };
    page(s).busy = true;
    if !s.conn.spawn(move |c| Msg::Added(c.create_mcp_server(&input).map_err(data::err))) {
        page(s).busy = false;
    }
}

fn transport_select(s: &State, id: &'static str, current: &str, busy: bool, k: &Kit, layer: &mut Vec<El>, pick: fn(&mut State, &'static str)) -> El {
    let labels: Vec<&str> = TRANSPORTS.iter().map(|(l, _)| *l).collect();
    let select = Select::new(id, &labels)
        .current(Some(transport_label(current)))
        .label("Transport")
        .appearance(SelectAppearance::Field)
        .fill()
        .disabled(busy)
        .open(s.settings.open_select == Some(id))
        .on_toggle(move |s: &mut State| toggle_select(s, id))
        .on_close(|s: &mut State| s.settings.open_select = None)
        .on_choose(move |s: &mut State, v: &str, _: &mut Tx| {
            s.settings.open_select = None;
            pick(s, transport_id(v));
        })
        .build(k, layer);
    Field::new().label("Transport").control(select).build(k)
}

/// `id` is (label, key).
fn text_field((name, key_name): (&'static str, &'static str), placeholder: &'static str, edit: &TextEdit, busy: bool, k: &Kit, on_edit: fn(&mut State) -> &mut TextEdit, on_submit: fn(&mut State)) -> El {
    Field::new()
        .label(name)
        .control(
            TextInput::new(edit)
                .label(name)
                .placeholder(placeholder)
                .width(None)
                .spellcheck(false)
                .disabled(busy)
                .on_edit(on_edit)
                .on_submit(move |s: &mut State, _: &mut Tx| on_submit(s))
                .build(k)
                .key(key_name),
        )
        .build(k)
}

fn add_name(s: &mut State) -> &mut TextEdit {
    &mut add(s).name
}
fn add_url(s: &mut State) -> &mut TextEdit {
    &mut add(s).url
}
fn add_header(s: &mut State) -> &mut TextEdit {
    &mut add(s).header
}
fn add_slug(s: &mut State) -> &mut TextEdit {
    let f = add(s);
    if !f.slug_touched {
        f.slug = TextEdit::new(derive_slug(&f.name.text));
        f.slug_touched = true;
    }
    &mut f.slug
}

/// What the tool name is: filled from the name until it is typed, and always a slug the
/// server accepts.
fn slug_of(f: &AddForm) -> String {
    derive_slug(if f.slug_touched { &f.slug.text } else { &f.name.text })
}

/// The form inside the catalog card.
pub fn add_form(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let Some(f) = &s.settings.mcp.custom else { return col() };
    let busy = s.settings.mcp.busy;
    let fields = row()
        .w_full()
        .gap(10.0)
        .child(col().grow(1.0).shrink().child(text_field(("Name", "mcp-name"), "Notion, Sentry", &f.name, busy, k, add_name, submit_add)))
        .child(col().grow(1.0).shrink().child(text_field(("URL", "mcp-url"), "https://example.com/mcp", &f.url, busy, k, add_url, submit_add)));
    let mut auth = RadioGroup::new().label("Auth").disabled(busy);
    for (name, id) in AUTH {
        auth = auth.item(RadioItem::new(name, f.auth == id).on_select(move |s: &mut State| add(s).auth = id));
    }
    let mut advanced = Collapsible::new("Advanced", f.advanced).ghost().arrow_always().on_toggle(|s: &mut State| {
        let f = add(s);
        f.advanced ^= true;
    });
    if f.advanced {
        let shown = if f.slug_touched { f.slug.clone() } else { TextEdit::new(slug_of(f)) };
        let mut extra = row()
            .w_full()
            .gap(10.0)
            .child(col().grow(1.0).shrink().child(text_field(("Tool name", "mcp-slug"), "the name agents see", &shown, busy, k, add_slug, submit_add)))
            .child(col().grow(1.0).shrink().child(transport_select(s, "mcp-transport", f.transport, busy, k, layer, |s, v| add(s).transport = v)));
        if f.auth == "api_key" {
            extra = extra.child(col().grow(1.0).shrink().child(text_field(("Header", "mcp-header"), "normally Authorization", &f.header, busy, k, add_header, submit_add)));
        }
        advanced = advanced.child(extra);
    }
    let ready = add_ready(s, f);
    col()
        .key("mcp-add-form")
        .w_full()
        .gap(12.0)
        .child(fields)
        .child(auth.build(k).key("mcp-auth"))
        .child(advanced.build(k).key("mcp-advanced"))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(spacer())
                .child(Button::new("Cancel").variant(ButtonVariant::Ghost).on_press(|s: &mut State| page(s).custom = None).build(k).key("mcp-add-cancel"))
                .child(key("Add server", metal::KEY, t, ready.then_some(|s: &mut State, _: &mut Tx| submit_add(s))).key("mcp-add-server")),
        )
}

pub fn open_edit(s: &mut State, x: &McpServer) {
    page(s).edit = Some(EditForm {
        id: x.id.clone(),
        title: format!("Edit {}", x.name),
        auth: x.auth_type.clone(),
        name: TextEdit::new(&x.name),
        url: TextEdit::new(&x.url),
        transport: transport_id(transport_label(&x.transport)),
        header: TextEdit::new(if x.api_key_header.is_empty() { DEFAULT_HEADER } else { &x.api_key_header }),
        was: x.clone(),
        error: None,
    });
}

fn patch(f: &EditForm) -> McpServerPatch {
    let changed = |now: &str, was: &str| (now != was).then(|| now.to_owned());
    McpServerPatch {
        name: changed(f.name.text.trim(), &f.was.name),
        url: changed(f.url.text.trim(), &f.was.url),
        transport: changed(f.transport, &f.was.transport),
        enabled: None,
        api_key_header: if f.auth == "api_key" { changed(f.header.text.trim(), &f.was.api_key_header) } else { None },
    }
}

fn edit_ready(s: &State, f: &EditForm) -> bool {
    !s.settings.mcp.busy && !f.name.text.trim().is_empty() && !f.url.text.trim().is_empty() && (f.auth != "api_key" || !f.header.text.trim().is_empty())
}

fn submit_edit(s: &mut State) {
    let Some(f) = s.settings.mcp.edit.as_ref() else { return };
    if !edit_ready(s, f) {
        return;
    }
    let (id, body) = (f.id.clone(), patch(f));
    if body.name.is_none() && body.url.is_none() && body.transport.is_none() && body.api_key_header.is_none() {
        page(s).edit = None;
        return;
    }
    page(s).busy = true;
    edit(s).error = None;
    if !s.conn.spawn(move |c| Msg::Edited(c.update_mcp_server(&id, &body).map(|r| r.reconnect_required).map_err(data::err))) {
        page(s).busy = false;
    }
}

fn close_edit(s: &mut State) {
    page(s).edit = None;
    s.settings.open_select = None;
}

fn edit_name(s: &mut State) -> &mut TextEdit {
    &mut edit(s).name
}
fn edit_url(s: &mut State) -> &mut TextEdit {
    &mut edit(s).url
}
fn edit_header(s: &mut State) -> &mut TextEdit {
    &mut edit(s).header
}

pub fn edit_dialog(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let Some(f) = &s.settings.mcp.edit else { return };
    let busy = s.settings.mcp.busy;
    let mut body = col()
        .key("mcp-edit-body")
        .w_full()
        .px(16.0)
        .gap(14.0)
        .child(text_field(("Name", "mcp-edit-name"), "Notion, Sentry", &f.name, busy, k, edit_name, submit_edit))
        .child(text_field(("URL", "mcp-edit-url"), "https://example.com/mcp", &f.url, busy, k, edit_url, submit_edit))
        .child(transport_select(s, "mcp-edit-transport", f.transport, busy, k, layer, |s, v| edit(s).transport = v));
    if f.auth == "api_key" {
        body = body.child(text_field(("Header", "mcp-edit-header"), "normally Authorization", &f.header, busy, k, edit_header, submit_edit));
    }
    if let Some(e) = &f.error {
        body = body.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("mcp-edit-error"));
    }
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(close_edit).build(k).key("mcp-edit-cancel"))
        .child(Button::new("Save changes").variant(ButtonVariant::Contrast).disabled(!edit_ready(s, f)).on_press(submit_edit).build(k).key("mcp-edit-save"));
    Dialog::new("mcp-editor", f.title.clone())
        .description("A new address drops the stored credentials, so you connect again.")
        .width(520.0)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(close_edit)
        .child(body)
        .child(buttons)
        .build(k, layer);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slugs_follow_the_console() {
        assert_eq!(derive_slug("Notion"), "notion");
        assert_eq!(derive_slug("  My Docs!! Server "), "my-docs-server");
        assert_eq!(derive_slug("--A__b--"), "a-b");
        assert_eq!(derive_slug(&"x".repeat(80)).len(), 64);
    }
}
