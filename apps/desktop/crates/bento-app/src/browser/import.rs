//! Bringing sign ins over from the person's browser: offered once in a
//! notice they can ignore, and always there in Settings, Browser. It happens
//! in this app and not the server, so no agent can ask for it.

use std::path::PathBuf;
#[cfg(any(test, target_os = "macos"))]
use std::path::Path;

use super::web_view;
use crate::data;
use crate::state::State;

#[derive(Default)]
pub struct Import {
    /// The browser being read.
    pub busy: Option<&'static str>,
    /// How the last import went.
    pub outcome: Option<Result<String, String>>,
    /// Clearing was pressed once and waits for the second press.
    pub confirming_clear: bool,
}

pub enum Msg {
    #[cfg(target_os = "macos")]
    Read { from: &'static str, cookies: Result<Vec<super::cookies::Cookie>, String> },
    Cleared,
}

/// A browser whose cookies Bento can read.
#[derive(Clone, Debug, PartialEq)]
pub struct Source {
    pub name: &'static str,
    bundle: &'static str,
    cookies: PathBuf,
    /// The keychain item with the key to its cookies: service and account. Firefox has none.
    keychain: Option<(&'static str, &'static str)>,
}

#[cfg(any(test, target_os = "macos"))]
/// Name, bundle id, folder under Application Support, keychain service and account.
const CHROME_FAMILY: [(&str, &str, &str, &str, &str); 6] = [
    ("Chrome", "com.google.Chrome", "Google/Chrome", "Chrome Safe Storage", "Chrome"),
    ("Arc", "company.thebrowser.Browser", "Arc/User Data", "Arc Safe Storage", "Arc"),
    ("Brave", "com.brave.Browser", "BraveSoftware/Brave-Browser", "Brave Safe Storage", "Brave"),
    ("Edge", "com.microsoft.edgemac", "Microsoft Edge", "Microsoft Edge Safe Storage", "Microsoft Edge"),
    ("Vivaldi", "com.vivaldi.Vivaldi", "Vivaldi", "Vivaldi Safe Storage", "Vivaldi"),
    ("Chromium", "org.chromium.Chromium", "Chromium", "Chromium Safe Storage", "Chromium"),
];

#[cfg(any(test, target_os = "macos"))]
/// The browsers here that Bento can read, the person's default one first.
/// Safari is not one of them: macOS keeps its cookies from other apps.
fn sources_in(support: &Path, default: Option<&str>) -> Vec<Source> {
    let chrome = CHROME_FAMILY.iter().filter_map(|&(name, bundle, dir, service, account)| {
        let cookies = chrome_cookies(&support.join(dir))?;
        Some(Source { name, bundle, cookies, keychain: Some((service, account)) })
    });
    let firefox = firefox_cookies(&support.join("Firefox/Profiles")).map(|cookies| Source { name: "Firefox", bundle: "org.mozilla.firefox", cookies, keychain: None });
    let mut found: Vec<Source> = chrome.chain(firefox).collect();
    found.sort_by_key(|s| !default.is_some_and(|d| d.eq_ignore_ascii_case(s.bundle)));
    found
}

#[cfg(any(test, target_os = "macos"))]
/// The cookies of the profile last used.
fn chrome_cookies(dir: &Path) -> Option<PathBuf> {
    let state = std::fs::read_to_string(dir.join("Local State")).ok().and_then(|t| serde_json::from_str::<serde_json::Value>(&t).ok());
    let last = state.as_ref().and_then(|s| s["profile"]["last_used"].as_str()).filter(|p| !p.contains(['/', '\\']) && !p.starts_with('.'));
    let profile = |name: &str| ["Network/Cookies", "Cookies"].map(|file| dir.join(name).join(file)).into_iter().find(|p| p.is_file());
    last.and_then(profile).or_else(|| profile("Default"))
}

#[cfg(any(test, target_os = "macos"))]
fn firefox_cookies(profiles: &Path) -> Option<PathBuf> {
    let files = std::fs::read_dir(profiles).ok()?.flatten().map(|e| e.path().join("cookies.sqlite")).filter(|p| p.is_file());
    files.max_by_key(|p| std::fs::metadata(p).and_then(|m| m.modified()).ok())
}

#[cfg(target_os = "macos")]
pub fn sources() -> Vec<Source> {
    let Some(home) = crate::shell_env::home() else { return Vec::new() };
    sources_in(&home.join("Library/Application Support"), web_view::default_browser().as_deref())
}

#[cfg(not(target_os = "macos"))]
pub fn sources() -> Vec<Source> {
    Vec::new()
}

fn offered_file() -> PathBuf {
    data::data_dir().join("mac-app").join("browser-import-offered")
}

/// Offers the default browser's sign ins the first time the panel opens.
pub fn offer(s: &mut State) {
    if offered_file().exists() {
        return;
    }
    let Some(source) = default_source(sources()) else { return };
    let file = offered_file();
    let _ = file.parent().map(std::fs::create_dir_all);
    let _ = std::fs::write(file, "");
    say_offer(s, source.name);
}

fn say_offer(s: &mut State, name: &str) {
    s.toast_with(format!("Bring your {name} sign ins into Bento's browser? Agents you let use it are signed in too."), "Import", |s, _| {
        if let Some(source) = default_source(sources()) {
            start(s, source);
        }
    });
}

fn default_source(sources: Vec<Source>) -> Option<Source> {
    #[cfg(target_os = "macos")]
    let default = web_view::default_browser();
    #[cfg(not(target_os = "macos"))]
    let default: Option<String> = None;
    sources.into_iter().find(|s| default.as_deref().is_some_and(|d| d.eq_ignore_ascii_case(s.bundle)))
}

/// Reads the cookies off the UI thread, since macOS asks the person for their keychain first.
#[cfg(target_os = "macos")]
pub fn start(s: &mut State, source: Source) {
    let import = &mut s.browsing.import;
    if import.busy.is_some() {
        return;
    }
    import.busy = Some(source.name);
    import.outcome = None;
    let bus = s.conn.bus.clone();
    std::thread::spawn(move || bus.send(super::Msg::Import(Msg::Read { from: source.name, cookies: read(&source) })));
}

#[cfg(not(target_os = "macos"))]
pub fn start(_: &mut State, _: Source) {}

#[cfg(target_os = "macos")]
fn read(source: &Source) -> Result<Vec<super::cookies::Cookie>, String> {
    use super::cookies;
    let Some((service, account)) = source.keychain else { return cookies::firefox(&source.cookies) };
    let password = security_framework::passwords::get_generic_password(service, account)
        .map_err(|_| format!("Bento was not given the key to {}'s cookies in your keychain.", source.name))?;
    cookies::chrome(&source.cookies, &String::from_utf8_lossy(&password))
}

pub fn clear(s: &mut State) {
    let import = &mut s.browsing.import;
    if !std::mem::replace(&mut import.confirming_clear, true) {
        return;
    }
    import.confirming_clear = false;
    let bus = s.conn.bus.clone();
    web_view::clear_data(move || bus.send(super::Msg::Import(Msg::Cleared)));
}

pub fn apply(s: &mut State, m: Msg) {
    let outcome: Result<String, String> = match m {
        #[cfg(target_os = "macos")]
        Msg::Read { from, cookies } => {
            s.browsing.import.busy = None;
            cookies.map(|c| {
                let added = web_view::add_cookies(&c);
                crate::telemetry::capture("browser_imported", serde_json::json!({ "from": from }));
                format!("Brought over {added} cookies from {from}. Reload a page to see it signed in.")
            })
        }
        Msg::Cleared => Ok("Bento's browser is signed out everywhere.".into()),
    };
    s.toast(match &outcome {
        Ok(said) | Err(said) => said.clone(),
    });
    s.browsing.import.outcome = Some(outcome);
}

/// For the scenes, which have no other browser to find.
pub fn pretend(names: &[&'static str]) -> Vec<Source> {
    names.iter().map(|&name| Source { name, bundle: "", cookies: PathBuf::new(), keychain: None }).collect()
}

pub fn pretend_offer(s: &mut State) {
    say_offer(s, "Chrome");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn touch(path: PathBuf) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, "").unwrap();
    }

    #[test]
    fn the_default_browser_comes_first_with_its_last_used_profile() {
        let dir = tempfile::tempdir().unwrap();
        let at = |p: &str| dir.path().join(p);
        touch(at("Google/Chrome/Default/Cookies"));
        touch(at("BraveSoftware/Brave-Browser/Default/Network/Cookies"));
        touch(at("BraveSoftware/Brave-Browser/Profile 2/Network/Cookies"));
        std::fs::write(at("BraveSoftware/Brave-Browser/Local State"), r#"{"profile":{"last_used":"Profile 2"}}"#).unwrap();
        touch(at("Firefox/Profiles/x.default/cookies.sqlite"));
        let found = sources_in(dir.path(), Some("com.brave.browser"));
        assert_eq!(found.iter().map(|s| s.name).collect::<Vec<_>>(), ["Brave", "Chrome", "Firefox"]);
        assert_eq!(found[0].cookies, at("BraveSoftware/Brave-Browser/Profile 2/Network/Cookies"));
        assert!(sources_in(&at("nowhere"), None).is_empty());
    }
}
