//! The reader: a file an agent pointed at, or a view at full size, in the side pane's place.
//!
//! A file is read through the server, which serves only text inside the card's own
//! repositories, so a path an agent wrote cannot show anything else on the machine.

pub mod fixtures;
mod panel;

use bento_client::CardFile;
use rune::TextEdit;
use rune_kit::code_editor::CodeLayoutHandle;
use rune_kit::shell::PaneState;

use crate::state::State;

pub use panel::panel;

pub struct Reader {
    pub pane: PaneState,
    shown: Option<Reading>,
    /// The height the pane gives a file, which the editor scrolls inside.
    body_h: f32,
}

pub enum Reading {
    File(FileRead),
    View(LargeView),
}

pub struct FileRead {
    feature: String,
    /// The path as the agent wrote it.
    asked: String,
    line: Option<usize>,
    load: Load,
}

enum Load {
    Loading,
    Missing,
    Failed(String),
    Ready(Opened),
}

struct Opened {
    /// The path inside its repository.
    name: String,
    /// Where the file is on this machine, when the card still has a checkout.
    host_path: Option<String>,
    /// The editor's model. Nothing is written back: the editor is read only.
    edit: TextEdit,
    /// Where the editor laid its lines out, to scroll to the one asked for.
    layout: CodeLayoutHandle,
}

/// A view block drawn again at the pane's width. It keeps the block's place, so what was picked
/// in the message is picked here.
#[derive(Clone)]
pub struct LargeView {
    pub src: String,
    pub at: u64,
    /// The card its files are read from.
    pub feature: Option<String>,
    /// What the person answered the message with, as it stood when the view was opened.
    pub answered: Option<String>,
}

pub enum Msg {
    File { feature: String, asked: String, result: Result<CardFile, bento_client::Error> },
}

impl Default for Reader {
    fn default() -> Reader {
        Reader { pane: PaneState::new(620.0).range(380.0, 1200.0), shown: None, body_h: 0.0 }
    }
}

impl Reader {
    pub fn is_open(&self) -> bool {
        self.shown.is_some() && self.pane.is_open()
    }

    pub fn close(&mut self) {
        self.shown = None;
    }

    fn show(&mut self, reading: Reading) {
        self.shown = Some(reading);
        self.pane.set_open(true);
    }

    /// The editor's model, for the editor to move its caret in.
    fn edit_mut(&mut self) -> Option<&mut TextEdit> {
        match self.shown.as_mut()? {
            Reading::File(FileRead { load: Load::Ready(opened), .. }) => Some(&mut opened.edit),
            _ => None,
        }
    }
}

/// Opens `path` of the card's work, at `line` when one is given.
pub fn open_file(s: &mut State, feature: String, path: String, line: Option<usize>) {
    let (f, asked) = (feature.clone(), path.clone());
    let load = if s.conn.spawn(move |c| Msg::File { result: c.feature_file(&f, &asked), feature: f, asked }) { Load::Loading } else { Load::Failed("Bento is not connected.".into()) };
    s.reader.show(Reading::File(FileRead { feature, asked: path, line, load }));
}

pub fn open_view(s: &mut State, view: LargeView) {
    s.reader.show(Reading::View(view));
}

pub fn apply(s: &mut State, m: Msg) {
    let Msg::File { feature, asked, result } = m;
    let Some(Reading::File(file)) = s.reader.shown.as_mut().filter(|r| matches!(r, Reading::File(f) if f.feature == feature && f.asked == asked)) else { return };
    file.load = match result {
        Ok(found) => {
            let mut edit = TextEdit::new(found.text);
            if let Some(line) = file.line {
                edit.set_caret(line_start(&edit.text, line));
            }
            Load::Ready(Opened { name: found.path, host_path: found.host_path, edit, layout: CodeLayoutHandle::new() })
        }
        Err(e) if e.is_not_found() => Load::Missing,
        Err(e) => Load::Failed(e.to_string()),
    };
}

/// Where line `line`, counted from one, starts. A line past the end is the last one.
fn line_start(text: &str, line: usize) -> usize {
    let starts = std::iter::once(0).chain(text.match_indices('\n').map(|(at, _)| at + 1)).filter(|at| *at < text.len().max(1));
    starts.take(line.max(1)).last().unwrap_or(0)
}

/// Shows where the open file is on this machine. An agent wrote the file, so it is never
/// handed to the app that would open it: that runs a script.
fn show_on_disk(s: &mut State) {
    let Some(Reading::File(FileRead { load: Load::Ready(Opened { host_path: Some(path), .. }), .. })) = &s.reader.shown else { return };
    let mut shows = if cfg!(target_os = "macos") {
        let mut finder = std::process::Command::new("open");
        finder.arg("-R").arg(path);
        finder
    } else {
        let mut files = std::process::Command::new("xdg-open");
        files.arg(std::path::Path::new(path).parent().unwrap_or(std::path::Path::new("/")));
        files
    };
    if let Err(e) = shows.spawn() {
        s.toast(format!("Could not show the file: {e}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_line_is_found_by_its_number_and_a_wrong_one_stays_in_the_file() {
        let text = "one\ntwo\nthree\n";
        assert_eq!(line_start(text, 1), 0);
        assert_eq!(line_start(text, 2), 4);
        assert_eq!(line_start(text, 3), 8);
        assert_eq!(line_start(text, 0), 0);
        assert_eq!(line_start(text, 99), 8);
        assert_eq!(line_start("", 4), 0);
    }

    #[test]
    fn the_reader_gives_its_place_back_when_something_else_is_opened() {
        let reading = |s: &mut State| open_view(s, LargeView { src: "<Card>x</Card>".into(), at: 1, feature: None, answered: None });
        let mut s = State::new();
        reading(&mut s);
        assert!(s.reader.is_open() && s.covered());
        crate::data::select_card(&mut s, "f");
        assert!(!s.reader.is_open(), "a card's drawer is shown, not left behind the reader");
        reading(&mut s);
        crate::pages::show(&mut s, crate::state::Screen::Settings);
        assert!(!s.reader.is_open(), "the reader does not follow to another page");
        reading(&mut s);
        crate::pages::sessions::open_session(&mut s, "other");
        assert!(!s.reader.is_open(), "another conversation does not keep the last one's file");
        // A pane that was closed opens again for the next thing to read.
        reading(&mut s);
        s.reader.pane.set_open(false);
        assert!(!s.reader.is_open());
        reading(&mut s);
        assert!(s.reader.is_open());
    }

    #[test]
    fn an_answer_for_a_file_no_longer_asked_for_is_dropped() {
        let mut s = State::new();
        s.reader.shown = Some(Reading::File(FileRead { feature: "f".into(), asked: "b.rs".into(), line: Some(2), load: Load::Loading }));
        let file = |text: &str| CardFile { repository: "app".into(), path: "src/b.rs".into(), text: text.into(), host_path: None };
        apply(&mut s, Msg::File { feature: "f".into(), asked: "a.rs".into(), result: Ok(file("old")) });
        assert!(s.reader.edit_mut().is_none());
        apply(&mut s, Msg::File { feature: "f".into(), asked: "b.rs".into(), result: Ok(file("one\ntwo\n")) });
        let edit = s.reader.edit_mut().expect("the file opened");
        assert_eq!((edit.text.as_str(), edit.range()), ("one\ntwo\n", (4, 4)));
    }
}
