//! The sidebar: the project, the screens, and the two live lists.

use rune::{El, Icon, Tx, col, el, icon, row, spacer};
use rune_kit::{IconButtonVariant, Kit};
use rune_kit::shell::{Sidebar, SidebarRow};

use crate::data;
use crate::icons;
use crate::pages;
use crate::metal::{self, orb};
use crate::model::{Card, Lane, Status};
use crate::screens::parts::section;
use crate::state::{Screen, State};
use crate::theme::{Tokens, label, Touch};

/// Workstreams are listed only with beta features on (`shown`).
pub const NAV: [(Screen, &str, &Icon); 6] = [
    (Screen::Project, "Workstreams", &icons::PROJECT),
    (Screen::Board, "Board", &icons::BOARD),
    (Screen::Sessions, "Sessions", &icons::SESSIONS),
    (Screen::Artifacts, "Artifacts", &icons::ARTIFACTS),
    (Screen::Swarms, "Swarms", &icons::SWARMS),
    (Screen::Analytics, "Analytics", &icons::ANALYTICS),
];

/// The hidden sidebar's width: the pages as icons alone, wide enough to clear the traffic lights.
pub const RAIL: f32 = 76.0;

/// Workstreams opens on the project's list of them.
fn go(s: &mut State, screen: Screen) {
    match screen {
        Screen::Project => pages::project::workstreams::open(s),
        _ => pages::show(s, screen),
    }
}

fn shown(s: &State, screen: Screen) -> bool {
    screen != Screen::Project || s.settings.beta
}

pub fn sidebar(s: &State, t: &Tokens, k: &Kit) -> El {
    let mut sb = Sidebar::new().label("Bento").inset(0.0).row_gap(2.0);
    let current = s.project_name().unwrap_or("Bento").to_owned();
    let picker = SidebarRow::new(current)
        .height(34.0)
        .trailing(icons::chevron(true, 11.0, t.faint).rotate(if s.picking_project { -std::f32::consts::FRAC_PI_2 } else { std::f32::consts::FRAC_PI_2 }))
        .on_select(|s: &mut State, _: &mut Tx| s.picking_project = !s.picking_project)
        .build(k)
        .key("project");
    let add = icons::button(&icons::PLUS, "New project")
        .variant(IconButtonVariant::GhostMuted)
        .disabled(s.creating_project)
        .on_press_tx(|s: &mut State, tx: &mut Tx| {
            s.picking_project = false;
            data::choose_folder(tx);
        })
        .build(k)
        .key("project-add");
    sb = sb.header(row().key("project-header").w_full().gap(2.0).center_y().child(picker.grow(1.0).shrink()).child(add));
    if s.picking_project {
        for p in &s.projects {
            let id = p.id.clone();
            sb = sb.header(
                SidebarRow::new(p.name.clone())
                    .depth(1)
                    .height(30.0)
                    .selected(s.project.as_deref() == Some(&p.id))
                    .on_select(move |s: &mut State, _: &mut Tx| data::select_project(s, &id))
                    .build(k)
                    .key(format!("project-{}", p.id)),
            );
        }
        sb = sb.header(
            SidebarRow::new("New project")
                .depth(1)
                .height(30.0)
                .on_select(|s: &mut State, tx: &mut Tx| {
                    s.picking_project = false;
                    data::choose_folder(tx);
                })
                .build(k)
                .key("project-new"),
        );
    }
    for (screen, name, glyph) in NAV.into_iter().filter(|n| shown(s, n.0)) {
        sb = sb.header(
            SidebarRow::new(name)
                .icon(glyph)
                .height(32.0)
                .selected(s.screen == screen)
                .on_select(move |s: &mut State, _: &mut Tx| go(s, screen))
                .build(k)
                .key(name),
        );
    }
    let (running, waiting) = live_cards(s);
    if !running.is_empty() {
        sb = sb.child(section("Running now", t));
    }
    for (lane, card) in running {
        // A session's card works in the backlog without a stage, and the row says so.
        let place = if card.stageless { crate::screens::parts::NO_STAGE.to_owned() } else { lane.name.clone() };
        let detail = if card.agent.is_empty() { place } else { format!("{place} · {}", card.agent) };
        sb = sb.child(live(card, &detail, metal::CHROME, 1.0, s, t));
    }
    if !waiting.is_empty() {
        sb = sb.child(section("Needs you", t));
    }
    for (lane, card) in waiting {
        let detail = if s.card.asks(card) { "Waiting for your answer".to_owned() } else { lane.rule.clone() };
        sb = sb.child(live(card, &detail, metal::GOLD, 0.0, s, t));
    }
    let settings = SidebarRow::new("Settings")
        .icon(&icons::SETTINGS)
        .trailing(crate::screens::parts::keycaps(crate::shortcuts::SETTINGS, t))
        .height(32.0)
        .selected(s.screen == Screen::Settings)
        .on_select(|s: &mut State, _: &mut Tx| pages::show(s, Screen::Settings))
        .build(k)
        .key("settings");
    let mut footer = row().key("sidebar-footer").w_full().gap(2.0).center_y().child(settings.grow(1.0).shrink());
    if let Some(update) = super::update_indicator(s, k) {
        footer = footer.child(update);
    }
    sb.footer(footer.child(crate::screens::feedback::button(k))).build(k)
}

type Live<'a> = Vec<(&'a Lane, &'a Card)>;

/// The cards an agent is working on, and the ones waiting on a person.
fn live_cards(s: &State) -> (Live<'_>, Live<'_>) {
    let cards = || s.lanes.iter().flat_map(|l| l.cards.iter().map(move |c| (l, c)));
    let running = cards().filter(|(_, c)| c.status == Status::Running && !c.held && !s.card.asks(c)).collect();
    let waiting = cards().filter(|(_, c)| c.status == Status::Gated || s.card.asks(c)).collect();
    (running, waiting)
}

/// The hidden sidebar: every page as its icon, named for VoiceOver and the
/// tooltip. Live cards follow as orbs only when Settings, Appearance turns
/// them on.
pub fn rail(s: &State, t: &Tokens, k: &Kit) -> El {
    let mut r = col().key("rail").w_full().h_full().gap(2.0).items_center();
    r = r.child(
        icons::button(&rune_kit::shell::SIDEBAR, "Show sidebar")
            .on_press(|s: &mut State| s.show_sidebar())
            .build(k)
            .key("rail-show")
            .mb(10.0),
    );
    for (screen, name, glyph) in NAV.into_iter().filter(|n| shown(s, n.0)) {
        r = r.child(rail_item(glyph, name, s.screen == screen, t, move |s| go(s, screen)).key(format!("rail-{name}")));
    }
    let (running, waiting) = if s.settings.rail_live { live_cards(s) } else { (Vec::new(), Vec::new()) };
    if !running.is_empty() || !waiting.is_empty() {
        r = r.child(el().key("rail-rule").w(24.0).h(1.0).fill(t.line).my(12.0));
    }
    let orbs = running.iter().map(|(_, c)| (*c, metal::CHROME, 1.0)).chain(waiting.iter().map(|(_, c)| (*c, metal::GOLD, 0.0)));
    for (card, material, flow) in orbs {
        let id = card.id.clone();
        let selected = s.selected.as_deref() == Some(&card.id);
        let mut o = row()
            .key(format!("rail-live-{}", card.id))
            .size(44.0, 34.0)
            .radius(7.0)
            .center()
            .role("button")
            .label(card.title.clone())
            .help(card.title.clone())
            .focusable(true).touch(t)
            .on_press(move |s: &mut State| {
                pages::show(s, Screen::Board);
                data::select_card(s, &id);
            })
            .child(orb(material, flow, 18.0));
        if selected {
            o = o.fill(t.panel);
        }
        r = r.child(o);
    }
    r = r.child(spacer());
    if let Some(update) = super::update_indicator(s, k) {
        r = r.child(update);
    }
    r.child(rail_item(&icons::FEEDBACK, "Send feedback", false, t, crate::screens::feedback::open).key("rail-feedback"))
        .child(rail_item(&icons::SETTINGS, "Settings", s.screen == Screen::Settings, t, |s| pages::show(s, Screen::Settings)).key("rail-settings").mb(10.0))
}

fn rail_item(glyph: &'static Icon, name: &str, selected: bool, t: &Tokens, go: impl Fn(&mut State) + 'static) -> El {
    let mut item = row()
        .size(44.0, 34.0)
        .radius(7.0)
        .center()
        .role("button")
        .label(name.to_owned())
        .help(name.to_owned())
        .focus_selected(selected)
        .focusable(true).touch(t)
        .on_press(go)
        .child(icon(glyph, 16.0).color(if selected { t.text } else { t.dim }));
    if selected {
        item = item.fill(t.raised);
    }
    item
}

fn live(card: &Card, detail: &str, material: u32, flow: f32, s: &State, t: &Tokens) -> El {
    let id = card.id.clone();
    let mut r = row()
        .key(format!("live-{}", card.id))
        .w_full()
        .px(10.0)
        .py(7.0)
        .gap(10.0)
        .radius(7.0)
        .role("button")
        .label(card.title.clone())
        .focusable(true).touch(t)
        .on_press(move |s: &mut State| {
            pages::show(s, Screen::Board);
            data::select_card(s, &id);
        })
        .child(orb(material, flow, 18.0))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .child(label(card.title.clone(), 13.0, 450.0, t.text).truncate())
                .child(label(detail.to_owned(), 11.5, 400.0, t.faint).truncate()),
        );
    if s.selected.as_deref() == Some(&card.id) {
        r = r.fill(t.panel);
    }
    r
}
