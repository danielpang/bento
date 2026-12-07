//! The Providers section of Settings: custom model providers, a person's own endpoint (a base
//! URL, a protocol and its models) and the key agents spend on it. Beta only, as in the
//! console. A saved key is never shown again; the server returns a masked hint.

mod fixtures;

use std::collections::{HashMap, HashSet};

use bento_client::{CustomProvider, CustomProviderInput, CustomProviderList, CustomProviderModel};
use rune::{El, ScrollSpec, TextEdit, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Dialog, Field, IconButton, IconButtonVariant, Kit, Select, SelectAppearance, TextArea, TextInput};

use super::{Load, heading, note, panel, state_line, title_row, toggle_select};
use crate::icons;
use crate::data;
use crate::metal;
use crate::pages::Scene;
use crate::screens::parts::key;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

/// (protocol, label), as the console's protocol select.
const PROTOCOLS: [(&str, &str); 3] = [("openai", "OpenAI Chat Completions"), ("openai-responses", "OpenAI Responses"), ("anthropic", "Anthropic Messages")];

const SELECT: &str = "provider-protocol";

/// Which dialog is asking: a provider, or its key.
pub enum Removing {
    Provider { id: String, name: String },
    Key { id: String, name: String },
}

#[derive(Default)]
pub struct Page {
    pub list: Load<Vec<CustomProvider>>,
    pub can_manage: bool,
    /// The add dialog is open.
    pub adding: bool,
    /// The provider in the edit dialog; none adds a new one.
    pub editing: Option<String>,
    pub name: TextEdit,
    pub slug: TextEdit,
    /// An index into `PROTOCOLS`.
    pub protocol: usize,
    pub base_url: TextEdit,
    pub models: TextEdit,
    pub busy: bool,
    pub removing: Option<Removing>,
    /// Key drafts per provider id.
    pub keys: HashMap<String, TextEdit>,
    pub revealed: HashSet<String>,
}

pub enum Msg {
    Listed(Result<CustomProviderList, String>),
    BetaOff,
    Saved { edited: bool, result: Result<(), String> },
    Removed(Result<(), String>),
    KeySaved { id: String, result: Result<(), String> },
}

fn page(s: &mut State) -> &mut Page {
    &mut s.settings.providers
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Listed(r) => {
            let p = page(s);
            if let Ok(l) = &r {
                p.can_manage = l.can_manage;
            }
            p.list = r.map(|l| l.providers).into();
        }
        Msg::BetaOff => page(s).list = Load::Loading,
        Msg::Saved { edited, result } => {
            page(s).busy = false;
            match result {
                Ok(()) => {
                    reset(s);
                    s.toast(if edited { "Provider updated" } else { "Provider added" });
                    load(s);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::Removed(result) => {
            page(s).busy = false;
            match result {
                Ok(()) => {
                    if let Some(Removing::Provider { .. }) = page(s).removing.take() {
                        reset(s);
                    }
                    load(s);
                }
                Err(e) => s.toast(e),
            }
        }
        Msg::KeySaved { id, result } => {
            page(s).busy = false;
            match result {
                Ok(()) => {
                    let p = page(s);
                    p.keys.remove(&id);
                    p.revealed.remove(&id);
                    s.toast("Personal API key saved");
                    load(s);
                }
                Err(e) => s.toast(e),
            }
        }
    }
}

/// The routes answer only with beta on, so the flag is asked first and nothing else is
/// called without it.
pub fn enter(s: &mut State) {
    let p = page(s);
    p.list = Load::Loading;
    p.busy = false;
    p.removing = None;
    reset(s);
    s.conn.spawn(|c| match c.flags() {
        Ok(f) if f.beta_testers => Msg::Listed(c.list_custom_providers().map_err(data::err)),
        _ => Msg::BetaOff,
    });
}

impl From<Msg> for data::Msg {
    fn from(m: Msg) -> Self {
        data::Msg::Settings(super::Msg::Providers(m))
    }
}

fn load(s: &mut State) {
    s.conn.spawn(|c| Msg::Listed(c.list_custom_providers().map_err(data::err)));
}

fn reset(s: &mut State) {
    let p = page(s);
    p.adding = false;
    p.editing = None;
    p.name = TextEdit::default();
    p.slug = TextEdit::default();
    p.protocol = 0;
    p.base_url = TextEdit::default();
    p.models = TextEdit::default();
    if s.settings.open_select == Some(SELECT) {
        s.settings.open_select = None;
    }
}

fn edit(s: &mut State, provider: &CustomProvider) {
    let lines: Vec<String> = provider.models.iter().map(|m| format!("{} | {}", m.id, m.name)).collect();
    let p = page(s);
    p.adding = false;
    p.editing = Some(provider.id.clone());
    p.name = TextEdit::new(&provider.name);
    p.slug = TextEdit::new(&provider.slug);
    p.protocol = PROTOCOLS.iter().position(|(id, _)| *id == provider.protocol).unwrap_or(0);
    p.base_url = TextEdit::new(&provider.base_url);
    p.models = TextEdit::new(lines.join("\n"));
}

/// `model-id | Display name` per line; a line with no name shows its id.
fn parse_models(text: &str) -> Vec<CustomProviderModel> {
    text.lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| {
            let (id, name) = l.split_once('|').unwrap_or((l, ""));
            let id = id.trim().to_owned();
            let name = name.trim();
            CustomProviderModel { name: if name.is_empty() { id.clone() } else { name.to_owned() }, id }
        })
        .collect()
}

fn draft(p: &Page) -> Option<CustomProviderInput> {
    let input = CustomProviderInput {
        slug: p.slug.text.trim().to_owned(),
        name: p.name.text.trim().to_owned(),
        protocol: PROTOCOLS[p.protocol.min(PROTOCOLS.len() - 1)].0.to_owned(),
        base_url: p.base_url.text.trim().to_owned(),
        models: parse_models(&p.models.text),
    };
    let complete = !input.slug.is_empty() && !input.name.is_empty() && !input.base_url.is_empty() && !input.models.is_empty();
    complete.then_some(input)
}

fn save(s: &mut State) {
    if page(s).busy {
        return;
    }
    let Some(input) = draft(page(s)) else {
        s.toast("Enter an ID, name, base URL, and at least one model.");
        return;
    };
    let editing = page(s).editing.clone();
    page(s).busy = true;
    let sent = s.conn.spawn(move |c| {
        let result = match &editing {
            Some(id) => c.update_custom_provider(id, &input),
            None => c.create_custom_provider(&input),
        };
        Msg::Saved { edited: editing.is_some(), result: result.map(drop).map_err(data::err) }
    });
    if !sent {
        page(s).busy = false;
    }
}

fn remove(s: &mut State) {
    let work = match &page(s).removing {
        Some(Removing::Provider { id, .. }) => (id.clone(), true),
        Some(Removing::Key { id, .. }) => (id.clone(), false),
        None => return,
    };
    page(s).busy = true;
    let sent = s.conn.spawn(move |c| {
        let (id, provider) = work;
        let result = if provider { c.delete_custom_provider(&id) } else { c.delete_custom_provider_key(&id) };
        Msg::Removed(result.map_err(data::err))
    });
    if !sent {
        page(s).busy = false;
    }
}

fn key_input<'a>(s: &'a mut State, id: &str) -> &'a mut TextEdit {
    page(s).keys.entry(id.to_owned()).or_default()
}

fn save_key(s: &mut State, id: &str) {
    let value = key_input(s, id).text.trim().to_owned();
    if value.is_empty() || page(s).busy {
        return;
    }
    page(s).busy = true;
    let id = id.to_owned();
    if !s.conn.spawn(move |c| {
        let result = c.save_custom_provider_key(&id, &value).map(drop).map_err(data::err);
        Msg::KeySaved { id, result }
    }) {
        page(s).busy = false;
    }
}

pub fn view(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.providers;
    let mut c = col().w_full().gap(14.0).child(heading("Providers", "", t));
    let list = match &p.list {
        Load::Loading => return c.child(panel("providers-list", t).child(state_line("Loading custom providers.", t))),
        Load::Failed(e) => {
            return c.child(
                panel("providers-list", t)
                    .child(label("Could not load custom providers.", 12.5, 450.0, t.failed).wrap())
                    .child(note(e.clone(), t).selectable(true)),
            );
        }
        Load::Ready(list) => list,
    };
    c = c.child(definitions(s, list, t, k));
    for provider in list {
        c = c.child(key_field(s, provider, t, k));
    }
    form(s, t, k, layer);
    confirm(s, k, layer);
    c
}

/// Opens the add dialog with an empty form.
fn open_new(s: &mut State) {
    reset(s);
    let p = page(s);
    p.name.focused = true;
    p.adding = true;
}

fn definitions(s: &State, list: &[CustomProvider], t: &Tokens, k: &Kit) -> El {
    let p = &s.settings.providers;
    let busy = p.busy;
    let add = p.can_manage.then(|| {
        icons::button(&icons::PLUS, "Add provider").variant(IconButtonVariant::Neutral).disabled(busy).on_press(open_new).build(k).key("provider-add")
    });
    let mut panel = panel("providers-list", t)
        .child(title_row("Your providers", add, t))
        .child(note("OpenAI Chat Completions, OpenAI Responses, or Anthropic Messages endpoints.", t));
    if list.is_empty() {
        panel = panel.child(note("No custom providers yet.", t).key("providers-empty"));
    }
    for provider in list {
        let mut r = row().key(format!("custom-provider-{}", provider.id)).w_full().py(4.0).gap(10.0).center_y().child(
            col()
                .grow(1.0)
                .shrink()
                .gap(2.0)
                .child(
                    row()
                        .w_full()
                        .gap(6.0)
                        .center_y()
                        .child(label(provider.name.clone(), 13.0, 600.0, t.text).truncate().shrink())
                        .child(mono(format!("({}, {})", provider.slug, provider.protocol), 11.5, t.faint).truncate().shrink()),
                )
                .child(mono(format!("{} · {} model{}", provider.base_url, provider.models.len(), if provider.models.len() == 1 { "" } else { "s" }), 11.5, t.faint).truncate()),
        );
        if p.can_manage {
            let edited = provider.clone();
            let (id, name) = (provider.id.clone(), provider.name.clone());
            r = r
                .child(
                    icons::button(&icons::EDIT, "Edit")
                        .disabled(busy)
                        .on_press(move |s: &mut State| edit(s, &edited))
                        .build(k)
                        .key(format!("custom-provider-edit-{}", provider.id)),
                )
                .child(
                    icons::button(&icons::REMOVE, "Remove")
                        .disabled(busy)
                        .on_press(move |s: &mut State| page(s).removing = Some(Removing::Provider { id: id.clone(), name: name.clone() }))
                        .build(k)
                        .key(format!("custom-provider-remove-{}", provider.id)),
                );
        }
        panel = panel.child(r);
    }
    if !p.can_manage {
        return panel.child(note(
            "Only organization owners and admins can manage provider definitions and shared keys. You can manage your own keys below.",
            t,
        ));
    }
    panel
}

/// The add or edit dialog, while one is open.
fn form(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) {
    let p = &s.settings.providers;
    if !p.can_manage || !(p.adding || p.editing.is_some()) {
        return;
    }
    let busy = p.busy;
    let editing = p.editing.is_some();
    let go = |s: &mut State, _: &mut Tx| save(s);
    let text = |edit: &TextEdit, name: &str, placeholder: &str, key: &str, field: fn(&mut State) -> &mut TextEdit| {
        TextInput::new(edit)
            .label(name)
            .placeholder(placeholder)
            .width(None)
            .spellcheck(false)
            .disabled(busy)
            .on_edit(field)
            .on_submit(go)
            .build(k)
            .key(key.to_owned())
    };
    let name = Field::new().label("Name").control(text(&p.name, "Name", "My inference service", "provider-name", |s| &mut page(s).name)).build(k);
    let slug = Field::new()
        .label("Provider ID")
        .control(
            TextInput::new(&p.slug)
                .label("Provider ID")
                .placeholder("my-provider")
                .width(None)
                .spellcheck(false)
                .disabled(busy || editing)
                .on_edit(|s: &mut State| &mut page(s).slug)
                .on_submit(go)
                .build(k)
                .key("provider-slug"),
        )
        .build(k);
    let labels: Vec<&str> = PROTOCOLS.iter().map(|(_, l)| *l).collect();
    let protocol = Select::new(SELECT, &labels)
        .current(Some(PROTOCOLS[p.protocol.min(PROTOCOLS.len() - 1)].1))
        .label("Protocol")
        .appearance(SelectAppearance::Field)
        .fill()
        .menu_width(260.0)
        .disabled(busy)
        .open(s.settings.open_select == Some(SELECT))
        .on_toggle(|s: &mut State| toggle_select(s, SELECT))
        .on_close(|s: &mut State| s.settings.open_select = None)
        .on_choose(|s: &mut State, v: &str, _: &mut Tx| {
            s.settings.open_select = None;
            if let Some(i) = PROTOCOLS.iter().position(|(_, l)| *l == v) {
                page(s).protocol = i;
            }
        })
        .build(k, layer);
    let base_url = Field::new()
        .label("Base URL")
        .control(text(&p.base_url, "Base URL", "https://api.example.com/v1", "provider-base-url", |s| &mut page(s).base_url))
        .build(k);
    let models = Field::new()
        .label("Models, one per line")
        .control(
            TextArea::new(&p.models)
                .label("Models, one per line")
                .placeholder("model-id | Display name")
                .width(None)
                .auto_grow(4, 10)
                .spellcheck(false)
                .disabled(busy)
                .on_edit(|s: &mut State| &mut page(s).models)
                .build(k)
                .key("provider-models"),
        )
        .build(k);
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(reset).build(k).key("provider-cancel"))
        .child(key(if editing { "Save changes" } else { "Add provider" }, metal::KEY, t, (!busy).then_some(go)).key("provider-save"));
    let body = col()
        .key("provider-form")
        .w_full()
        .px(16.0)
        .gap(12.0)
        .child(name)
        .child(col().w_full().gap(6.0).child(slug).child(note("Used in model IDs such as my-provider/my-model.", t)))
        .child(Field::new().label("Protocol").control(protocol).build(k))
        .child(base_url)
        .child(col().w_full().gap(6.0).child(models).child(note("Use the API model ID, optionally followed by | and a display name.", t)));
    Dialog::new("provider-editor", if editing { "Edit provider" } else { "Add provider" })
        .width(480.0)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(reset)
        .child(col().key("provider-editor-body").w_full().shrink().min_h(0.0).scroll(ScrollSpec::default()).child(body))
        .child(buttons)
        .build(k, layer);
}

/// Local mode has no organization, so the key is always the person's own.
fn key_field(s: &State, provider: &CustomProvider, t: &Tokens, k: &Kit) -> El {
    let p = &s.settings.providers;
    let busy = p.busy;
    let id = provider.id.clone();
    let title = format!("{}: Your API key", provider.name);
    let mut f = panel(&format!("custom-provider-key-{id}"), t)
        .child(title_row(&title, None, t))
        .child(note("Only you can use this key. Your stage runs use it before a shared key.", t));
    if provider.has_api_key {
        f = f.child(note("A shared organization key is also available.", t));
    }
    let saved = provider.has_personal_api_key;
    f = if saved {
        let (rid, name) = (id.clone(), provider.name.clone());
        f.child(
            row()
                .key(format!("custom-provider-saved-{id}"))
                .w_full()
                .px(10.0)
                .py(4.0)
                .gap(8.0)
                .radius(7.0)
                .center_y()
                .fill(t.raised)
                .child(mono(format!("Saved {}", provider.personal_key_hint.clone().unwrap_or_default()), 12.0, t.dim).shrink())
                .child(spacer())
                .child(
                    icons::button(&icons::REMOVE, "Remove")
                        .disabled(busy)
                        .on_press(move |s: &mut State| page(s).removing = Some(Removing::Key { id: rid.clone(), name: name.clone() }))
                        .build(k)
                        .key(format!("custom-provider-key-remove-{id}")),
                ),
        )
    } else {
        f.child(note("Not set. Runs using this provider need a key.", t))
    };
    let empty = TextEdit::default();
    let edit = p.keys.get(&id).unwrap_or(&empty);
    let revealed = p.revealed.contains(&id);
    let (eid, iid, sid, bid) = (id.clone(), id.clone(), id.clone(), id.clone());
    let eye = IconButton::new(if revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if revealed { format!("Hide {title}") } else { format!("Show {title}") })
        .help(if revealed { "Hide" } else { "Show" })
        .on_press(move |s: &mut State| {
            let r = &mut page(s).revealed;
            if !r.remove(&eid) {
                r.insert(eid.clone());
            }
        })
        .build(k)
        .key(format!("custom-provider-key-reveal-{id}"));
    let field = TextInput::new(edit)
        .label(title.clone())
        .placeholder("Paste the key")
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(revealed)
        .trailing(eye)
        .disabled(busy)
        .on_edit(move |s: &mut State| key_input(s, &iid))
        .on_submit(move |s: &mut State, _: &mut Tx| save_key(s, &sid))
        .build(k)
        .key(format!("custom-provider-key-input-{id}"));
    let ready = !busy && !edit.text.trim().is_empty();
    f.child(
        row()
            .w_full()
            .gap(8.0)
            .center_y()
            .child(col().grow(1.0).shrink().child(field))
            .child(
                Button::new(if saved { "Replace" } else { "Save" })
                    .variant(ButtonVariant::Neutral)
                    .disabled(!ready)
                    .on_press_tx(move |s: &mut State, _: &mut Tx| save_key(s, &bid))
                    .build(k)
                    .key(format!("custom-provider-key-save-{id}")),
            ),
    )
}

fn confirm(s: &State, k: &Kit, layer: &mut Vec<El>) {
    let p = &s.settings.providers;
    let Some(r) = &p.removing else { return };
    let (title, description) = match r {
        Removing::Provider { name, .. } => (
            format!("Remove {name}?"),
            "Agents using this provider will stop running until another provider is selected. This provider ID cannot be reused.",
        ),
        Removing::Key { name, .. } => (format!("Remove your {name} API key?"), "Agents using this provider stop running until a key is saved again."),
    };
    let busy = p.busy;
    let close = |s: &mut State| page(s).removing = None;
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(close).build(k).key("provider-confirm-cancel"))
        .child(Button::new("Remove").variant(ButtonVariant::Danger).disabled(busy).on_press(remove).build(k).key("provider-confirm-ok"));
    Dialog::new("provider-confirm", title).description(description).width(440.0).fit().open(true).close_disabled(busy).on_close(close).child(buttons).build(k, layer);
}

pub const SCENES: &[Scene] = &[
    ("settings/providers", fixtures::filled),
    ("settings/providers-empty", fixtures::empty),
    ("settings/providers-loading", fixtures::loading),
    ("settings/providers-failed", fixtures::failed),
    ("settings/providers-add", fixtures::adding),
    ("settings/providers-edit", fixtures::editing),
    ("settings/providers-protocol", fixtures::protocol),
    ("settings/providers-remove", fixtures::remove),
    ("settings/providers-remove-key", fixtures::remove_key),
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn model_lines_read_like_the_console() {
        let models = parse_models("  gpt-x | GPT X \n\nraw-id\na|b|c\n");
        let pairs: Vec<(&str, &str)> = models.iter().map(|m| (m.id.as_str(), m.name.as_str())).collect();
        assert_eq!(pairs, [("gpt-x", "GPT X"), ("raw-id", "raw-id"), ("a", "b|c")]);
    }

    #[test]
    fn an_incomplete_draft_is_not_sent() {
        let mut p = Page { name: TextEdit::new("Mine"), slug: TextEdit::new("mine"), base_url: TextEdit::new("https://x.test/v1"), ..Page::default() };
        assert!(draft(&p).is_none());
        p.models = TextEdit::new("m1");
        let input = draft(&p).expect("complete");
        assert_eq!(input.protocol, "openai");
        assert_eq!(input.models[0].name, "m1");
    }
}
