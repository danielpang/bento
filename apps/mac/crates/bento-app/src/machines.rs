//! Other computers running `bento serve --remote`, reached through an SSH
//! tunnel (the default) or a `bento://` connection string on a private
//! network. Each has its own client, health check and token; nothing here
//! starts until beta features are on.

use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;

use bento_client::{Client, MachineInfo, ProjectSession};
use rune::{TextEdit, Tx};
use serde::{Deserialize, Serialize};

use crate::data::{self, Msg as AppMsg};
use crate::keychain;
use crate::state::{Screen, State};
use crate::tunnel::{self, Tunnel};

/// What `bento remote setup` serves on unless told otherwise.
pub const DEFAULT_PORT: u16 = 4400;
const CHECK_EVERY: f64 = 15.0;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "via", rename_all = "camelCase")]
pub enum Kind {
    /// `target` is what the person types after `ssh`; `port` is Bento's on that machine.
    Ssh { target: String, port: u16 },
    Direct { host: String, port: u16 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Machine {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub kind: Kind,
}

impl Machine {
    pub fn address(&self) -> String {
        match &self.kind {
            Kind::Ssh { target, port } if *port == DEFAULT_PORT => format!("ssh {target}"),
            Kind::Ssh { target, port } => format!("ssh {target}, port {port}"),
            Kind::Direct { host, port } => format!("http://{}:{port}", bracket(host)),
        }
    }
}

fn bracket(host: &str) -> String {
    if host.contains(':') { format!("[{host}]") } else { host.to_owned() }
}

#[derive(Clone, Debug, PartialEq)]
pub enum Status {
    Connecting,
    Connected,
    /// `retrying` is false when only the person can fix it.
    Unreachable { reason: String, retrying: bool },
    TokenRefused,
    NoToken,
}

impl Status {
    pub fn sentence(&self) -> String {
        match self {
            Status::Connecting => "Connecting.".into(),
            Status::Connected => "Connected.".into(),
            Status::Unreachable { reason, retrying: true } => format!("{reason} Trying again."),
            Status::Unreachable { reason, .. } => reason.clone(),
            Status::TokenRefused => "The machine did not accept its access token. Run bento remote token --rotate there and paste the new one.".into(),
            Status::NoToken => "No access token is saved for this machine. Remove it and add it again.".into(),
        }
    }
}

/// One of a machine's projects, as its Sessions list last read it.
#[derive(Clone, Debug)]
pub struct RemoteGroup {
    pub project_id: String,
    pub project: String,
    pub sessions: Vec<ProjectSession>,
}

struct Link {
    token: String,
    client: Option<Client>,
    #[allow(dead_code, reason = "held so its ssh process lives exactly as long as the link")]
    tunnel: Option<Tunnel>,
    /// Tunnel events and checks from an earlier link are dropped.
    generation: u64,
    checking: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Default)]
pub enum Via {
    #[default]
    Ssh,
    Direct,
}

#[derive(Default)]
pub struct AddForm {
    pub via: Via,
    pub name: TextEdit,
    pub target: TextEdit,
    pub port: TextEdit,
    pub connection: TextEdit,
    pub token: TextEdit,
    pub revealed: bool,
    pub error: Option<String>,
}

impl AddForm {
    pub fn new() -> AddForm {
        let mut target = TextEdit::new("");
        target.focused = true;
        AddForm { target, port: TextEdit::new(DEFAULT_PORT.to_string()), ..AddForm::default() }
    }
}

#[derive(Default)]
pub struct Machines {
    pub list: Vec<Machine>,
    pub status: HashMap<String, Status>,
    pub info: HashMap<String, MachineInfo>,
    pub sessions: HashMap<String, Vec<RemoteGroup>>,
    /// Each machine's projects with their repositories' keys, as last read.
    pub catalog: HashMap<String, Vec<crate::placement::Catalogued>>,
    /// This Mac's projects, the same way, to match them with the machines'.
    pub local: Vec<crate::placement::Catalogued>,
    /// Projects being put on a machine, by machine and this Mac's project.
    pub provisions: HashMap<(String, String), crate::placement::Provision>,
    /// The machine a new session starts on, by this Mac's project. Absent is this Mac.
    pub choice: HashMap<String, String>,
    pub boards: HashMap<String, crate::placement::RemoteBoard>,
    pub board_streams: crate::placement::BoardStreams,
    /// The machine picker's menu is open.
    pub picker_open: bool,
    links: HashMap<String, Link>,
    pub started: bool,
    /// This app's version, to say when a machine runs another.
    pub app_version: String,
    pub form: Option<AddForm>,
    next_check: f64,
    generation: u64,
}

impl Machines {
    pub fn client(&self, id: &str) -> Option<Client> {
        self.links.get(id).and_then(|l| l.client.clone())
    }

    pub fn name<'a>(&'a self, id: &'a str) -> &'a str {
        self.list.iter().find(|m| m.id == id).map_or(id, |m| m.name.as_str())
    }

    pub fn status_of(&self, id: &str) -> &Status {
        self.status.get(id).unwrap_or(&Status::Connecting)
    }

    /// The machine runs a different Bento from this app, in words; None when they match or either is unknown.
    pub fn version_note(&self, id: &str) -> Option<String> {
        let theirs = self.info.get(id)?.version.as_deref()?.trim_start_matches('v');
        let ours = self.app_version.trim_start_matches('v');
        (!ours.is_empty() && !theirs.is_empty() && ours != theirs).then(|| format!("Runs Bento {theirs}, and this app is {ours}. Update the older one."))
    }
}

pub enum Msg {
    Tunnel { id: String, generation: u64, event: tunnel::Event },
    Checked {
        id: String,
        generation: u64,
        result: Box<Result<MachineInfo, bento_client::Error>>,
        sessions: Option<Result<Vec<RemoteGroup>, String>>,
        projects: Option<Result<Vec<crate::placement::Catalogued>, String>>,
    },
}

fn file() -> PathBuf {
    data::data_dir().join("mac-app").join("machines.json")
}

fn load() -> Vec<Machine> {
    std::fs::read_to_string(file()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(list: &[Machine]) -> Result<(), String> {
    let path = file();
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(path, text).map_err(|e| e.to_string())
}

fn new_id() -> String {
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
    format!("m-{:x}", nanos ^ u128::from(std::process::id()))
}

/// Beta turned on: read the saved machines and connect to each. Idempotent.
pub fn start(s: &mut State) {
    if s.machines.started {
        return;
    }
    s.machines.started = true;
    s.machines.app_version = crate::sparkle::app_version();
    s.machines.list = load();
    s.machines.choice = crate::placement::load_choice();
    crate::placement::refresh_local(s);
    for id in s.machines.list.iter().map(|m| m.id.clone()).collect::<Vec<_>>() {
        connect(s, &id);
    }
}

/// Beta turned off, or the app is quitting: every tunnel closes.
pub fn stop(s: &mut State) {
    s.machines.links.clear();
    s.machines.status.clear();
    s.machines.sessions.clear();
    s.machines.catalog.clear();
    s.machines.boards.clear();
    s.machines.board_streams.clear();
    s.machines.started = false;
    s.sessions.remote = false;
}

fn connect(s: &mut State, id: &str) {
    let Some(machine) = s.machines.list.iter().find(|m| m.id == id).cloned() else { return };
    s.machines.links.remove(id);
    let Some(token) = keychain::read(id) else {
        s.machines.status.insert(id.to_owned(), Status::NoToken);
        return;
    };
    s.machines.generation += 1;
    let generation = s.machines.generation;
    s.machines.status.insert(id.to_owned(), Status::Connecting);
    match machine.kind {
        Kind::Ssh { target, port } => {
            let (bus, owned) = (s.conn.bus.clone(), id.to_owned());
            let tunnel = Tunnel::start(target, port, move |event| bus.send(AppMsg::Machines(Msg::Tunnel { id: owned.clone(), generation, event })));
            s.machines.links.insert(id.to_owned(), Link { token, client: None, tunnel: Some(tunnel), generation, checking: false });
        }
        Kind::Direct { host, port } => {
            let client = Client::new(&format!("http://{}:{port}", bracket(&host))).ok().map(|c| c.with_token(token.clone()));
            s.machines.links.insert(id.to_owned(), Link { token, client, tunnel: None, generation, checking: false });
            check(s, id);
        }
    }
}

pub fn retry(s: &mut State, id: &str) {
    connect(s, id);
}

fn check(s: &mut State, id: &str) {
    let with_sessions = s.screen == Screen::Sessions;
    let Some(link) = s.machines.links.get_mut(id) else { return };
    let Some(client) = link.client.clone() else { return };
    if link.checking {
        return;
    }
    link.checking = true;
    let (id, generation) = (id.to_owned(), link.generation);
    s.conn.spawn_on(Some(client), move |c| {
        let result = c.machine_info();
        let projects = result.is_ok().then(|| crate::placement::catalogue(&c));
        let sessions = (with_sessions && result.is_ok()).then(|| list_sessions(&c));
        AppMsg::Machines(Msg::Checked { id, generation, result: Box::new(result), sessions, projects })
    });
}

fn list_sessions(c: &Client) -> Result<Vec<RemoteGroup>, String> {
    let mut groups = Vec::new();
    for p in c.list_projects().map_err(data::err)? {
        let sessions = c.list_sessions(&p.id).map_err(data::err)?;
        if !sessions.sessions.is_empty() {
            groups.push(RemoteGroup { project_id: p.id, project: p.name, sessions: sessions.sessions });
        }
    }
    Ok(groups)
}

/// Reads every connected machine's sessions now, for the Sessions page as it opens.
pub fn refresh_sessions(s: &mut State) {
    if !s.machines.started {
        return;
    }
    for id in s.machines.list.iter().map(|m| m.id.clone()).collect::<Vec<_>>() {
        check(s, &id);
    }
}

pub fn apply(s: &mut State, m: Msg) {
    match m {
        Msg::Tunnel { id, generation, .. } | Msg::Checked { id, generation, .. } if s.machines.links.get(&id).is_none_or(|l| l.generation != generation) => {}
        Msg::Tunnel { id, event, .. } => match event {
            tunnel::Event::Connecting => {
                if !matches!(s.machines.status.get(&id), Some(Status::Unreachable { .. })) {
                    s.machines.status.insert(id, Status::Connecting);
                }
            }
            tunnel::Event::Up(port) => {
                if let Some(link) = s.machines.links.get_mut(&id) {
                    link.client = Client::new(&format!("http://127.0.0.1:{port}")).ok().map(|c| c.with_token(link.token.clone()));
                    link.checking = false;
                }
                check(s, &id);
            }
            tunnel::Event::Down { failure, retry_in } => {
                if let Some(link) = s.machines.links.get_mut(&id) {
                    link.client = None;
                }
                let target = match s.machines.list.iter().find(|m| m.id == id).map(|m| &m.kind) {
                    Some(Kind::Ssh { target, .. }) => target.clone(),
                    _ => String::new(),
                };
                s.machines.status.insert(id, Status::Unreachable { reason: failure.sentence(&target), retrying: retry_in.is_some() });
            }
        },
        Msg::Checked { id, result, sessions, projects, .. } => {
            if let Some(link) = s.machines.links.get_mut(&id) {
                link.checking = false;
            }
            let tunneled = s.machines.list.iter().find(|m| m.id == id).is_some_and(|m| matches!(m.kind, Kind::Ssh { .. }));
            let status = match *result {
                Ok(info) => {
                    s.machines.info.insert(id.clone(), info);
                    Status::Connected
                }
                Err(e) if e.status() == Some(401) => Status::TokenRefused,
                Err(e) if e.is_not_found() => Status::Unreachable {
                    reason: "That address answers, but not as a Bento with remote access. Run bento remote status on the machine.".into(),
                    retrying: true,
                },
                Err(_) if tunneled => {
                    let port = match s.machines.list.iter().find(|m| m.id == id).map(|m| &m.kind) {
                        Some(Kind::Ssh { port, .. }) => *port,
                        _ => DEFAULT_PORT,
                    };
                    Status::Unreachable { reason: format!("SSH is up, but Bento is not answering on port {port} there. Run bento remote status on the machine."), retrying: true }
                }
                Err(e) => Status::Unreachable { reason: format!("Could not reach the machine: {}.", data::err(e).trim_end_matches('.')), retrying: true },
            };
            s.machines.status.insert(id.clone(), status);
            // Otherwise rows stay as last read, drawn dimmed while the machine cannot be asked.
            if let Some(Ok(list)) = projects {
                s.machines.catalog.insert(id.clone(), list);
            }
            if let Some(Ok(groups)) = sessions {
                s.machines.sessions.insert(id, groups);
            }
            s.sessions.remote = s.machines.sessions.values().any(|g| !g.is_empty());
            if s.machines.status.values().any(|st| *st == Status::Connected) {
                crate::handoff::resume(s);
            }
        }
    }
}

/// Checks each machine every fifteen seconds; a failed check is what notices a direct machine coming back.
pub fn poll(s: &mut State, t: f64, tx: &mut Tx) -> bool {
    if !s.machines.started || s.machines.list.is_empty() {
        return false;
    }
    if t >= s.machines.next_check {
        s.machines.next_check = t + CHECK_EVERY;
        crate::placement::refresh_local(s);
        for id in s.machines.list.iter().map(|m| m.id.clone()).collect::<Vec<_>>() {
            check(s, &id);
        }
    }
    tx.wake_after(std::time::Duration::from_secs_f64((s.machines.next_check - t).max(0.5)));
    false
}

pub fn remove(s: &mut State, id: &str) {
    s.machines.links.remove(id);
    s.machines.status.remove(id);
    s.machines.info.remove(id);
    s.machines.sessions.remove(id);
    s.machines.catalog.remove(id);
    s.machines.boards.remove(id);
    s.machines.board_streams.retain(|(m, ..), _| m != id);
    s.machines.list.retain(|m| m.id != id);
    s.sessions.remote = s.machines.sessions.values().any(|g| !g.is_empty());
    keychain::remove(id);
    if let Err(e) = save(&s.machines.list) {
        s.toast(e);
    }
    if crate::pages::sessions::showing(s).open.as_ref().is_some_and(|o| o.machine.as_deref() == Some(id)) {
        crate::pages::sessions::close(s);
    }
}

/// What the form says, as a machine and its token, or why it cannot be added.
pub fn parse_form(f: &AddForm) -> Result<(Machine, String), String> {
    let token = f.token.text.trim().to_owned();
    let (kind, fallback) = match f.via {
        Via::Ssh => {
            let target = f.target.text.trim().to_owned();
            if target.is_empty() {
                return Err("Type the SSH address, as you would after ssh in Terminal.".into());
            }
            if !tunnel::valid_target(&target) {
                return Err("That SSH address has a space in it or starts with a dash.".into());
            }
            let port = f.port.text.trim();
            let port = if port.is_empty() { DEFAULT_PORT } else { port.parse::<u16>().ok().filter(|p| *p > 0).ok_or("The Bento port is a number from 1 to 65535.")? };
            let host = tunnel::split_target(&target).0;
            let name = host.rsplit('@').next().unwrap_or(host).to_owned();
            (Kind::Ssh { target, port }, name)
        }
        Via::Direct => {
            let c = parse_connection(f.connection.text.trim())?;
            if !token.is_empty() && token != c.token {
                return Err("The connection string carries its own token. Leave the token field empty.".into());
            }
            return finish(f, Kind::Direct { host: c.host.clone(), port: c.port }, c.host, c.token);
        }
    };
    if token.is_empty() {
        return Err("Paste the access token that bento remote setup printed.".into());
    }
    finish(f, kind, fallback, token)
}

fn finish(f: &AddForm, kind: Kind, fallback: String, token: String) -> Result<(Machine, String), String> {
    if !keychain::valid_token(&token) {
        return Err("That is not a Bento access token. It starts with bnt_.".into());
    }
    let name = f.name.text.trim();
    let name = if name.is_empty() { fallback } else { name.to_owned() };
    Ok((Machine { id: new_id(), name, kind }, token))
}

pub fn add(s: &mut State) {
    let Some(form) = s.machines.form.as_mut() else { return };
    let (machine, token) = match parse_form(form) {
        Ok(v) => v,
        Err(e) => {
            form.error = Some(e);
            return;
        }
    };
    if s.machines.list.iter().any(|m| m.kind == machine.kind) {
        form.error = Some("That machine is already in the list.".into());
        return;
    }
    if let Err(e) = keychain::save(&machine.id, &token) {
        form.error = Some(e);
        return;
    }
    let id = machine.id.clone();
    s.machines.list.push(machine);
    if let Err(e) = save(&s.machines.list) {
        s.toast(e);
    }
    s.machines.form = None;
    connect(s, &id);
}

#[derive(Debug, PartialEq)]
pub struct Connection {
    pub host: String,
    pub port: u16,
    pub token: String,
}

/// `bento://host:port#token`, as `bento serve --remote` prints it. The
/// connection is plain http, so only a loopback or private address is taken.
pub fn parse_connection(input: &str) -> Result<Connection, String> {
    let rest = input.strip_prefix("bento://").ok_or("Paste the bento:// line that bento serve --remote printed.")?;
    let (address, token) = rest.split_once('#').ok_or("The connection string is missing its token after #.")?;
    let address = address.trim_end_matches('/');
    let (host, port) = match address.strip_prefix('[') {
        Some(v6) => {
            let (host, after) = v6.split_once(']').ok_or("That address is not one this app can read.")?;
            (host, after.strip_prefix(':'))
        }
        None => match address.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (address, None),
        },
    };
    let port = match port {
        Some(p) => p.parse::<u16>().ok().filter(|p| *p > 0).ok_or("The port in that connection string is not a number.")?,
        None => DEFAULT_PORT,
    };
    if host.is_empty() {
        return Err("The connection string has no host.".into());
    }
    if !private_address(host) {
        return Err(format!(
            "{host} is a public address, and this connection is not encrypted. Reach the machine over SSH instead: run bento remote setup on it, then add it with its SSH address."
        ));
    }
    Ok(Connection { host: host.to_ascii_lowercase(), port, token: token.trim().to_owned() })
}

/// Loopback, the private ranges, link local, CGNAT (where Tailscale lives), and `.local` names.
pub fn private_address(host: &str) -> bool {
    let host = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local") {
        return true;
    }
    match host.parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => private_v4(ip),
        Ok(IpAddr::V6(ip)) => private_v6(ip),
        Err(_) => false,
    }
}

fn private_v4(ip: Ipv4Addr) -> bool {
    let [a, b, ..] = ip.octets();
    ip.is_loopback() || ip.is_private() || ip.is_link_local() || (a == 100 && (64..128).contains(&b))
}

fn private_v6(ip: Ipv6Addr) -> bool {
    if let Some(v4) = ip.to_ipv4_mapped() {
        return private_v4(v4);
    }
    let first = ip.segments()[0];
    ip.is_loopback() || (first & 0xfe00) == 0xfc00 || (first & 0xffc0) == 0xfe80
}

/// For fixture scenes: machines with a status and what they last said, and no link.
pub fn fixture(s: &mut State, list: Vec<(Machine, Status, Option<MachineInfo>, Vec<RemoteGroup>)>) {
    s.machines.started = true;
    for (m, status, info, groups) in list {
        s.machines.status.insert(m.id.clone(), status);
        if let Some(info) = info {
            s.machines.info.insert(m.id.clone(), info);
        }
        if !groups.is_empty() {
            s.machines.sessions.insert(m.id.clone(), groups);
        }
        s.machines.list.push(m);
    }
    s.sessions.remote = s.machines.sessions.values().any(|g| !g.is_empty());
}

/// Three machines for the scenes: one ready, one on another version, one unreachable.
pub fn sample(s: &mut State, devbox: Vec<RemoteGroup>, nas: Vec<RemoteGroup>) {
    s.settings.beta = true;
    s.machines.app_version = "0.9.4".into();
    let info = |v: serde_json::Value| serde_json::from_value::<MachineInfo>(v).expect("fixture shape");
    let devbox_info = info(serde_json::json!({
        "version": "0.9.4", "migrations": {"applied": 89, "known": 89}, "hostname": "devbox", "platform": "linux", "arch": "x64",
        "sandboxDriver": "docker", "remoteAccess": true, "dataDirFreeBytes": 212_400_000_000u64,
        "agents": [
            {"cli": "claude-code", "label": "Claude Code", "installed": true, "signedIn": true},
            {"cli": "codex", "label": "Codex CLI", "installed": true, "signedIn": true},
            {"cli": "opencode", "label": "opencode", "installed": true, "signedIn": false},
        ]
    }));
    let gpu_info = info(serde_json::json!({
        "version": "0.9.1", "migrations": {"applied": 88, "known": 89}, "hostname": "gpu-box", "platform": "linux", "arch": "arm64",
        "sandboxDriver": "local-process", "remoteAccess": true, "dataDirFreeBytes": 41_900_000_000u64,
        "agents": [{"cli": "claude-code", "label": "Claude Code", "installed": true, "signedIn": true}]
    }));
    fixture(
        s,
        vec![
            (Machine { id: "devbox".into(), name: "devbox".into(), kind: Kind::Ssh { target: "me@devbox.tail1234.ts.net".into(), port: DEFAULT_PORT } }, Status::Connected, Some(devbox_info), devbox),
            (Machine { id: "gpu".into(), name: "gpu-box".into(), kind: Kind::Ssh { target: "ubuntu@gpu-box:2222".into(), port: 4410 } }, Status::Connected, Some(gpu_info), Vec::new()),
            (
                Machine { id: "nas".into(), name: "nas".into(), kind: Kind::Direct { host: "192.168.1.20".into(), port: DEFAULT_PORT } },
                Status::Unreachable { reason: "Could not reach the machine: connection refused.".into(), retrying: true },
                None,
                nas,
            ),
        ],
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_connection_string_is_taken_only_on_a_private_network() {
        let c = parse_connection("bento://192.168.1.20:4400#bnt_abc").unwrap();
        assert_eq!(c, Connection { host: "192.168.1.20".into(), port: 4400, token: "bnt_abc".into() });
        assert_eq!(parse_connection("bento://devbox.local#bnt_x").unwrap().port, DEFAULT_PORT);
        assert_eq!(parse_connection("bento://[fd7a:115c::1]:4500#bnt_x").unwrap().host, "fd7a:115c::1");
        assert!(parse_connection("bento://100.101.1.2:4400#bnt_x").is_ok(), "Tailscale's range");
        let public = parse_connection("bento://8.8.8.8:4400#bnt_x").unwrap_err();
        assert!(public.contains("SSH"), "{public}");
        assert!(parse_connection("bento://example.com:4400#bnt_x").is_err());
        assert!(parse_connection("http://10.0.0.2:4400#bnt_x").is_err());
        assert!(parse_connection("bento://10.0.0.2:4400").is_err());
        assert!(!private_address("172.32.0.1"));
        assert!(private_address("172.31.0.1"));
        assert!(private_address("::ffff:10.0.0.1"));
        assert!(!private_address("::ffff:8.8.8.8"));
    }

    #[test]
    fn the_form_names_a_machine_after_its_host_and_refuses_what_ssh_would_misread() {
        let mut f = AddForm::new();
        f.target = TextEdit::new("me@devbox.tail1234.ts.net");
        f.token = TextEdit::new("bnt_0123456789abcdef");
        let (m, token) = parse_form(&f).unwrap();
        assert_eq!(m.name, "devbox.tail1234.ts.net");
        assert_eq!(m.kind, Kind::Ssh { target: "me@devbox.tail1234.ts.net".into(), port: 4400 });
        assert_eq!(token, "bnt_0123456789abcdef");
        f.target = TextEdit::new("-oProxyCommand=sh");
        assert!(parse_form(&f).is_err());
        f.target = TextEdit::new("me@devbox");
        f.token = TextEdit::new("sk-ant-0123456789");
        assert!(parse_form(&f).is_err());
        f.token = TextEdit::new("bnt_0123456789abcdef");
        f.port = TextEdit::new("99999");
        assert!(parse_form(&f).is_err());
        let mut d = AddForm { via: Via::Direct, ..AddForm::new() };
        d.connection = TextEdit::new("bento://10.0.0.5:4400#bnt_0123456789abcdef");
        let (m, token) = parse_form(&d).unwrap();
        assert_eq!(m.kind, Kind::Direct { host: "10.0.0.5".into(), port: 4400 });
        assert_eq!(token, "bnt_0123456789abcdef");
    }

    #[test]
    fn a_refused_token_and_a_dropped_tunnel_read_as_what_to_do() {
        let mut s = State::new();
        s.machines.list.push(Machine { id: "a".into(), name: "devbox".into(), kind: Kind::Ssh { target: "me@devbox".into(), port: DEFAULT_PORT } });
        s.machines.links.insert("a".into(), Link { token: "bnt_x".into(), client: None, tunnel: None, generation: 2, checking: true });
        let refused = bento_client::Error::from_response(401, r#"{"error":"access token not accepted","code":"REMOTE_TOKEN"}"#.into());
        apply(&mut s, Msg::Checked { id: "a".into(), generation: 2, result: Box::new(Err(refused)), sessions: None, projects: None });
        assert_eq!(s.machines.status_of("a"), &Status::TokenRefused);
        let down = tunnel::Event::Down { failure: tunnel::Failure::Auth, retry_in: None };
        apply(&mut s, Msg::Tunnel { id: "a".into(), generation: 1, event: down.clone() });
        assert_eq!(s.machines.status_of("a"), &Status::TokenRefused, "an older link's event is dropped");
        apply(&mut s, Msg::Tunnel { id: "a".into(), generation: 2, event: down });
        let Status::Unreachable { reason, retrying } = s.machines.status_of("a") else { panic!() };
        assert!(!retrying && reason.contains("ssh me@devbox"), "{reason}");
    }

    /// Only with BENTO_MACHINE_TEST_TARGET (an SSH address), BENTO_MACHINE_TEST_PORT and
    /// BENTO_MACHINE_TEST_TOKEN naming a `bento serve --remote` there.
    #[test]
    fn a_real_machine_connects_over_ssh_and_lists_its_sessions() {
        let (Ok(target), Ok(port), Ok(token)) =
            (std::env::var("BENTO_MACHINE_TEST_TARGET"), std::env::var("BENTO_MACHINE_TEST_PORT"), std::env::var("BENTO_MACHINE_TEST_TOKEN"))
        else {
            return;
        };
        let dir = std::env::temp_dir().join(format!("bento-machine-test-{}", std::process::id()));
        // SAFETY: the only test that sets it, and it reads it back on this thread.
        unsafe { std::env::set_var("BENTO_DATA_DIR", &dir) };
        let mut s = State::new();
        s.screen = Screen::Sessions;
        s.machines.form = Some(AddForm { target: TextEdit::new(target), port: TextEdit::new(port), token: TextEdit::new(token), ..AddForm::new() });
        add(&mut s);
        assert!(s.machines.form.is_none(), "{:?}", s.machines.form.as_ref().and_then(|f| f.error.clone()));
        let id = s.machines.list[0].id.clone();
        let until = std::time::Instant::now() + std::time::Duration::from_secs(40);
        while *s.machines.status_of(&id) != Status::Connected || !s.machines.sessions.contains_key(&id) {
            assert!(std::time::Instant::now() < until, "{:?}", s.machines.status_of(&id));
            if let Some(AppMsg::Machines(m)) = s.conn.next(std::time::Duration::from_secs(1)) {
                apply(&mut s, m);
            }
        }
        assert!(!s.machines.info[&id].hostname.is_empty());
        assert!(s.machines.client(&id).is_some_and(|c| c.base_url().starts_with("http://127.0.0.1:")));
        remove(&mut s, &id);
        assert!(keychain::read(&id).is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn machines_round_trip_through_their_file_format() {
        let list = vec![
            Machine { id: "m-1".into(), name: "devbox".into(), kind: Kind::Ssh { target: "me@devbox".into(), port: 4400 } },
            Machine { id: "m-2".into(), name: "nas".into(), kind: Kind::Direct { host: "10.0.0.5".into(), port: 4401 } },
        ];
        let text = serde_json::to_string(&list).unwrap();
        assert!(!text.contains("bnt_"));
        assert_eq!(serde_json::from_str::<Vec<Machine>>(&text).unwrap(), list);
        assert_eq!(list[0].address(), "ssh me@devbox");
        assert_eq!(list[1].address(), "http://10.0.0.5:4401");
    }

    #[test]
    fn a_version_note_shows_only_when_both_are_known_and_differ() {
        let mut m = Machines { app_version: "0.9.0".into(), ..Machines::default() };
        let info = |v: &str| serde_json::from_value::<MachineInfo>(serde_json::json!({"hostname": "devbox", "version": v})).unwrap();
        m.info.insert("a".into(), info("v0.9.0"));
        assert_eq!(m.version_note("a"), None);
        m.info.insert("a".into(), info("0.8.2"));
        assert!(m.version_note("a").unwrap().contains("0.8.2"));
        m.app_version.clear();
        assert_eq!(m.version_note("a"), None);
    }
}
