//! Settings, Machines: the other computers this app reaches, and adding one.

use rune::{El, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Field, IconButton, IconButtonVariant, Kit, SegmentedControl, TextInput};

use super::{Confirm, Pending, heading, note, panel, title_row};
use crate::icons;
use crate::machines::{AddForm, DEFAULT_PORT, Machine, Status, Via};
use crate::metal;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

const SETUP: &str = "bento remote setup";

fn form(s: &mut State) -> &mut AddForm {
    s.machines.form.get_or_insert_with(AddForm::new)
}

fn status_color(status: &Status, t: &Tokens) -> rune::color::Color {
    match status {
        Status::Connected => t.succeeded,
        Status::Connecting => t.running,
        Status::Unreachable { .. } => t.failed,
        Status::TokenRefused | Status::NoToken => t.gated,
    }
}

fn dot(c: rune::color::Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(c)
}

fn tile(glyph: &'static rune::Icon, t: &Tokens) -> El {
    col().size(34.0, 34.0).radius(8.0).fill(t.raised).border(1.0, t.line).center().child(rune::icon(glyph, 18.0).color(t.dim))
}

fn gigabytes(bytes: u64) -> String {
    format!("{:.1} GB free", bytes as f64 / 1e9)
}

fn fact(name: &str, value: El, t: &Tokens) -> El {
    row().w_full().gap(12.0).items_start().child(label(name.to_owned(), 12.0, 400.0, t.faint).w(84.0)).child(value.grow(1.0).shrink())
}

pub fn view(s: &State, t: &Tokens, k: &Kit, _layer: &mut Vec<El>) -> El {
    let m = &s.machines;
    let mut out = col().w_full().gap(14.0).child(heading(
        "Machines",
        "Run agents on another computer, such as a desktop at home or a cloud VM, and work with its sessions here beside this Mac's.",
        t,
    ));
    out = out.child(this_mac(s, t));
    for machine in &m.list {
        out = out.child(machine_panel(s, machine, t, k));
    }
    match &m.form {
        Some(f) => out.child(add_form(f, t, k)),
        None => {
            let open = |s: &mut State, _: &mut Tx| {
                s.machines.form = Some(AddForm::new());
            };
            let mut p = panel("machines-add", t).child(title_row("Add a machine", Some(icons::key(&icons::PLUS, "Add a machine", metal::KEY, t, Some(open)).key("machines-add-open")), t));
            if m.list.is_empty() {
                p = p.child(note("The machine needs Bento installed and SSH access from this Mac. Setup takes one command there.", t));
            }
            out.child(p)
        }
    }
}

fn this_mac(s: &State, t: &Tokens) -> El {
    let ready = s.phase == crate::state::Phase::Ready;
    let status = if ready { Status::Connected } else { Status::Connecting };
    let address = s.conn.base_url().map_or_else(|| "Local Bento".to_owned(), str::to_owned);
    let head = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(tile(&icons::LAPTOP, t))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .min_w(0.0)
                .gap(3.0)
                .child(label("This Mac", 13.5, 600.0, t.text))
                .child(
                    row()
                        .gap(6.0)
                        .center_y()
                        .child(dot(status_color(&status, t)))
                        .child(label(if ready { "Running" } else { "Starting" }, 12.0, 450.0, t.dim))
                        .child(label("·", 12.0, 400.0, t.faint))
                        .child(mono(address, 11.5, t.faint).truncate().shrink()),
                ),
        );
    panel("machine-this-mac", t).child(head)
}

fn machine_panel(s: &State, machine: &Machine, t: &Tokens, k: &Kit) -> El {
    let m = &s.machines;
    let status = m.status_of(&machine.id);
    let id = machine.id.clone();
    let retry = icons::button(&icons::RETRY, "Reconnect")
        .disabled(*status == Status::Connecting)
        .on_press(move |s: &mut State| crate::machines::retry(s, &id))
        .build(k)
        .key(format!("machine-retry-{}", machine.id));
    let (id, name) = (machine.id.clone(), machine.name.clone());
    let remove = icons::button(&icons::REMOVE, "Remove machine")
        .on_press(move |s: &mut State| {
            s.settings.confirm = Some(Confirm {
                title: format!("Remove {name}?"),
                description: "This Mac forgets the machine and its access token. Bento keeps running there, with its sessions, until you stop it.".into(),
                label: "Remove",
                danger: true,
                action: Pending::RemoveMachine(id.clone()),
            })
        })
        .build(k)
        .key(format!("machine-remove-{}", machine.id));
    let line = row()
        .gap(6.0)
        .center_y()
        .child(dot(status_color(status, t)))
        .child(label(if *status == Status::Connected { "Connected".to_owned() } else { short(status) }, 12.0, 450.0, t.dim))
        .child(label("·", 12.0, 400.0, t.faint))
        .child(mono(machine.address(), 11.5, t.faint).truncate().shrink());
    let head = row()
        .w_full()
        .gap(12.0)
        .center_y()
        .child(tile(&icons::SERVER, t))
        .child(col().grow(1.0).shrink().min_w(0.0).gap(3.0).child(label(machine.name.clone(), 13.5, 600.0, t.text).truncate()).child(line))
        .child(retry)
        .child(remove);
    let mut p = panel(&format!("machine-{}", machine.id), t).child(head);
    if *status != Status::Connected && *status != Status::Connecting {
        p = p.child(label(status.sentence(), 12.5, 450.0, status_color(status, t)).wrap().selectable(true).key(format!("machine-problem-{}", machine.id)));
    }
    if let Some(info) = m.info.get(&machine.id) {
        let mut facts = col().w_full().gap(8.0).pt(2.0);
        let host = [info.hostname.as_str(), info.platform.as_str(), info.arch.as_str()].iter().filter(|p| !p.is_empty()).copied().collect::<Vec<_>>().join(" · ");
        facts = facts.child(fact("Host", label(host, 12.5, 400.0, t.text).wrap(), t));
        let mut bento = col().gap(3.0).child(label(info.version.clone().unwrap_or_else(|| "Unknown".into()), 12.5, 400.0, t.text));
        if let Some(n) = m.version_note(&machine.id) {
            bento = bento.child(label(n, 12.0, 450.0, t.gated).wrap().key(format!("machine-version-{}", machine.id)));
        }
        if let Some(mig) = info.migrations.as_ref().filter(|m| m.applied < m.known) {
            bento = bento.child(label(format!("{} of {} database migrations applied.", mig.applied, mig.known), 12.0, 450.0, t.gated).wrap());
        }
        facts = facts.child(fact("Bento", bento, t));
        let ready = info.ready_agents();
        let agents = if ready.is_empty() { "None installed and signed in".to_owned() } else { ready.join(", ") };
        facts = facts.child(fact("Agents", label(agents, 12.5, 400.0, if ready.is_empty() { t.faint } else { t.text }).wrap(), t));
        let sandbox = match info.sandbox_driver.as_str() {
            "docker" => "Docker",
            "local-process" => "Local process",
            other => other,
        };
        let mut disk = sandbox.to_owned();
        if let Some(free) = info.data_dir_free_bytes {
            disk = format!("{sandbox} · {}", gigabytes(free));
        }
        facts = facts.child(fact("Sandbox", label(disk, 12.5, 400.0, t.text), t));
        p = p.child(super::line(t)).child(facts);
    }
    p
}

/// The status line's word; the full sentence goes under it.
fn short(status: &Status) -> String {
    match status {
        Status::Connected => "Connected",
        Status::Connecting => "Connecting",
        Status::Unreachable { retrying: true, .. } => "Unreachable, retrying",
        Status::Unreachable { .. } => "Needs attention",
        Status::TokenRefused => "Token refused",
        Status::NoToken => "No token",
    }
    .to_owned()
}

fn input(edit: &TextEdit, name: &str, placeholder: &str, pick: fn(&mut AddForm) -> &mut TextEdit, key: &str, k: &Kit) -> El {
    TextInput::new(edit)
        .label(name)
        .placeholder(placeholder)
        .width(None)
        .spellcheck(false)
        .on_edit(move |s: &mut State| pick(form(s)))
        .on_submit(|s: &mut State, _: &mut Tx| crate::machines::add(s))
        .build(k)
        .key(key.to_owned())
}

fn secret(edit: &TextEdit, name: &str, placeholder: &str, revealed: bool, pick: fn(&mut AddForm) -> &mut TextEdit, key: &str, k: &Kit) -> El {
    let eye = IconButton::new(if revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if revealed { "Hide" } else { "Show" })
        .on_press(|s: &mut State| form(s).revealed ^= true)
        .build(k)
        .key(format!("{key}-reveal"));
    TextInput::new(edit)
        .label(name)
        .placeholder(placeholder)
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(revealed)
        .trailing(eye)
        .on_edit(move |s: &mut State| pick(form(s)))
        .on_submit(|s: &mut State, _: &mut Tx| crate::machines::add(s))
        .build(k)
        .key(key.to_owned())
}

fn command(text: &str, t: &Tokens, k: &Kit) -> El {
    let copied = text.to_owned();
    let copy = icons::button(&icons::COPY, "Copy the command")
        .on_press_tx(move |s: &mut State, tx: &mut Tx| {
            tx.copy(copied.clone());
            s.toast("Copied the command.");
        })
        .build(k)
        .key("machines-copy-setup");
    row()
        .key("machines-setup-command")
        .w_full()
        .pl(12.0)
        .pr(4.0)
        .py(4.0)
        .gap(8.0)
        .radius(8.0)
        .center_y()
        .fill(t.raised)
        .border(1.0, t.line)
        .child(mono(text.to_owned(), 12.5, t.text).selectable(true).grow(1.0).shrink())
        .child(copy)
}

fn step(n: u32, text: &str, t: &Tokens) -> El {
    row()
        .w_full()
        .gap(10.0)
        .items_start()
        .child(col().size(20.0, 20.0).radius(10.0).border(1.0, t.line).center().child(label(n.to_string(), 11.0, 600.0, t.dim)))
        .child(label(text.to_owned(), 12.5, 450.0, t.text).wrap().grow(1.0).shrink().pt(2.0))
}

fn add_form(f: &AddForm, t: &Tokens, k: &Kit) -> El {
    let via = SegmentedControl::new(&["SSH", "Connection string"], Some(if f.via == Via::Ssh { 0 } else { 1 }))
        .label("Connect through")
        .fit()
        .on_pick(|s: &mut State, i: usize, _: &mut Tx| {
            let f = form(s);
            f.via = if i == 0 { Via::Ssh } else { Via::Direct };
            f.error = None;
        })
        .build(k)
        .key("machines-via");
    let close = icons::button(&icons::CLOSE, "Cancel").on_press(|s: &mut State| s.machines.form = None).build(k).key("machines-add-cancel");
    let mut p = panel("machines-add", t).child(title_row("Add a machine", Some(row().gap(8.0).center_y().child(via).child(close)), t));
    let name = input(&f.name, "Name", "Optional. Defaults to the host name", |f| &mut f.name, "machines-name", k);
    match f.via {
        Via::Ssh => {
            let target = input(&f.target, "SSH address", "you@devbox", |f| &mut f.target, "machines-target", k);
            let port = input(&f.port, "Bento port", &DEFAULT_PORT.to_string(), |f| &mut f.port, "machines-port", k);
            let token = secret(&f.token, "Access token", "bnt_…", f.revealed, |f| &mut f.token, "machines-token", k);
            p = p
                .child(note("This Mac opens an SSH tunnel to the machine with your own SSH keys, so ssh you@devbox must work in Terminal without a password.", t))
                .child(step(1, "On the machine, run this once. It starts Bento as a service and prints an access token.", t))
                .child(command(SETUP, t, k))
                .child(step(2, "Fill in how this Mac reaches it, and paste the token.", t))
                .child(
                    row()
                        .w_full()
                        .gap(10.0)
                        .items_end()
                        .child(Field::new().label("SSH address").control(target).build(k).grow(1.0).shrink())
                        .child(Field::new().label("Bento port").control(port).build(k).w(110.0)),
                )
                .child(Field::new().label("Access token").control(token).build(k))
                .child(Field::new().label("Name").control(name).build(k));
        }
        Via::Direct => {
            let connection = secret(&f.connection, "Connection string", "bento://192.168.1.20:4400#bnt_…", f.revealed, |f| &mut f.connection, "machines-connection", k);
            p = p
                .child(note(
                    "For a machine on your own network or a private VPN such as Tailscale. The connection is not encrypted, so a public address is refused: use SSH for those.",
                    t,
                ))
                .child(step(1, "On the machine, run bento serve --remote --host with its private address. It prints a bento:// line.", t))
                .child(Field::new().label("Connection string").control(connection).build(k))
                .child(Field::new().label("Name").control(name).build(k));
        }
    }
    if let Some(e) = &f.error {
        p = p.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("machines-error"));
    }
    let ready = match f.via {
        Via::Ssh => !f.target.text.trim().is_empty() && !f.token.text.trim().is_empty(),
        Via::Direct => !f.connection.text.trim().is_empty(),
    };
    let add = |s: &mut State, _: &mut Tx| crate::machines::add(s);
    p.child(row().w_full().gap(8.0).center_y().child(spacer()).child(icons::key(&icons::PLUS, "Add machine", metal::KEY, t, ready.then_some(add)).key("machines-add-key")))
}
