//! Ways to give agents credentials other than an API key: a personal Claude or ChatGPT
//! subscription, a Claude subscription token, and this machine's own Claude login. Tokens
//! stay on the server; nothing here shows one back.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bento_client::{AccountLogin, AgentAccount, Client, MachineSettings};
use rune::{El, TextEdit, Tx, col, el, row, spacer};
use rune_kit::{Button, ButtonVariant, Collapsible, IconButton, IconButtonVariant, Kit, TextInput};

use super::agents::{input, save, saved_secret};
use super::{Load, Msg, Reload, line, note, panel, state_line, title_row};
use crate::icons;
use crate::data;
use crate::state::State;
use crate::theme::{Tokens, label, mono};

pub const TOKEN: &str = "CLAUDE_CODE_OAUTH_TOKEN";

/// The server keeps a login attempt this long.
const LOGIN_TTL: Duration = Duration::from_secs(15 * 60);

/// (provider, name, tools), as the console lists them.
const ACCOUNTS: [(&str, &str, &str); 2] = [("anthropic", "Claude", "Claude Code and Pi"), ("openai-codex", "ChatGPT", "Codex and Pi")];

/// How a subscription stands, as its row says it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Standing {
    Connected,
    Reconnect,
    NotConnected,
}

impl Standing {
    fn of(account: Option<&AgentAccount>) -> Standing {
        match account {
            Some(a) if a.reconnect_required => Standing::Reconnect,
            Some(_) => Standing::Connected,
            None => Standing::NotConnected,
        }
    }
}

/// The row's second line: the tools the account serves, how it stands, and for Claude the
/// other way it is reached when the account itself is not connected.
pub fn account_line(tools: &str, standing: Standing, other: Option<&str>) -> String {
    let status = match standing {
        Standing::Connected => "Connected",
        Standing::Reconnect => "Reconnect required",
        Standing::NotConnected => "Not connected",
    };
    match other.filter(|_| standing != Standing::Connected) {
        Some(o) => format!("{tools} · {status} · {o}"),
        None => format!("{tools} · {status}"),
    }
}

pub struct Login {
    pub provider: &'static str,
    pub id: String,
    pub url: String,
    /// ChatGPT's device code; Claude has none and asks for a pasted code instead.
    pub user_code: Option<String>,
    pub code: TextEdit,
    pub revealed: bool,
    interval: u64,
    stop: Arc<AtomicBool>,
}

impl Login {
    pub fn new(provider: &'static str, l: AccountLogin) -> Login {
        Login { provider, id: l.id, url: l.url, user_code: l.user_code, code: TextEdit::new(""), revealed: false, interval: l.interval, stop: Arc::new(AtomicBool::new(false)) }
    }
}

impl Drop for Login {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

#[derive(Default)]
pub struct Connections {
    pub accounts: Load<Vec<AgentAccount>>,
    pub login: Option<Login>,
    pub error: Option<String>,
    pub busy: bool,
    /// Present only on a local server.
    pub machine: Option<MachineSettings>,
    /// "Other ways to connect Claude" is open.
    pub other_open: bool,
}

pub fn enter(s: &mut State) {
    let c = &mut s.settings.agents.connections;
    c.accounts = Load::Loading;
    c.login = None;
    c.error = None;
    c.busy = false;
    load_accounts(s);
    load_machine(s);
}

pub fn load_accounts(s: &mut State) {
    s.conn.spawn(|c| Msg::Accounts(c.agent_accounts().map(|a| a.accounts).map_err(data::err)));
}

pub fn load_machine(s: &mut State) {
    s.conn.spawn(|c| Msg::Machine(c.machine_settings().ok().filter(|m| m.mode == "local")));
}

fn conn(s: &mut State) -> &mut Connections {
    &mut s.settings.agents.connections
}

fn act(s: &mut State, work: impl FnOnce(&Client) -> Result<(), String> + Send + 'static) {
    let c = conn(s);
    c.busy = true;
    c.error = None;
    if !s.conn.spawn(move |c| Msg::AccountActed(work(&c))) {
        conn(s).busy = false;
    }
}

pub fn acted(s: &mut State, result: Result<(), String>) {
    let c = conn(s);
    c.busy = false;
    if let Err(e) = result {
        c.error = Some(e);
    }
    load_accounts(s);
}

fn connect(s: &mut State, provider: &'static str) {
    let c = conn(s);
    c.busy = true;
    c.error = None;
    if !s.conn.spawn(move |c| Msg::LoginStarted { provider, result: c.connect_agent_account(provider).map_err(data::err) }) {
        conn(s).busy = false;
    }
}

pub fn started(s: &mut State, provider: &'static str, result: Result<AccountLogin, String>) {
    conn(s).busy = false;
    let l = match result {
        Ok(l) => Login::new(provider, l),
        Err(e) => return conn(s).error = Some(e),
    };
    if l.user_code.is_some() {
        let (id, stop, every) = (l.id.clone(), l.stop.clone(), Duration::from_secs(l.interval.max(5)));
        s.conn.spawn(move |c| Msg::LoginEnded { id: id.clone(), result: wait_for_approval(&c, provider, &id, every, &stop) });
    }
    conn(s).login = Some(l);
}

/// Asks until the person approves the code, the attempt lapses, or it is cancelled
/// (`Ok(false)`, which nothing reports).
fn wait_for_approval(c: &Client, provider: &str, id: &str, every: Duration, stop: &AtomicBool) -> Result<bool, String> {
    let until = Instant::now() + LOGIN_TTL;
    loop {
        let wake = Instant::now() + every;
        while Instant::now() < wake {
            if stop.load(Ordering::Relaxed) {
                return Ok(false);
            }
            std::thread::sleep(Duration::from_millis(250));
        }
        if Instant::now() >= until {
            return Err("Login expired. Connect again to get a new code.".into());
        }
        match c.complete_agent_account(provider, id, None) {
            Ok(r) if r.status == "connected" => return Ok(true),
            Ok(_) => {}
            Err(e) => return Err(data::err(e)),
        }
    }
}

fn finish(s: &mut State) {
    let c = conn(s);
    let Some(l) = c.login.as_ref() else { return };
    let code = l.code.text.trim().to_owned();
    if code.is_empty() || c.busy {
        return;
    }
    let (provider, id) = (l.provider, l.id.clone());
    c.busy = true;
    c.error = None;
    let sent = s.conn.spawn(move |c| {
        let result = c.complete_agent_account(provider, &id, Some(&code)).map(|r| r.status == "connected").map_err(data::err);
        Msg::LoginEnded { id, result }
    });
    if !sent {
        conn(s).busy = false;
    }
}

pub fn ended(s: &mut State, id: String, result: Result<bool, String>) {
    let c = conn(s);
    let Some(l) = c.login.as_ref().filter(|l| l.id == id) else { return };
    let polled = l.user_code.is_some();
    c.busy = false;
    match result {
        Ok(true) => {
            c.login = None;
            load_accounts(s);
        }
        Ok(false) => {}
        Err(e) => {
            c.error = Some(e);
            // A pasted code can be pasted again; a device code that failed is spent.
            if polled {
                c.login = None;
            }
        }
    }
}

fn cancel(s: &mut State) {
    let Some(l) = conn(s).login.take() else { return };
    let (provider, id) = (l.provider, l.id.clone());
    drop(l);
    act(s, move |c| c.cancel_agent_account_login(provider, &id).map_err(data::err));
}

fn disconnect(s: &mut State, provider: &'static str) {
    conn(s).login = None;
    act(s, move |c| c.disconnect_agent_account(provider).map_err(data::err));
}

fn open(s: &mut State, tx: &mut Tx, url: &str) {
    if let Err(e) = tx.open_url(url) {
        s.toast(e.to_string());
    }
}

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let c = &s.settings.agents.connections;
    let mut p = panel("agents-subscriptions", t)
        .child(title_row("Subscriptions", None, t))
        .child(note("Runs you start use your own plan before API keys. Nobody else on the team can use it.", t));
    if let Some(e) = &c.error {
        p = p.child(label(e.clone(), 12.5, 450.0, t.failed).wrap().selectable(true).key("subscription-error"));
    }
    let accounts = match &c.accounts {
        Load::Ready(a) => a,
        Load::Loading => return p.child(state_line("Loading personal connections…", t)),
        Load::Failed(_) => {
            return p.child(
                row()
                    .w_full()
                    .gap(10.0)
                    .center_y()
                    .child(note("Account connection status is unavailable.", t))
                    .child(spacer())
                    .child(icons::button(&icons::RETRY, "Retry").variant(IconButtonVariant::Neutral).disabled(c.busy).on_press(load_accounts).build(k).key("subscriptions-retry")),
            );
        }
    };
    for (n, (provider, name, tools)) in ACCOUNTS.into_iter().enumerate() {
        if n > 0 {
            p = p.child(line(t));
        }
        let standing = Standing::of(accounts.iter().find(|a| a.provider == provider));
        let other = if provider == "anthropic" { other_way(s) } else { None };
        p = p.child(account_row(c, provider, name, &account_line(tools, standing, other), standing, t, k));
        if let Some(l) = c.login.as_ref().filter(|l| l.provider == provider) {
            p = p.child(col().w_full().pl(17.0).child(login(c, l, t, k)));
        }
        if provider == "anthropic"
            && c.machine.is_some()
        {
            p = p.child(claude(s, t, k));
        }
    }
    // Sharing this machine's logins covers every agent CLI, not one subscription, so it is a
    // row of its own, and its warning shows whenever it is on.
    if let Some(m) = c.machine.as_ref().filter(|m| m.can_share_machine_login != Some(false)) {
        p = p.child(line(t)).child(machine(s, m, t, k));
    }
    p
}

/// What else gives agents Claude: a saved token.
fn other_way(s: &State) -> Option<&'static str> {
    s.settings.agents.connections.machine.as_ref()?;
    match &s.settings.agents.secrets {
        Load::Ready(list) if saved_secret(list, TOKEN).is_some() => Some("Token saved"),
        _ => None,
    }
}

fn account_row(c: &Connections, provider: &'static str, name: &str, detail: &str, standing: Standing, t: &Tokens, k: &Kit) -> El {
    let tone = match standing {
        Standing::Connected => t.succeeded,
        Standing::Reconnect => t.gated,
        Standing::NotConnected => t.idle,
    };
    let mut r = row()
        .key(format!("subscription-{provider}"))
        .w_full()
        .py(2.0)
        .gap(10.0)
        .center_y()
        .child(el().size(7.0, 7.0).radius(3.5).fill(tone))
        .child(col().grow(1.0).shrink().gap(2.0).child(label(name.to_owned(), 13.0, 550.0, t.text)).child(note(detail.to_owned(), t)));
    // One button: connect what is not connected, disconnect what is. An account that needs
    // signing in again offers that first, and keeps Disconnect beside it.
    if standing != Standing::Connected {
        r = r.child(
            Button::new(if standing == Standing::Reconnect { "Reconnect" } else { "Connect" })
                .variant(ButtonVariant::Neutral)
                .disabled(c.busy || c.login.is_some())
                .on_press(move |s: &mut State| connect(s, provider))
                .build(k)
                .key(format!("subscription-connect-{provider}")),
        );
    }
    if standing != Standing::NotConnected {
        r = r.child(
            Button::new("Disconnect")
                .variant(ButtonVariant::Neutral)
                .disabled(c.busy)
                .on_press(move |s: &mut State| disconnect(s, provider))
                .build(k)
                .key(format!("subscription-disconnect-{provider}")),
        );
    }
    r
}

fn login(c: &Connections, l: &Login, t: &Tokens, k: &Kit) -> El {
    let name = if l.provider == "anthropic" { "Claude" } else { "ChatGPT" };
    let url = l.url.clone();
    let mut b = col()
        .key("subscription-login")
        .w_full()
        .gap(10.0)
        .padding(12.0)
        .radius(8.0)
        .fill(t.raised)
        .child(
            row()
                .w_full()
                .center_y()
                .child(
                    Button::new(format!("Open {name} sign in"))
                        .variant(ButtonVariant::Neutral)
                        .on_press_tx(move |s: &mut State, tx: &mut Tx| open(s, tx, &url))
                        .build(k)
                        .key("subscription-open"),
                )
                .child(spacer())
                .child(icons::button(&icons::CLOSE, "Cancel connection").disabled(c.busy).on_press(cancel).build(k).key("subscription-cancel")),
        );
    match &l.user_code {
        Some(code) => {
            b = b
                .child(device_code(code, t, k))
                .child(note("Waiting for you to approve this connection. The code expires after 15 minutes.", t));
        }
        None => {
            let finish_tx = |s: &mut State, _: &mut Tx| finish(s);
            let eye = IconButton::new(if l.revealed { k.glyph.eye_off } else { k.glyph.eye })
                .variant(IconButtonVariant::GhostMuted)
                .label(if l.revealed { "Hide the code" } else { "Show the code" })
                .on_press(|s: &mut State| {
                    if let Some(l) = conn(s).login.as_mut() {
                        l.revealed ^= true;
                    }
                })
                .build(k)
                .key("subscription-reveal");
            let field = TextInput::new(&l.code)
                .label("Authorization code")
                .placeholder("code#state")
                .width(None)
                .spellcheck(false)
                .secure()
                .revealed(l.revealed)
                .trailing(eye)
                .disabled(c.busy)
                .on_edit(|s: &mut State| &mut conn(s).login.as_mut().expect("a login is open").code)
                .on_submit(finish_tx)
                .build(k)
                .key("subscription-code-input");
            b = b.child(label("Paste the complete authorization code", 12.5, 600.0, t.text)).child(
                row()
                    .w_full()
                    .gap(8.0)
                    .center_y()
                    .child(col().grow(1.0).shrink().child(field))
                    .child(
                        Button::new("Finish connection")
                            .variant(ButtonVariant::Contrast)
                            .disabled(c.busy || l.code.text.trim().is_empty())
                            .on_press_tx(finish_tx)
                            .build(k)
                            .key("subscription-finish"),
                    ),
            );
        }
    }
    b
}

/// "Use a Claude token instead": a `claude setup-token` token, for a Claude account that is not
/// connected here.
fn claude(s: &State, t: &Tokens, k: &Kit) -> El {
    let open = s.settings.agents.connections.other_open;
    let mut section = Collapsible::new("Use a Claude token instead", open)
        .ghost()
        .arrow_always()
        .on_toggle(|s: &mut State| s.settings.agents.connections.other_open ^= true);
    if open {
        section = section.child(token(s, t, k));
    }
    col().key("agents-claude").w_full().pl(17.0).child(section.build(k))
}

fn token(s: &State, t: &Tokens, k: &Kit) -> El {
    let busy = s.settings.busy;
    let saved = match &s.settings.agents.secrets {
        Load::Ready(list) => saved_secret(list, TOKEN).map(|x| x.hint.clone().unwrap_or_else(|| "saved".into())),
        _ => None,
    };
    let edit = s.settings.agents.inputs.get(TOKEN);
    let empty = TextEdit::new("");
    let edit = edit.unwrap_or(&empty);
    let revealed = s.settings.agents.revealed.contains(TOKEN);
    let eye = IconButton::new(if revealed { k.glyph.eye_off } else { k.glyph.eye })
        .variant(IconButtonVariant::GhostMuted)
        .label(if revealed { "Hide the token" } else { "Show the token" })
        .on_press(|s: &mut State| {
            let r = &mut s.settings.agents.revealed;
            if !r.remove(TOKEN) {
                r.insert(TOKEN);
            }
        })
        .build(k)
        .key("token-reveal");
    let field = TextInput::new(edit)
        .label("Claude subscription token")
        .placeholder("Paste a claude setup-token")
        .width(None)
        .spellcheck(false)
        .secure()
        .revealed(revealed)
        .trailing(eye)
        .disabled(busy)
        .on_edit(|s: &mut State| input(s, TOKEN))
        .on_submit(|s: &mut State, _: &mut Tx| save(s, TOKEN))
        .build(k)
        .key("token-input");
    let mut p = col()
        .key("claude-other")
        .w_full()
        .gap(10.0)
        .pt(4.0)
        .pb(4.0)
        .child(note("Get a token with claude setup-token. Replace it once it has expired.", t))
        .child(
            row()
                .w_full()
                .gap(8.0)
                .center_y()
                .child(col().grow(1.0).shrink().child(field))
                .child(
                    Button::new(if saved.is_some() { "Replace" } else { "Save" })
                        .variant(ButtonVariant::Neutral)
                        .disabled(busy || edit.text.trim().is_empty())
                        .on_press_tx(|s: &mut State, _: &mut Tx| save(s, TOKEN))
                        .build(k)
                        .key("token-save"),
                ),
        );
    if let Some(hint) = saved {
        p = p.child(mono(format!("Saved ({hint})."), 12.0, t.dim).key("token-saved"));
    }
    p
}

/// What VoiceOver and the row say about sharing this machine's logins.
pub fn machine_line(sharing: bool, who: &str) -> String {
    let state = if sharing { "On" } else { "Off" };
    format!("Claude Code, Codex and the other agent CLIs signed in on this Mac · {state} · {who}")
}

/// This machine's own logins, lent to every agent's sandbox while sharing is on.
fn machine(s: &State, m: &MachineSettings, t: &Tokens, k: &Kit) -> El {
    let busy = s.settings.busy;
    let who = match &m.claude {
        Some(c) if c.logged_in => {
            let email = c.email.as_ref().map(|e| format!(" as {e}")).unwrap_or_default();
            let plan = c.subscription_type.as_ref().map(|p| format!(" on a {p} plan")).unwrap_or_default();
            format!("Claude Code is signed in{email}{plan}.")
        }
        _ => "Claude Code is not signed in. Run claude auth login here, then reopen this panel.".into(),
    };
    let share = !m.share_agent_auth;
    let toggle = move |s: &mut State, _: &mut Tx| {
        s.settings.busy = true;
        if !s.conn.spawn(move |c| Msg::Acted { reload: Reload::Machine, result: c.set_share_agent_auth(share).map_err(data::err) }) {
            s.settings.busy = false;
        }
    };
    let tone = if m.share_agent_auth { t.gated } else { t.idle };
    let row = row()
        .key("machine-login")
        .w_full()
        .py(2.0)
        .gap(10.0)
        .center_y()
        .child(el().size(7.0, 7.0).radius(3.5).fill(tone))
        .child(
            col()
                .grow(1.0)
                .shrink()
                .gap(2.0)
                .child(label("This Mac's logins", 13.0, 550.0, t.text))
                .child(note(machine_line(m.share_agent_auth, &who), t)),
        )
        .child(
            Button::new(if m.share_agent_auth { "Stop sharing" } else { "Share" })
                .variant(ButtonVariant::Neutral)
                .disabled(busy || m.pinned_by_env)
                .on_press_tx(toggle)
                .build(k)
                .key("machine-share"),
        );
    let mut c = col().key("machine").w_full().gap(8.0).child(row);
    if m.pinned_by_env {
        c = c.child(note("BENTO_SHARE_AGENT_AUTH is set, so this is decided when the server starts.", t).pl(17.0));
    }
    if m.share_agent_auth {
        c = c.child(
            label("Sharing is on. Every agent sandbox gets these logins, and an agent can read anything its sandbox can, so use it only on repositories you trust.", 12.0, 450.0, t.gated)
                .wrap()
                .pl(17.0)
                .key("machine-share-warning"),
        );
    }
    c
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_machine_row_names_every_cli_it_shares() {
        let line = machine_line(true, "Claude Code is signed in.");
        assert!(line.contains("Codex") && line.contains("· On ·"), "{line}");
        assert!(machine_line(false, "").contains("· Off ·"));
    }

    #[test]
    fn a_row_says_its_tools_and_standing() {
        assert_eq!(account_line("Codex and Pi", Standing::NotConnected, None), "Codex and Pi · Not connected");
        assert_eq!(account_line("Claude Code and Pi", Standing::Connected, Some("Token saved")), "Claude Code and Pi · Connected");
        assert_eq!(
            account_line("Claude Code and Pi", Standing::NotConnected, Some("Token saved")),
            "Claude Code and Pi · Not connected · Token saved"
        );
        assert_eq!(account_line("Codex and Pi", Standing::Reconnect, None), "Codex and Pi · Reconnect required");
    }
}

/// The device code a person types on the provider's page: selectable, with a copy button beside
/// it, because retyping eight characters from one window into another is where codes go wrong.
fn device_code(code: &str, t: &Tokens, k: &Kit) -> El {
    let copied = code.to_owned();
    let copy = icons::button(&icons::COPY, "Copy the code")
        .on_press_tx(move |s: &mut State, tx: &mut Tx| {
            tx.copy(copied.clone());
            s.toast("Copied the code.");
        })
        .build(k)
        .key("subscription-copy");
    row()
        .gap(8.0)
        .center_y()
        .child(label("Enter this code:", 12.5, 450.0, t.text))
        .child(
            row()
                .gap(4.0)
                .center_y()
                .pl(10.0)
                .pr(2.0)
                .py(2.0)
                .radius(6.0)
                .fill(t.panel)
                .border(1.0, t.line)
                .child(mono(code.to_owned(), 14.0, t.text).selectable(true).key("subscription-code"))
                .child(copy),
        )
}
