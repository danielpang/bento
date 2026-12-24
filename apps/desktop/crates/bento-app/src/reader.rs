//! The reader: a file an agent pointed at, or a view at full size, in the side pane's place.
//!
//! A file is read through the server, which serves only text inside the card's own
//! repositories, so a path an agent wrote cannot show anything else on the machine.

pub mod fixtures;
mod panel;

use bento_client::CardFile;
use rune::TextEdit;
use rune_kit::shell::PaneState;

use crate::state::State;
use crate::view::Home;

pub use panel::panel;

pub struct Reader {
    pub pane: PaneState,
    shown: Option<Reading>,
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
}

/// A view block drawn again at the pane's width. It keeps the block's place, so what was picked
/// in the message is picked here.
pub struct LargeView {
    pub src: String,
    pub at: u64,
    pub home: Home,
}

pub enum Msg {
    File { feature: String, asked: String, result: Result<CardFile, bento_client::Error> },
}

impl Default for Reader {
    fn default() -> Reader {
        Reader { pane: PaneState::new(620.0).range(380.0, 1200.0), shown: None }
    }
}

impl Reader {
    pub fn is_open(&self) -> bool {
        self.shown.is_some()
    }

    pub fn close(&mut self) {
        self.shown = None;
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
    s.reader.shown = Some(Reading::File(FileRead { feature, asked: path, line, load }));
}

pub fn open_view(s: &mut State, view: LargeView) {
    s.reader.shown = Some(Reading::View(view));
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
            Load::Ready(Opened { name: found.path, host_path: found.host_path, edit })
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

/// Hands the open file to the app this machine opens it with.
fn open_outside(s: &mut State) {
    let Some(Reading::File(FileRead { load: Load::Ready(Opened { host_path: Some(path), .. }), .. })) = &s.reader.shown else { return };
    let opened = std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }).arg(path).spawn();
    if let Err(e) = opened {
        s.toast(format!("Could not open the file: {e}"));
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
