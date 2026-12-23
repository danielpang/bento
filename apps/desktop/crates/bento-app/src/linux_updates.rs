//! Linux updates in place of Sparkle, with the same events and requests (`updates.rs` keeps
//! the rules). An AppImage updates itself: it reads the feed for its architecture, downloads
//! that release's AppImage, checks its Ed25519 signature against the key it was built with,
//! and renames it over itself; Restart starts the new file once this process has exited. A
//! package install (the deb) cannot write where it lives, so a newer release is offered and
//! Update opens its release page.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::Engine;

use crate::updates::{self, Event, Request};

/// Both are set by `package-linux.sh` as it builds; a build without them does not update.
const VERSION: Option<&str> = option_env!("BENTO_APP_VERSION");
const PUBLIC_KEY: Option<&str> = option_env!("BENTO_UPDATE_PUBLIC_KEY");
/// The same schedule `package.sh` gives Sparkle.
const CHECK_INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);
/// No AppImage is this large; a feed that says so is wrong.
const MAX_DOWNLOAD: u64 = 1 << 30;

struct Hooks {
    wake: Box<dyn Fn() + Send + Sync>,
    quit: Box<dyn Fn() + Send + Sync>,
}

static HOOKS: OnceLock<Hooks> = OnceLock::new();
static EVENTS: Mutex<Vec<Event>> = Mutex::new(Vec::new());
static BUSY: AtomicBool = AtomicBool::new(false);
static SCHEDULED: AtomicBool = AtomicBool::new(false);
/// The version found newer: staged over the AppImage, or offered by a package install.
static FOUND: Mutex<Option<String>> = Mutex::new(None);

pub fn app_version() -> String {
    VERSION.unwrap_or_default().to_owned()
}

/// The AppImage this process runs from, which its runtime names in `APPIMAGE`.
fn appimage() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_file())
}

fn writable(dir: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(path) = std::ffi::CString::new(dir.as_os_str().as_bytes()) else { return false };
    unsafe { libc::access(path.as_ptr(), libc::W_OK) == 0 }
}

/// Why this app does not update itself, or `None` when it does.
pub fn policy() -> Option<String> {
    let Some(version) = VERSION.filter(|v| !v.is_empty()) else { return Some(updates::NOT_PACKAGED.into()) };
    if updates::stable(version).is_none() || PUBLIC_KEY.is_none_or(|k| k.trim().is_empty()) {
        return updates::disabled_reason(version, None, None, updates::arch());
    }
    if let Some(dir) = appimage().as_deref().and_then(Path::parent).filter(|d| !writable(d)) {
        return Some(format!(
            "Bento cannot update itself in {}, which this account cannot write to. Move the AppImage to a folder you own.",
            dir.display()
        ));
    }
    None
}

/// `wake` runs after each event and `quit` quits the app, both from any thread.
pub fn start(wake: impl Fn() + Send + Sync + 'static, quit: impl Fn() + Send + Sync + 'static) {
    let _ = HOOKS.set(Hooks { wake: Box::new(wake), quit: Box::new(quit) });
}

pub fn drain() -> Vec<Event> {
    std::mem::take(&mut *EVENTS.lock().unwrap_or_else(|e| e.into_inner()))
}

fn push(e: Event) {
    EVENTS.lock().unwrap_or_else(|e| e.into_inner()).push(e);
    if let Some(h) = HOOKS.get() {
        (h.wake)();
    }
}

fn found() -> Option<String> {
    FOUND.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

/// Whether the request was taken. An install that could not start leaves the update ready.
pub fn perform(r: Request) -> bool {
    if HOOKS.get().is_none() {
        return false;
    }
    match r {
        Request::CheckWithWindow if appimage().is_none() && found().is_some() => {
            let page = updates::release_page(&found().unwrap_or_default());
            let opened = std::process::Command::new("xdg-open").arg(&page).spawn().is_ok();
            if opened {
                push(Event::SessionEnded);
            }
            opened
        }
        Request::CheckInBackground | Request::CheckWithWindow => {
            if !BUSY.swap(true, Ordering::AcqRel) {
                std::thread::spawn(|| {
                    check();
                    BUSY.store(false, Ordering::Release);
                });
            }
            if !SCHEDULED.swap(true, Ordering::AcqRel) {
                std::thread::spawn(|| {
                    loop {
                        std::thread::sleep(CHECK_INTERVAL);
                        if !BUSY.swap(true, Ordering::AcqRel) {
                            check();
                            BUSY.store(false, Ordering::Release);
                        }
                    }
                });
            }
            true
        }
        Request::Install => {
            let (Some(path), Some(_)) = (appimage(), found()) else { return false };
            if let Err(e) = relaunch_after_exit(&path) {
                eprintln!("updates: could not start the new version: {e}");
                return false;
            }
            if let Some(h) = HOOKS.get() {
                (h.quit)();
            }
            true
        }
    }
}

/// Starts the AppImage again once this process has exited, so the new one finds the
/// single-instance lock free.
fn relaunch_after_exit(path: &Path) -> std::io::Result<()> {
    use std::process::{Command, Stdio};
    Command::new("/bin/sh")
        .arg("-c")
        .arg(r#"while kill -0 "$0" 2>/dev/null; do sleep 0.2; done; exec "$1""#)
        .arg(std::process::id().to_string())
        .arg(path)
        .env_remove("APPIMAGE")
        .env_remove("APPDIR")
        .env_remove("ARGV0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map(drop)
}

#[derive(Debug, PartialEq, Eq)]
struct Offer {
    version: String,
    display: String,
    url: String,
    length: u64,
    signature: String,
}

fn check() {
    let arch = updates::arch();
    let current = app_version();
    let offer = fetch_text(&updates::linux_feed_url(arch)).and_then(|feed| parse_feed(&feed)).and_then(|o| {
        if !updates::newer(&o.version, &current) {
            return Ok(None);
        }
        updates::vet_download(&o.version, &o.display, &o.url, &current, &updates::appimage_urls(&o.version, arch))?;
        Ok(Some(o))
    });
    match offer {
        Ok(None) => push(Event::UpToDate),
        Err(e) => {
            eprintln!("updates: {e}");
            push(Event::Failed);
        }
        Ok(Some(o)) => match appimage() {
            None => {
                *FOUND.lock().unwrap_or_else(|e| e.into_inner()) = Some(o.version.clone());
                push(Event::Available(o.version));
            }
            Some(_) if found().as_deref() == Some(o.version.as_str()) => push(Event::Ready(o.version)),
            Some(path) => {
                push(Event::Found(o.version.clone()));
                match stage(&o, &path) {
                    Ok(()) => {
                        *FOUND.lock().unwrap_or_else(|e| e.into_inner()) = Some(o.version.clone());
                        push(Event::Ready(o.version));
                    }
                    Err(e) => {
                        eprintln!("updates: {e}");
                        push(Event::Failed);
                    }
                }
            }
        },
    }
    push(Event::Finished);
}

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new().timeout_connect(Duration::from_secs(20)).timeout_read(Duration::from_secs(60)).build()
}

fn fetch_text(url: &str) -> Result<String, String> {
    let res = agent().get(url).call().map_err(|e| format!("could not read {url}: {e}"))?;
    res.into_string().map_err(|e| format!("could not read {url}: {e}"))
}

/// Downloads the offer, checks its signature, and renames it over the AppImage at `path`.
/// The running process keeps its own copy open, so it goes on undisturbed.
fn stage(o: &Offer, path: &Path) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::PermissionsExt;
    if o.length == 0 || o.length > MAX_DOWNLOAD {
        return Err(format!("the feed gives {} bytes for {}", o.length, o.url));
    }
    let res = agent().get(&o.url).call().map_err(|e| format!("could not download {}: {e}", o.url))?;
    let mut data = Vec::with_capacity(o.length as usize);
    res.into_reader().take(MAX_DOWNLOAD + 1).read_to_end(&mut data).map_err(|e| format!("could not download {}: {e}", o.url))?;
    if data.len() as u64 != o.length {
        return Err(format!("{} is {} bytes, not the {} the feed gives", o.url, data.len(), o.length));
    }
    verify(&data, &o.signature, PUBLIC_KEY.unwrap_or_default())?;
    let dir = path.parent().ok_or("the AppImage has no folder")?;
    let part = dir.join(format!(".bento-native-update-{}.part", std::process::id()));
    let written = std::fs::File::create(&part)
        .and_then(|mut f| {
            f.write_all(&data)?;
            f.set_permissions(std::fs::Permissions::from_mode(0o755))?;
            f.sync_all()
        })
        .and_then(|()| std::fs::rename(&part, path));
    written.map_err(|e| {
        let _ = std::fs::remove_file(&part);
        format!("could not replace {}: {e}", path.display())
    })
}

/// Sparkle's check: an Ed25519 signature over the whole file, keys and signature in base64.
fn verify(data: &[u8], signature: &str, public_key: &str) -> Result<(), String> {
    let b64 = base64::engine::general_purpose::STANDARD;
    let key: [u8; 32] = b64.decode(public_key.trim()).ok().and_then(|k| k.try_into().ok()).ok_or("this build's public key is not 32 bytes")?;
    let sig: [u8; 64] = b64.decode(signature.trim()).ok().and_then(|s| s.try_into().ok()).ok_or("the feed's signature is not 64 bytes")?;
    let key = ed25519_dalek::VerifyingKey::from_bytes(&key).map_err(|e| format!("this build's public key is not valid: {e}"))?;
    key.verify_strict(data, &ed25519_dalek::Signature::from_bytes(&sig))
        .map_err(|_| "the download's signature does not match this build's key".to_owned())
}

/// The one release a feed offers, as `scripts/native-appcast.mjs` writes it.
fn parse_feed(feed: &str) -> Result<Offer, String> {
    let bad = || "the feed must offer exactly one release".to_owned();
    if feed.matches("<item>").count() != 1 {
        return Err(bad());
    }
    let tag = |name: &str| {
        let open = format!("<{name}>");
        let start = feed.find(&open)? + open.len();
        let end = start + feed[start..].find('<')?;
        Some(feed[start..end].trim().to_owned())
    };
    let enclosure = &feed[feed.find("<enclosure ").ok_or_else(bad)?..];
    let enclosure = &enclosure[..enclosure.find('>').ok_or_else(bad)?];
    let attr = |name: &str| {
        let open = format!(" {name}=\"");
        let start = enclosure.find(&open)? + open.len();
        let end = start + enclosure[start..].find('"')?;
        Some(enclosure[start..end].to_owned())
    };
    Ok(Offer {
        version: tag("sparkle:version").ok_or_else(bad)?,
        display: tag("sparkle:shortVersionString").ok_or_else(bad)?,
        url: attr("url").ok_or_else(bad)?,
        length: attr("length").and_then(|l| l.parse().ok()).ok_or_else(bad)?,
        signature: attr("sparkle:edSignature").ok_or_else(bad)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const FEED: &str = r#"<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0" xmlns:sparkle="http://www.andymatuschak.org/xml-namespaces/sparkle">
  <channel>
    <title>Bento (linux-x64)</title>
    <item>
      <title>Bento 1.3.0</title>
      <sparkle:version>1.3.0</sparkle:version>
      <sparkle:shortVersionString>1.3.0</sparkle:shortVersionString>
      <enclosure url="https://github.com/danielpang/bento/releases/download/v1.3.0/Bento-1.3.0-x64.AppImage" length="1234" type="application/octet-stream" sparkle:edSignature="c2ln" />
    </item>
  </channel>
</rss>
"#;

    #[test]
    fn reads_the_feed_the_release_writes() {
        let o = parse_feed(FEED).unwrap();
        assert_eq!(o.version, "1.3.0");
        assert_eq!(o.display, "1.3.0");
        assert!(updates::appimage_urls("1.3.0", "x64").contains(&o.url));
        assert_eq!(o.length, 1234);
        assert_eq!(o.signature, "c2ln");
        let vet = |url: &str| updates::vet_download(&o.version, &o.display, url, "1.2.0", &updates::appimage_urls("1.3.0", "x64"));
        assert!(vet(&o.url).is_ok());
        assert!(vet(&o.url.replace("danielpang", "collective-sw")).is_ok());
        assert!(vet(&o.url.replace("danielpang", "someone")).is_err());
        assert!(parse_feed(&FEED.replace("<item>", "<item></item><item>")).is_err());
        assert!(parse_feed(&FEED.replace(" length=\"1234\"", "")).is_err());
    }

    #[test]
    fn only_this_builds_key_signs_an_update() {
        let b64 = base64::engine::general_purpose::STANDARD;
        let signer = ed25519_dalek::SigningKey::from_bytes(&[7; 32]);
        let key = b64.encode(signer.verifying_key().to_bytes());
        let data = b"an AppImage";
        let sig = b64.encode(ed25519_dalek::Signer::sign(&signer, data).to_bytes());
        assert_eq!(verify(data, &sig, &key), Ok(()));
        assert!(verify(b"another file", &sig, &key).is_err());
        let other = b64.encode(ed25519_dalek::SigningKey::from_bytes(&[8; 32]).verifying_key().to_bytes());
        assert!(verify(data, &sig, &other).is_err());
        assert!(verify(data, "short", &key).is_err());
    }
}
