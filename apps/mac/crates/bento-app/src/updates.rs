//! Automatic updates, as the Electron app has them (`apps/desktop/src/updates.ts`): a check 30
//! seconds after launch and then every six hours, stable releases only and never a downgrade,
//! the download in the background, and a toast that stays until the person restarts or
//! dismisses it. Installing always waits for the person.
//!
//! Sparkle 2 downloads, verifies and installs (`sparkle.rs`, macOS only). Everything here is
//! plain Rust so the rules build and are tested on every platform: Sparkle reports what it did
//! as an [`Event`], and what the person asks for comes back as a [`Request`] for Sparkle.

// Sparkle reads most of this; elsewhere the tests do.
#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

/// Seconds after launch before the first check. Sparkle's own schedule takes over after it
/// (`SUScheduledCheckInterval` in the Info.plist `scripts/package.sh` writes).
pub const FIRST_CHECK_AFTER: f64 = 30.0;
/// Seconds between scheduled checks: `SUScheduledCheckInterval`, written by `package.sh` (a
/// test holds the two together).
#[cfg(test)]
const CHECK_INTERVAL: u32 = 6 * 60 * 60;
/// Where a release's files are downloaded from. An update from anywhere else is refused.
pub const RELEASES: &str = "https://github.com/danielpang/bento/releases/download";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Phase {
    Idle,
    Checking,
    Downloading,
    /// Sparkle holds an update it has not downloaded (one that needs a password to install,
    /// or a person who turned automatic downloads off in its window). Its window installs it.
    Available,
    /// Downloaded and verified, waiting for the person to restart.
    Ready,
    Installing,
}

/// What Sparkle reported.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Event {
    /// A valid update was found; with automatic downloads on, it is downloading now.
    Found(String),
    /// The update is downloaded and staged; Sparkle installs it when Bento quits, or now on
    /// [`Request::Install`].
    Ready(String),
    /// Sparkle would show an update in its own window; the toast stands in for it.
    Available(String),
    /// The check found nothing newer.
    UpToDate,
    /// The check or the download failed. A background failure says nothing.
    Failed,
    /// The update cycle ended, however it went.
    Finished,
    /// Sparkle's window for an update closed (installed, dismissed or skipped).
    SessionEnded,
    /// The person brought Sparkle's window for an update to the front: it owns the update now.
    Attended,
}

/// What Sparkle should do.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Request {
    /// The launch check: no window unless an update needs one.
    CheckInBackground,
    /// The menu's check: Sparkle's window shows progress, "up to date", or the failure.
    CheckWithWindow,
    /// Quit, install the staged update, and relaunch.
    Install,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum NoticeAction {
    Restart,
    Review,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Notice {
    pub version: String,
    pub action: NoticeAction,
    /// Installing: the toast says so and offers nothing.
    pub busy: bool,
}

impl Notice {
    pub fn title(&self) -> String {
        match (self.busy, self.action) {
            (true, _) => format!("Installing Bento {}", self.version),
            (false, NoticeAction::Restart) => format!("Bento {} is ready", self.version),
            (false, NoticeAction::Review) => format!("Bento {} is available", self.version),
        }
    }

    pub fn description(&self) -> &'static str {
        match (self.busy, self.action) {
            (true, _) => "Bento restarts when the update is installed.",
            (false, NoticeAction::Restart) => "Restarting stops the local server and its agents. Projects and history are kept.",
            (false, NoticeAction::Review) => "Review and install it when you are ready.",
        }
    }

    pub fn button(&self) -> Option<&'static str> {
        match (self.busy, self.action) {
            (true, _) => None,
            (false, NoticeAction::Restart) => Some("Restart"),
            (false, NoticeAction::Review) => Some("Update"),
        }
    }
}

pub struct Updates {
    phase: Phase,
    version: String,
    dismissed: Option<String>,
    /// Why this build does not update, said when the person asks to check.
    disabled: Option<String>,
    /// Clock seconds the launch check is due; `None` once asked for.
    first_check: Option<f64>,
    started: bool,
    /// The running check is the menu's, so Sparkle's window shows what it finds.
    windowed: bool,
}

impl Updates {
    pub fn new(disabled: Option<String>) -> Updates {
        Updates { phase: Phase::Idle, version: String::new(), dismissed: None, disabled, first_check: None, started: false, windowed: false }
    }

    #[cfg(test)]
    fn phase(&self) -> Phase {
        self.phase
    }

    pub fn disabled(&self) -> Option<&str> {
        self.disabled.as_deref()
    }

    /// The app menu item's title and whether it can be picked, after the Electron menu.
    pub fn menu(&self) -> (&'static str, bool) {
        let label = match self.phase {
            Phase::Idle | Phase::Available => "Check for Updates…",
            Phase::Checking => "Checking for Updates…",
            Phase::Downloading => "Downloading Update…",
            Phase::Ready => "Restart to Update…",
            Phase::Installing => "Preparing Update…",
        };
        (label, self.phase != Phase::Installing)
    }

    /// The toast, while there is an update the person has not dismissed.
    pub fn notice(&self) -> Option<Notice> {
        if self.disabled.is_some() || self.version.is_empty() || self.dismissed.as_deref() == Some(self.version.as_str()) {
            return None;
        }
        let action = match self.phase {
            Phase::Ready | Phase::Installing => NoticeAction::Restart,
            Phase::Available => NoticeAction::Review,
            _ => return None,
        };
        Some(Notice { version: self.version.clone(), action, busy: self.phase == Phase::Installing })
    }

    /// Hides the toast for this version only; a newer one shows again.
    pub fn dismiss(&mut self) {
        if !self.version.is_empty() {
            self.dismissed = Some(self.version.clone());
        }
    }

    /// Arms the launch check on the first call; returns the check once it is due, and how many
    /// seconds until it is otherwise.
    pub fn tick(&mut self, now: f64) -> (Option<Request>, Option<f64>) {
        if self.disabled.is_some() || self.started && self.first_check.is_none() {
            return (None, None);
        }
        self.started = true;
        let due = *self.first_check.get_or_insert(now + FIRST_CHECK_AFTER);
        if now < due {
            return (None, Some(due - now));
        }
        self.first_check = None;
        if self.phase != Phase::Idle {
            return (None, None);
        }
        self.phase = Phase::Checking;
        (Some(Request::CheckInBackground), None)
    }

    /// "Check for Updates…": installs a staged update, otherwise checks with Sparkle's window.
    /// An error is the sentence to show instead.
    pub fn check(&mut self) -> Result<Option<Request>, String> {
        if let Some(reason) = &self.disabled {
            return Err(reason.clone());
        }
        Ok(match self.phase {
            Phase::Ready => self.restart(),
            Phase::Installing => None,
            // A check already running shows its window; Sparkle joins the two, and what it
            // finds is the window's to show rather than a background download.
            Phase::Checking => {
                self.windowed = true;
                Some(Request::CheckWithWindow)
            }
            Phase::Downloading | Phase::Available => Some(Request::CheckWithWindow),
            Phase::Idle => {
                self.phase = Phase::Checking;
                self.windowed = true;
                Some(Request::CheckWithWindow)
            }
        })
    }

    /// The toast's button.
    pub fn restart(&mut self) -> Option<Request> {
        match self.phase {
            Phase::Ready => {
                self.phase = Phase::Installing;
                Some(Request::Install)
            }
            Phase::Available => Some(Request::CheckWithWindow),
            _ => None,
        }
    }

    /// Installing did not go ahead (Bento was asked to quit and did not): the update stays ready.
    pub fn install_failed(&mut self) {
        if self.phase == Phase::Installing {
            self.phase = Phase::Ready;
        }
    }

    pub fn apply(&mut self, e: Event) {
        match e {
            Event::Found(v) => {
                // The menu's check shows the update in Sparkle's window instead of downloading.
                if self.phase == Phase::Idle || self.phase == Phase::Checking && !self.windowed {
                    self.version = v;
                    self.phase = Phase::Downloading;
                }
            }
            Event::Ready(v) => {
                if self.phase != Phase::Installing {
                    self.version = v;
                    self.phase = Phase::Ready;
                }
            }
            Event::Available(v) => {
                if !matches!(self.phase, Phase::Ready | Phase::Installing) {
                    self.version = v;
                    self.phase = Phase::Available;
                }
            }
            Event::UpToDate | Event::Failed | Event::Finished => {
                if matches!(self.phase, Phase::Checking | Phase::Downloading) {
                    self.phase = Phase::Idle;
                }
                // Sparkle could not install (the installer failed, or the quit was cancelled): the
                // update is still staged, so Restart is offered again.
                if e == Event::Failed {
                    self.install_failed();
                }
                self.windowed = false;
            }
            Event::SessionEnded | Event::Attended => {
                if self.phase == Phase::Available {
                    self.phase = Phase::Idle;
                }
            }
        }
    }
}

/// `major.minor.patch` with no leading zeros and nothing after: a stable release. A
/// prerelease (`1.2.3-beta.1`) or a development build (`1.2.3-6-gdfc33df5-dirty`) is not.
pub fn stable(version: &str) -> Option<[u64; 3]> {
    let mut parts = [0; 3];
    let mut it = version.split('.');
    for part in &mut parts {
        let s = it.next()?;
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) || s.len() > 1 && s.starts_with('0') {
            return None;
        }
        *part = s.parse().ok()?;
    }
    it.next().is_none().then_some(parts)
}

/// Whether `candidate` is a stable release newer than `current`.
pub fn newer(candidate: &str, current: &str) -> bool {
    match (stable(candidate), stable(current)) {
        (Some(c), Some(now)) => c > now,
        _ => false,
    }
}

/// This build's architecture, as release files name it.
pub fn arch() -> &'static str {
    if cfg!(target_arch = "aarch64") { "arm64" } else { "x64" }
}

/// The one address an update to `version` may come from: its zip on its own GitHub release.
pub fn download_url(version: &str, arch: &str) -> String {
    format!("{RELEASES}/v{version}/Bento-Native-{version}-{arch}.zip")
}

/// The feed for an architecture. It lives on the fixed `native-updates` release, which the
/// release workflow rewrites only after a native build succeeded.
pub fn feed_url(arch: &str) -> String {
    format!("{RELEASES}/native-updates/appcast-{arch}.xml")
}

/// Whether Sparkle may go ahead with the update the feed offered: a stable release newer than
/// this one, downloaded from that release's own zip. The error is for the log.
pub fn vet(version: &str, display: &str, url: &str, current: &str, arch: &str) -> Result<(), String> {
    if stable(version).is_none() || version != display {
        return Err(format!("the feed offered {version} ({display}), which is not a stable release"));
    }
    if !newer(version, current) {
        return Err(format!("the feed offered {version}, which is not newer than {current}"));
    }
    if url != download_url(version, arch) {
        return Err(format!("the feed's download for {version} is not on Bento's release: {url}"));
    }
    Ok(())
}

/// Why this build cannot update itself, from its Info.plist, or `None` when it can.
pub fn disabled_reason(version: &str, feed: Option<&str>, key: Option<&str>, arch: &str) -> Option<String> {
    if local_build(version) {
        return Some(format!("This development build ({version}) does not check for updates. Install Bento Native from a release."));
    }
    if stable(version).is_none() {
        return Some(format!("Prereleases like {version} do not update automatically. Download the next release from GitHub."));
    }
    if feed != Some(feed_url(arch).as_str()) || key.is_none_or(|k| k.trim().is_empty()) {
        return Some("This build was packaged without an update feed, so it does not check for updates. Install Bento Native from a release.".into());
    }
    None
}

/// A version `git describe` named (`1.2.3-6-gdfc33df5`, `1.2.3-dirty`): a build from a
/// checkout, not a release.
fn local_build(version: &str) -> bool {
    let parts: Vec<&str> = version.split('-').collect();
    let hash = |p: &str| p.len() > 4 && p.starts_with('g') && p[1..].bytes().all(|b| b.is_ascii_hexdigit());
    parts.last() == Some(&"dirty") || parts.windows(2).any(|w| w[0].bytes().all(|b| b.is_ascii_digit()) && !w[0].is_empty() && hash(w[1]))
}

/// Outside the packaged Mac app.
pub const NOT_PACKAGED: &str = "Updates are available in the packaged Mac app. Development builds are updated from source.";

#[cfg(test)]
mod tests {
    use super::*;

    fn ready(u: &mut Updates) {
        u.tick(0.0);
        u.tick(30.0);
        u.apply(Event::Found("1.3.0".into()));
        u.apply(Event::Ready("1.3.0".into()));
    }

    #[test]
    fn stable_versions_only() {
        assert_eq!(stable("1.2.3"), Some([1, 2, 3]));
        assert_eq!(stable("0.10.0"), Some([0, 10, 0]));
        for v in ["1.2", "1.2.3.4", "01.2.3", "1.2.3-beta.1", "0.2.8-6-gdfc33df5-dirty", "v1.2.3", "", "1..3", "1.2.x"] {
            assert_eq!(stable(v), None, "{v}");
        }
    }

    #[test]
    fn never_a_downgrade() {
        assert!(newer("1.2.4", "1.2.3"));
        assert!(newer("1.10.0", "1.9.9"));
        assert!(!newer("1.2.3", "1.2.3"));
        assert!(!newer("1.2.2", "1.2.3"));
        assert!(!newer("1.3.0-beta.1", "1.2.3"));
        assert!(!newer("1.3.0", "1.2.3-6-gabc"));
    }

    #[test]
    fn downloads_come_from_bento_releases_only() {
        let url = "https://github.com/danielpang/bento/releases/download/v1.3.0/Bento-Native-1.3.0-arm64.zip";
        assert_eq!(download_url("1.3.0", "arm64"), url);
        assert_eq!(vet("1.3.0", "1.3.0", url, "1.2.0", "arm64"), Ok(()));
        for bad in [
            "https://evil.example/Bento-Native-1.3.0-arm64.zip",
            "http://github.com/danielpang/bento/releases/download/v1.3.0/Bento-Native-1.3.0-arm64.zip",
            "https://github.com/someone/bento/releases/download/v1.3.0/Bento-Native-1.3.0-arm64.zip",
            "https://github.com/danielpang/bento/releases/download/v1.2.9/Bento-Native-1.3.0-arm64.zip",
            "https://github.com/danielpang/bento/releases/download/v1.3.0/Bento-Native-1.3.0-x64.zip",
            "https://github.com/danielpang/bento/releases/download/v1.3.0/Bento-Native-1.3.0-arm64.zip?x=1",
        ] {
            assert!(vet("1.3.0", "1.3.0", bad, "1.2.0", "arm64").is_err(), "{bad}");
        }
        assert!(vet("1.1.0", "1.1.0", &download_url("1.1.0", "arm64"), "1.2.0", "arm64").is_err());
        assert!(vet("1.3.0-beta.1", "1.3.0-beta.1", &download_url("1.3.0-beta.1", "arm64"), "1.2.0", "arm64").is_err());
        assert!(vet("1.3.0", "1.4.0", url, "1.2.0", "arm64").is_err());
    }

    #[test]
    fn packaging_decides_whether_a_build_updates() {
        let feed = feed_url("arm64");
        assert_eq!(feed, "https://github.com/danielpang/bento/releases/download/native-updates/appcast-arm64.xml");
        assert_eq!(disabled_reason("1.2.3", Some(&feed), Some("key="), "arm64"), None);
        let local = disabled_reason("1.2.3-4-gabc1234", Some(&feed), Some("key="), "arm64").unwrap();
        assert!(local.starts_with("This development build"), "{local}");
        assert!(disabled_reason("1.2.3-dirty", Some(&feed), Some("key="), "arm64").unwrap().starts_with("This development build"));
        let pre = disabled_reason("1.3.0-rc.1", Some(&feed), Some("key="), "arm64").unwrap();
        assert!(pre.starts_with("Prereleases like 1.3.0-rc.1"), "{pre}");
        assert!(disabled_reason("1.2.3", None, Some("key="), "arm64").is_some());
        assert!(disabled_reason("1.2.3", Some(&feed), None, "arm64").is_some());
        assert!(disabled_reason("1.2.3", Some(&feed), Some(" "), "arm64").is_some());
        assert!(disabled_reason("1.2.3", Some(&feed_url("x64")), Some("key="), "arm64").is_some());
    }

    #[test]
    fn package_sh_writes_the_same_feed_and_interval() {
        let script = include_str!("../../../scripts/package.sh");
        assert!(script.contains(&format!("<key>SUScheduledCheckInterval</key><integer>{CHECK_INTERVAL}</integer>")));
        assert!(script.contains(&feed_url("$arch")));
        for key in ["SUPublicEDKey", "SUEnableAutomaticChecks", "SUAutomaticallyUpdate", "SUVerifyUpdateBeforeExtraction"] {
            assert!(script.contains(&format!("<key>{key}</key>")), "{key}");
        }
    }

    #[test]
    fn first_check_thirty_seconds_after_launch_and_only_once() {
        let mut u = Updates::new(None);
        assert_eq!(u.tick(100.0), (None, Some(30.0)));
        assert_eq!(u.tick(110.0), (None, Some(20.0)));
        assert_eq!(u.tick(130.0), (Some(Request::CheckInBackground), None));
        assert_eq!(u.phase(), Phase::Checking);
        assert_eq!(u.menu(), ("Checking for Updates…", true));
        u.apply(Event::UpToDate);
        assert_eq!(u.phase(), Phase::Idle);
        assert_eq!(u.tick(99999.0), (None, None));
    }

    #[test]
    fn a_disabled_build_never_checks_and_says_why() {
        let mut u = Updates::new(Some(NOT_PACKAGED.into()));
        assert_eq!(u.tick(0.0), (None, None));
        assert_eq!(u.tick(60.0), (None, None));
        assert_eq!(u.check(), Err(NOT_PACKAGED.into()));
        assert_eq!(u.menu(), ("Check for Updates…", true));
        u.apply(Event::Ready("9.9.9".into()));
        assert_eq!(u.notice(), None);
    }

    #[test]
    fn a_ready_update_waits_for_restart() {
        let mut u = Updates::new(None);
        u.tick(0.0);
        u.tick(30.0);
        u.apply(Event::Found("1.3.0".into()));
        assert_eq!(u.menu(), ("Downloading Update…", true));
        assert_eq!(u.notice(), None);
        u.apply(Event::Ready("1.3.0".into()));
        u.apply(Event::Finished);
        assert_eq!(u.phase(), Phase::Ready);
        assert_eq!(u.menu(), ("Restart to Update…", true));
        let n = u.notice().expect("a toast");
        assert_eq!(n.title(), "Bento 1.3.0 is ready");
        assert_eq!(n.button(), Some("Restart"));
        assert_eq!(u.restart(), Some(Request::Install));
        assert_eq!(u.menu(), ("Preparing Update…", false));
        let n = u.notice().expect("still shown");
        assert!(n.busy && n.button().is_none());
        assert_eq!(u.restart(), None);
        u.install_failed();
        assert_eq!(u.phase(), Phase::Ready);
    }

    #[test]
    fn an_install_sparkle_could_not_finish_is_offered_again() {
        let mut u = Updates::new(None);
        ready(&mut u);
        assert_eq!(u.restart(), Some(Request::Install));
        u.apply(Event::Finished);
        assert_eq!(u.phase(), Phase::Installing);
        u.apply(Event::Failed);
        assert_eq!(u.phase(), Phase::Ready);
        assert_eq!(u.menu(), ("Restart to Update…", true));
        assert_eq!(u.notice().and_then(|n| n.button()), Some("Restart"));
    }

    #[test]
    fn the_menu_during_the_launch_check_leaves_the_find_to_sparkles_window() {
        let mut u = Updates::new(None);
        u.tick(0.0);
        assert_eq!(u.tick(30.0).0, Some(Request::CheckInBackground));
        assert_eq!(u.check(), Ok(Some(Request::CheckWithWindow)));
        u.apply(Event::Found("1.3.0".into()));
        assert_eq!(u.menu(), ("Checking for Updates…", true));
    }

    #[test]
    fn the_menu_installs_a_ready_update() {
        let mut u = Updates::new(None);
        ready(&mut u);
        assert_eq!(u.check(), Ok(Some(Request::Install)));
        assert_eq!(u.check(), Ok(None));
    }

    #[test]
    fn dismissing_hides_that_version_only() {
        let mut u = Updates::new(None);
        ready(&mut u);
        u.dismiss();
        assert_eq!(u.notice(), None);
        assert_eq!(u.menu(), ("Restart to Update…", true));
        u.apply(Event::Ready("1.4.0".into()));
        assert_eq!(u.notice().map(|n| n.version), Some("1.4.0".into()));
    }

    #[test]
    fn a_failed_check_goes_back_quietly() {
        let mut u = Updates::new(None);
        u.tick(0.0);
        u.tick(30.0);
        u.apply(Event::Found("1.3.0".into()));
        u.apply(Event::Failed);
        assert_eq!(u.phase(), Phase::Idle);
        assert_eq!(u.notice(), None);
        assert_eq!(u.check(), Ok(Some(Request::CheckWithWindow)));
        assert_eq!(u.phase(), Phase::Checking);
        // What the menu's check finds is Sparkle's window's to show, not a background download.
        u.apply(Event::Found("1.3.0".into()));
        assert_eq!(u.menu(), ("Checking for Updates…", true));
        u.apply(Event::Finished);
        assert_eq!(u.phase(), Phase::Idle);
    }

    #[test]
    fn an_update_sparkle_would_show_gets_the_toast() {
        let mut u = Updates::new(None);
        u.apply(Event::Available("1.3.0".into()));
        let n = u.notice().expect("a toast");
        assert_eq!((n.title().as_str(), n.button()), ("Bento 1.3.0 is available", Some("Update")));
        assert_eq!(u.restart(), Some(Request::CheckWithWindow));
        // Sparkle's window took it: the toast goes, and comes back with the next reminder.
        u.apply(Event::Attended);
        assert_eq!(u.notice(), None);
        u.apply(Event::Available("1.3.0".into()));
        assert!(u.notice().is_some());
        u.apply(Event::SessionEnded);
        assert_eq!(u.notice(), None);
        // A ready update is not demoted by a later reminder.
        ready(&mut u);
        u.apply(Event::Available("1.3.0".into()));
        assert_eq!(u.phase(), Phase::Ready);
    }

    #[test]
    fn copy_has_no_dashes() {
        let mut u = Updates::new(None);
        ready(&mut u);
        let mut texts = vec![
            NOT_PACKAGED.to_string(),
            disabled_reason("1.2.3-1-gabcdef1", None, None, "arm64").unwrap(),
            disabled_reason("1.2.3-rc.1", None, None, "arm64").unwrap(),
            disabled_reason("1.2.3", None, None, "arm64").unwrap(),
        ];
        for phase in [Phase::Ready, Phase::Installing, Phase::Available] {
            u.phase = phase;
            let n = u.notice().unwrap();
            texts.extend([n.title(), n.description().into(), n.button().unwrap_or("").into(), u.menu().0.into()]);
        }
        for t in texts {
            assert!(!t.contains('—') && !t.contains('–') && !t.contains(" - "), "{t}");
        }
    }
}
