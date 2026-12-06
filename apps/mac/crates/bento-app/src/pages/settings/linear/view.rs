use bento_client::{LinearStatus, Project};
use rune::{El, Tx, col, row, spacer};
use rune_kit::{Button, ButtonVariant, Checkbox, Dialog, IconButton, IconButtonVariant, Kit, Select, SelectAppearance, TextInput};

use super::super::{Load, heading, note, panel, state_line, title_row, toggle_select};
use super::{Page, browse, connect, disconnect, import, load_more, map_team, page, remove_mapping, retry, set_default, sync, toggle};
use crate::icons;
use crate::metal;
use crate::screens::parts::key;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

const NO_DEFAULT: &str = "No default project";
const ALREADY_IN_BENTO: &str = "This issue is already a card in Bento, so it cannot be imported again.";

pub fn view(s: &State, t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.linear;
    let c = col().w_full().gap(14.0).child(heading("Linear", "Bring issues into your pipeline and keep progress in sync.", t));
    match &p.status {
        Load::Loading => c.child(panel("linear", t).child(title_row("Linear", None, t)).child(state_line("Loading the Linear connection.", t))),
        Load::Failed(e) => c.child(
            panel("linear", t)
                .child(title_row("Linear", None, t))
                .child(label("Could not reach the server, so this cannot say whether Linear is connected.", 12.5, 450.0, t.failed).wrap().key("linear-failed"))
                .child(note(e.clone(), t).selectable(true))
                .child(row().child(icons::button(&icons::RETRY, "Retry").variant(IconButtonVariant::Neutral).disabled(p.busy).on_press(retry).build(k).key("linear-retry"))),
        ),
        Load::Ready(st) if !st.connected => c.child(connect_card(p, t, k)),
        Load::Ready(st) => {
            let projects = projects(s);
            disconnect_dialog(p, k, layer);
            c.child(connection(p, st, t, k)).child(mappings(s, st, projects, t, k, layer)).child(import_card(s, projects, t, k, layer))
        }
    }
}

fn projects(s: &State) -> &[Project] {
    match &s.settings.projects.list {
        Load::Ready(list) => list,
        _ => &[],
    }
}

fn connect_card(p: &Page, t: &Tokens, k: &Kit) -> El {
    const NAME: &str = "Linear API key";
    let eye = IconButton::new(if p.revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if p.revealed { format!("Hide {NAME}") } else { format!("Show {NAME}") })
        .help(if p.revealed { "Hide" } else { "Show" })
        .on_press(|s: &mut State| page(s).revealed ^= true)
        .build(k)
        .key("linear-reveal");
    let field = TextInput::new(&p.key)
        .label(NAME)
        .placeholder("lin_api_...")
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(p.revealed)
        .trailing(eye)
        .disabled(p.busy)
        .on_edit(|s: &mut State| &mut page(s).key)
        .on_submit(|s: &mut State, _: &mut Tx| connect(s))
        .build(k)
        .key("linear-key");
    let ready = !p.busy && !p.key.text.trim().is_empty();
    panel("linear", t)
        .child(title_row("Linear", None, t))
        .child(note(
            "Syncs both ways: Linear issues become cards, and cards file and update Linear issues as they move through the pipeline. Which projects sync, and in which direction, is set under Settings, then Projects.",
            t,
        ))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(col().grow(1.0).shrink().child(field))
                .child(key("Connect", metal::KEY, t, ready.then_some(|s: &mut State, _: &mut Tx| connect(s))).key("linear-connect")),
        )
}

fn connection(p: &Page, st: &LinearStatus, t: &Tokens, k: &Kit) -> El {
    let mut actions = row().gap(8.0).child(Button::new("Sync now").variant(ButtonVariant::Neutral).disabled(p.busy).on_press(sync).build(k).key("linear-sync"));
    if st.can_manage {
        actions = actions.child(
            Button::new("Disconnect").variant(ButtonVariant::Ghost).disabled(p.busy).on_press(|s: &mut State| page(s).disconnecting = true).build(k).key("linear-disconnect"),
        );
    }
    panel("linear", t)
        .child(title_row("Linear", None, t))
        .child(mono(format!("Connected. Key saved {}.", st.hint.as_deref().unwrap_or_default()), 12.0, t.dim).key("linear-saved"))
        .child(note(
            if st.webhook {
                "Linear notifies this server as issues change, so imports and updates arrive on their own."
            } else {
                "Linear cannot reach this server, so changes arrive on a sweep every 15 minutes. Use Sync now to pull each project's Linear project immediately."
            },
            t,
        ))
        .child(note("Which projects sync, and in which direction, is set under Settings, then Projects.", t))
        .child(actions)
}

pub(in crate::pages::settings) struct Pick<'a> {
    pub id: &'static str,
    pub name: &'a str,
    pub placeholder: &'a str,
    pub options: &'a [String],
    pub current: Option<usize>,
    pub disabled: bool,
}

/// A field select; `on_choose` gets the chosen option's index.
pub(in crate::pages::settings) fn select(s: &State, pick: Pick, on_choose: impl Fn(&mut State, usize) + Clone + 'static, k: &Kit, layer: &mut Vec<El>) -> El {
    let Pick { id, name, placeholder, options, current, disabled } = pick;
    let labels = options.to_vec();
    Select::new(id, options)
        .current(current.and_then(|i| options.get(i)).map(String::as_str))
        .placeholder(placeholder)
        .label(name)
        .appearance(SelectAppearance::Field)
        .fill()
        .disabled(disabled)
        .open(s.settings.open_select == Some(id))
        .on_toggle(move |s: &mut State| toggle_select(s, id))
        .on_close(|s: &mut State| s.settings.open_select = None)
        .on_choose(move |s: &mut State, v: &str, _: &mut Tx| {
            s.settings.open_select = None;
            if let Some(i) = labels.iter().position(|l| l == v) {
                on_choose(s, i);
            }
        })
        .build(k, layer)
}

fn team_label(name: &str, key: &str) -> String {
    format!("{name} ({key})")
}

fn mappings(s: &State, st: &LinearStatus, projects: &[Project], t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.linear;
    let mut c = panel("linear-mappings", t).child(title_row("Team mappings", None, t)).child(note(
        "A mapped team is where its project's cards file their Linear issues, and where an issue labeled \"bento\" from that team lands. Issues arrive as cards only from the Linear project each project picks in its settings.",
        t,
    ));
    if st.mappings.is_empty() {
        c = c.child(note("No teams mapped yet.", t).key("linear-no-mappings"));
    }
    for m in &st.mappings {
        let project = projects.iter().find(|x| x.id == m.project_id).map_or("a removed project", |x| x.name.as_str());
        let mut r = row()
            .key(format!("linear-mapping-{}", m.id))
            .w_full()
            .px(10.0)
            .py(4.0)
            .gap(8.0)
            .radius(7.0)
            .center_y()
            .fill(t.raised)
            .child(label(format!("{} syncs into {project}", team_label(&m.linear_team_name, &m.linear_team_key)), 12.5, 450.0, t.text).wrap().shrink())
            .child(spacer());
        if st.can_manage {
            let id = m.id.clone();
            r = r.child(
                icons::button(&icons::REMOVE, "Remove")
                    .disabled(p.busy)
                    .on_press(move |s: &mut State| remove_mapping(s, id.clone()))
                    .build(k)
                    .key(format!("linear-mapping-remove-{}", m.id)),
            );
        }
        c = c.child(r);
    }
    let unmapped: Vec<_> = p.teams.iter().filter(|team| !st.mappings.iter().any(|m| m.linear_team_id == team.id)).collect();
    if st.can_manage && !unmapped.is_empty() && !projects.is_empty() {
        let team_ids: Vec<String> = unmapped.iter().map(|x| x.id.clone()).collect();
        let team_labels: Vec<String> = unmapped.iter().map(|x| team_label(&x.name, &x.key)).collect();
        let project_ids: Vec<String> = projects.iter().map(|x| x.id.clone()).collect();
        let project_labels: Vec<String> = projects.iter().map(|x| x.name.clone()).collect();
        let team_at = p.map_team.as_ref().and_then(|id| team_ids.iter().position(|x| x == id));
        let project_at = p.map_project.as_ref().and_then(|id| project_ids.iter().position(|x| x == id));
        let team = select(s, Pick { id: "linear-map-team", name: "Linear team", placeholder: "Pick a Linear team", options: &team_labels, current: team_at, disabled: p.busy }, move |s, i| page(s).map_team = Some(team_ids[i].clone()), k, layer);
        let project =
            select(s, Pick { id: "linear-map-project", name: "Bento project", placeholder: "Pick a project", options: &project_labels, current: project_at, disabled: p.busy }, move |s, i| page(s).map_project = Some(project_ids[i].clone()), k, layer);
        let ready = !p.busy && team_at.is_some() && project_at.is_some();
        c = c.child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(col().grow(1.0).shrink().child(team))
                .child(col().grow(1.0).shrink().child(project))
                .child(Button::new("Map team").variant(ButtonVariant::Neutral).disabled(!ready).on_press(map_team).build(k).key("linear-map")),
        );
    }
    let ids: Vec<Option<String>> = std::iter::once(None).chain(projects.iter().map(|x| Some(x.id.clone()))).collect();
    let labels: Vec<String> = std::iter::once(NO_DEFAULT.to_owned()).chain(projects.iter().map(|x| x.name.clone())).collect();
    let at = ids.iter().position(|id| *id == st.default_project_id).unwrap_or(0);
    let current_default = st.default_project_id.clone();
    let default = select(s, Pick { id: "linear-default", name: "Default project", placeholder: NO_DEFAULT, options: &labels, current: Some(at), disabled: p.busy || !st.can_manage }, move |s, i| {
            if ids[i] != current_default {
                set_default(s, ids[i].clone());
            }
        },
        k,
        layer,
    );
    c.child(
        col()
            .key("linear-default-field")
            .w_full()
            .gap(6.0)
            .pt(4.0)
            .child(label("Default project for labeled issues", 12.5, 600.0, t.text))
            .child(note("An issue labeled \"bento\" in an unmapped team lands here. Leave unset to ignore labels outside mapped teams.", t))
            .child(default),
    )
}

fn import_card(s: &State, projects: &[Project], t: &Tokens, k: &Kit, layer: &mut Vec<El>) -> El {
    let p = &s.settings.linear;
    let i = &p.import;
    let team_ids: Vec<String> = p.teams.iter().map(|x| x.id.clone()).collect();
    let team_labels: Vec<String> = p.teams.iter().map(|x| team_label(&x.name, &x.key)).collect();
    let project_ids: Vec<String> = projects.iter().map(|x| x.id.clone()).collect();
    let project_labels: Vec<String> = projects.iter().map(|x| x.name.clone()).collect();
    let team_at = i.team.as_ref().and_then(|id| team_ids.iter().position(|x| x == id));
    let project_at = i.project.as_ref().and_then(|id| project_ids.iter().position(|x| x == id));
    let team = select(s, Pick { id: "linear-import-team", name: "Browse team", placeholder: "Pick a team to browse", options: &team_labels, current: team_at, disabled: false }, move |s, n| browse(s, team_ids[n].clone()), k, layer);
    let project =
        select(s, Pick { id: "linear-import-project", name: "Import into project", placeholder: "Import into project", options: &project_labels, current: project_at, disabled: false }, move |s, n| page(s).import.project = Some(project_ids[n].clone()), k, layer);
    let count = i.selected.len();
    let ready = !i.busy && count > 0 && project_at.is_some();
    let mut c = panel("linear-import", t)
        .child(title_row("Import issues", None, t))
        .child(note("Pull specific issues in without following a Linear project. Imported issues become backlog cards and stay linked to Linear.", t))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(col().grow(1.0).shrink().child(team))
                .child(col().grow(1.0).shrink().child(project))
                .child(
                    Button::new(if count > 0 { format!("Import ({count})") } else { "Import".to_owned() })
                        .variant(ButtonVariant::Neutral)
                        .disabled(!ready)
                        .on_press(import)
                        .build(k)
                        .key("linear-import"),
                ),
        );
    if i.team.is_some() && i.issues.is_empty() {
        c = c.child(if i.busy { state_line("Loading the issues.", t) } else { note("No open backlog issues in this team.", t).key("linear-no-issues") });
    }
    for issue in &i.issues {
        let id = issue.id.clone();
        let mut r = row()
            .key(format!("linear-issue-{}", issue.id))
            .w_full()
            .gap(8.0)
            .center_y()
            .child(
                Checkbox::new(i.selected.contains(&issue.id))
                    .label(format!("{} {}", issue.identifier, issue.title))
                    .disabled(i.busy || issue.imported)
                    .on_toggle(move |s: &mut State| toggle(s, &id))
                    .build(k)
                    .key(format!("linear-issue-check-{}", issue.id)),
            )
            .child(spacer());
        if issue.imported {
            r = r.help(ALREADY_IN_BENTO).child(
                row()
                    .h(20.0)
                    .px(8.0)
                    .radius(10.0)
                    .center_y()
                    .fill(t.raised)
                    .child(label("Already in Bento", 11.0, 500.0, t.dim))
                    .key(format!("linear-issue-imported-{}", issue.id)),
            );
        }
        c = c.child(r);
    }
    if i.cursor.is_some() && i.team.is_some() {
        c = c.child(row().child(Button::new("Load more").variant(ButtonVariant::Ghost).disabled(i.busy).on_press(load_more).build(k).key("linear-more")));
    }
    c
}

fn disconnect_dialog(p: &Page, k: &Kit, layer: &mut Vec<El>) {
    if !p.disconnecting {
        return;
    }
    let busy = p.busy;
    let buttons = row()
        .w_full()
        .padding(16.0)
        .gap(8.0)
        .justify_end()
        .child(Button::new("Cancel").variant(ButtonVariant::Ghost).disabled(busy).on_press(|s: &mut State| page(s).disconnecting = false).build(k).key("linear-disconnect-cancel"))
        .child(Button::new("Disconnect").variant(ButtonVariant::Danger).disabled(busy).on_press(disconnect).build(k).key("linear-disconnect-ok"));
    Dialog::new("linear-disconnect-dialog", "Disconnect Linear?")
        .description("Team mappings and issue links are removed. Imported cards stay on the board, but they stop following their Linear issues and Linear stops hearing about their progress.")
        .width(440.0)
        .fit()
        .open(true)
        .close_disabled(busy)
        .on_close(|s: &mut State| page(s).disconnecting = false)
        .child(buttons)
        .build(k, layer);
}
