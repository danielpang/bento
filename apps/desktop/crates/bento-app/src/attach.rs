//! Files attached to a message before it is sent: the plus's menu, the
//! picker, and the chips above the text.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use bento_client::Attachment;
use rune::{El, FileDialogOptions, Tx, row};
use rune_kit::{IconButtonVariant, Kit, Menu, MenuItem, Placement};

use crate::icons;
use crate::state::State;
use crate::theme::{Tokens, label};

/// The server's limits (`message-attachments.ts`), checked here so a refusal is said before sending.
pub const MAX_FILES: usize = 3;
pub const MAX_FILE_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;

/// Which composer the files wait in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Target {
    Session,
    Card,
    SwarmTask,
    Planner,
    Compose,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Files,
    Photos,
    Audio,
    Pdf,
}

const PHOTOS: &[&str] = &["png", "jpg", "jpeg", "gif", "webp", "heic", "svg"];
const AUDIO: &[&str] = &["mp3", "wav", "m4a", "aac", "ogg", "flac", "aiff"];

#[derive(Clone, Debug, PartialEq)]
pub struct Picked {
    pub name: String,
    pub size: usize,
    pub attachment: Attachment,
}

#[derive(Default)]
pub struct Attach {
    /// The composer whose menu is open.
    pub menu: Option<Target>,
    pub files: HashMap<Target, Vec<Picked>>,
    /// A file that was not added, and why.
    pub note: Option<(Target, String)>,
    /// The composer files are being dragged over.
    pub drop_over: Option<Target>,
}

pub fn files(s: &State, target: Target) -> &[Picked] {
    s.attach.files.get(&target).map_or(&[], Vec::as_slice)
}

pub fn has_files(s: &State, target: Target) -> bool {
    !files(s, target).is_empty()
}

/// What a send carries. The files stay until the server has the message, like its text.
pub fn outgoing(s: &State, target: Target) -> Vec<Attachment> {
    files(s, target).iter().map(|p| p.attachment.clone()).collect()
}

/// The line drawn for a sent message until the server's copy arrives: its words, or the files when it had none.
pub fn sent_line(s: &State, target: Target, text: String) -> String {
    let names: Vec<&str> = files(s, target).iter().map(|p| p.name.as_str()).collect();
    crate::media::with_attached(&text, &names)
}

pub fn clear(s: &mut State, target: Target) {
    s.attach.files.remove(&target);
    if s.attach.note.as_ref().is_some_and(|(t, _)| *t == target) {
        s.attach.note = None;
    }
}

pub fn remove(s: &mut State, target: Target, index: usize) {
    if let Some(list) = s.attach.files.get_mut(&target)
        && index < list.len()
    {
        list.remove(index);
    }
    s.attach.note = None;
}

pub fn choose(s: &mut State, tx: &mut Tx, target: Target, kind: Kind) {
    s.attach.menu = None;
    let options = FileDialogOptions { title: "Attach files".into(), ..Default::default() };
    let options = match kind {
        Kind::Files => options,
        Kind::Photos => options.filter("Photos", PHOTOS),
        Kind::Audio => options.filter("Audio", AUDIO),
        Kind::Pdf => options.filter("PDF", &["pdf"]),
    };
    tx.open_files(options, move |s: &mut State, result, _| match result {
        Ok(Some(paths)) => add(s, target, paths),
        Ok(None) => {}
        Err(e) => s.toast(e.to_string()),
    });
}

/// Adds what fits under the limits, and says why the rest did not.
pub fn add(s: &mut State, target: Target, paths: Vec<PathBuf>) {
    let mut note = None;
    for path in paths {
        let list = s.attach.files.entry(target).or_default();
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| "file".to_owned());
        if list.len() >= MAX_FILES {
            note = Some(format!("A message carries at most {MAX_FILES} files."));
            break;
        }
        let bytes = match std::fs::read(&path) {
            Ok(b) => b,
            Err(e) => {
                note = Some(format!("Could not read {name}: {e}"));
                continue;
            }
        };
        if bytes.len() > MAX_FILE_BYTES {
            note = Some(format!("{name} is larger than 5 MB."));
            continue;
        }
        if list.iter().map(|p| p.size).sum::<usize>() + bytes.len() > MAX_TOTAL_BYTES {
            note = Some(format!("{name} would take this message past 8 MB."));
            continue;
        }
        list.push(Picked { attachment: Attachment::new(name.clone(), mime_of(&path), &bytes), name, size: bytes.len() });
    }
    s.attach.note = note.map(|n| (target, n));
}

pub fn dropping(s: &State, target: Target) -> bool {
    s.attach.drop_over == Some(target)
}

/// Makes `el` take files dragged onto it from another app, as the plus's picker would. Being the
/// innermost target, it wins over a page's own drop target around it.
pub fn drop_target(el: El, target: Target, disabled: bool) -> El {
    if disabled {
        return el;
    }
    el.on_drop_files(move |s: &mut State, paths: &[PathBuf], _: &mut Tx| {
        s.attach.drop_over = None;
        s.attach.menu = None;
        add(s, target, paths.to_vec());
    })
    .on_drop_hover(move |s: &mut State, over, _: &mut Tx| {
        if over {
            s.attach.drop_over = Some(target);
        } else if s.attach.drop_over == Some(target) {
            s.attach.drop_over = None;
        }
    })
}

pub fn mime_of(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).as_deref() {
        Some("pdf") => "application/pdf",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("gif") => "image/gif",
        Some("webp") => "image/webp",
        Some("heic") => "image/heic",
        Some("svg") => "image/svg+xml",
        Some("mp3") => "audio/mpeg",
        Some("wav") => "audio/wav",
        Some("m4a") => "audio/mp4",
        Some("aac") => "audio/aac",
        Some("ogg") => "audio/ogg",
        Some("flac") => "audio/flac",
        Some("aiff") => "audio/aiff",
        Some("md" | "markdown") => "text/markdown",
        Some("txt" | "log") => "text/plain",
        Some("json") => "application/json",
        Some("csv") => "text/csv",
        Some("html" | "htm") => "text/html",
        _ => "application/octet-stream",
    }
}

/// The plus, and while open its menu of what to attach. The menu opens upward: composers sit at a pane's foot.
pub fn control(s: &State, target: Target, key: &str, disabled: bool, k: &Kit, layer: &mut Vec<El>) -> El {
    let open = s.attach.menu == Some(target);
    let trigger = icons::button(&icons::ATTACH, "Attach files")
        .variant(IconButtonVariant::GhostMuted)
        .disabled(disabled)
        .on_press(move |s: &mut State| s.attach.menu = if s.attach.menu == Some(target) { None } else { Some(target) })
        .build(k)
        .size(28.0, 28.0)
        .radius(8.0)
        .key(key.to_owned());
    let item = |name: &str, glyph: &'static rune::Icon, kind: Kind| {
        MenuItem::new(name.to_owned())
            .key(format!("{key}-{}", name.to_ascii_lowercase()))
            .icon(glyph)
            .on_select_tx(move |s: &mut State, tx: &mut Tx| choose(s, tx, target, kind))
    };
    Menu::new(format!("{key}-menu"))
        .label("Attach files")
        .trigger(trigger)
        .placement(Placement::TopStart)
        .gutter(6.0)
        .min_width(200.0)
        .padding(5.0)
        .inner_border(1.0)
        .open(open && !disabled)
        .on_close(|s: &mut State| s.attach.menu = None)
        .item(item("Files", &icons::ARTIFACTS, Kind::Files))
        .item(item("Photos", &icons::IMAGE, Kind::Photos))
        .item(item("Audio", &icons::AUDIO, Kind::Audio))
        .item(item("PDF", &icons::PDF, Kind::Pdf))
        .build(k, layer)
}

/// The files waiting to go, as chips, and why one was not added. None when there is neither.
pub fn chips(s: &State, target: Target, key: &str, t: &Tokens, k: &Kit) -> Option<El> {
    let picked = files(s, target);
    let note = s.attach.note.as_ref().filter(|(n, _)| *n == target).map(|(_, text)| text.clone());
    if picked.is_empty() && note.is_none() {
        return None;
    }
    let mut chips = row().key(format!("{key}-chips")).w_full().gap(6.0).flex_wrap();
    for (i, p) in picked.iter().enumerate() {
        let close = icons::button(&icons::CLOSE, &format!("Remove {}", p.name))
            .variant(IconButtonVariant::GhostMuted)
            .on_press(move |s: &mut State| remove(s, target, i))
            .build(k)
            .size(20.0, 20.0)
            .radius(6.0)
            .key(format!("{key}-chip-{i}-remove"));
        chips = chips.child(
            crate::media::chip(format!("{key}-chip-{i}"), &p.attachment.mime, &p.name, t)
                .pr(4.0)
                .child(label(size(p.size), 11.5, 400.0, t.faint))
                .child(close),
        );
    }
    let mut c = rune::col().w_full().gap(6.0).px(10.0).pt(10.0);
    if !picked.is_empty() {
        c = c.child(chips);
    }
    if let Some(n) = note {
        c = c.child(label(n, 11.5, 450.0, t.failed).wrap().key(format!("{key}-attach-note")));
    }
    Some(c)
}

fn size(bytes: usize) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{} KB", bytes.div_ceil(1024))
    } else {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn files_past_the_limits_are_refused_with_a_reason() {
        let dir = std::env::temp_dir().join(format!("bento-attach-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let small = |n: &str| {
            let p = dir.join(n);
            std::fs::write(&p, b"hi").unwrap();
            p
        };
        let big = dir.join("big.wav");
        std::fs::write(&big, vec![0u8; MAX_FILE_BYTES + 1]).unwrap();
        let mut s = State::new();
        add(&mut s, Target::Session, vec![big, small("a.png")]);
        assert_eq!(files(&s, Target::Session).len(), 1);
        assert_eq!(files(&s, Target::Session)[0].attachment.mime, "image/png");
        assert_eq!(s.attach.note.as_ref().map(|(_, n)| n.as_str()), Some("big.wav is larger than 5 MB."));
        add(&mut s, Target::Session, vec![small("b.pdf"), small("c.mp3"), small("d.txt")]);
        assert_eq!(files(&s, Target::Session).len(), MAX_FILES);
        assert_eq!(s.attach.note.as_ref().map(|(_, n)| n.as_str()), Some("A message carries at most 3 files."));
        assert!(files(&s, Target::Card).is_empty(), "each composer keeps its own files");
        remove(&mut s, Target::Session, 0);
        assert_eq!(files(&s, Target::Session).iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["b.pdf", "c.mp3"]);
        clear(&mut s, Target::Session);
        assert!(!has_files(&s, Target::Session));
    }
}

/// Three files waiting, for the scenes.
pub fn fixture(s: &mut State, target: Target) {
    let file = |name: &str, mime: &str, size: usize| Picked { name: name.into(), size, attachment: Attachment { name: name.into(), mime: mime.into(), data: String::new() } };
    s.attach.files.insert(
        target,
        vec![file("checkout-flow.png", "image/png", 482_000), file("standup-notes.m4a", "audio/mp4", 2_310_000), file("webhook-spec.pdf", "application/pdf", 96_000)],
    );
}
