//! Safe start for shaders a person wrote. A shader that takes the GPU down takes the app with
//! it, and a theme is drawn at every launch, so before one is first drawn a note of it goes
//! on disk and comes off once it has drawn for a few seconds. A launch that finds the note
//! leaves that shader out, and every launch after it does, until the person picks the theme
//! again or the shader changes.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

const NOTE: &str = "shader-trial";
const REFUSED: &str = "shader-refused";
const SETTLED: Duration = Duration::from_secs(3);

#[derive(Default)]
struct Trials {
    /// Where the notes are kept. None until `start`: nothing is noted and nothing refused.
    dir: Option<PathBuf>,
    /// The shader being drawn, and whether its note is still on disk.
    drawing: Option<(u64, bool)>,
    /// The shader the last launch ended on.
    refused: Option<u64>,
    /// No shader of a person's is drawn in this run.
    off: bool,
}

impl Trials {
    fn start(dir: &Path, off: bool) -> Trials {
        // The last launch ended with a shader on trial.
        let _ = std::fs::rename(dir.join(NOTE), dir.join(REFUSED));
        let refused = std::fs::read_to_string(dir.join(REFUSED)).ok().and_then(|text| text.trim().parse().ok());
        Trials { dir: Some(dir.to_owned()), drawing: None, refused, off }
    }

    fn allows(&self, mark: u64) -> bool {
        !self.off && self.refused != Some(mark)
    }

    /// Whether shader `mark` may be drawn now, and whether this call put its note on disk,
    /// which it does before saying yes to a shader for the first time.
    fn draw(&mut self, mark: u64) -> (bool, bool) {
        if !self.allows(mark) {
            return (false, false);
        }
        let Some(note) = self.dir.as_ref().map(|dir| dir.join(NOTE)) else { return (true, false) };
        if self.drawing.is_some_and(|(drawn, _)| drawn == mark) {
            return (true, false);
        }
        let noted = note.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&note, mark.to_string())).is_ok();
        self.drawing = Some((mark, noted));
        (true, noted)
    }

    /// Takes the note off disk: for shader `mark` once it has drawn a while, if it is still
    /// the one on trial, or for whichever is as the app closes.
    fn settle(&mut self, mark: Option<u64>) {
        if let (Some(dir), Some((drawn, noted @ true))) = (&self.dir, &mut self.drawing) {
            if mark.is_none_or(|mark| mark == *drawn) {
                let _ = std::fs::remove_file(dir.join(NOTE));
                *noted = false;
            }
        }
    }

    fn retry(&mut self, mark: u64) {
        if self.refused == Some(mark) {
            self.refused = None;
            if let Some(dir) = &self.dir {
                let _ = std::fs::remove_file(dir.join(REFUSED));
            }
        }
    }
}

static TRIALS: Mutex<Trials> = Mutex::new(Trials { dir: None, drawing: None, refused: None, off: false });

fn trials() -> std::sync::MutexGuard<'static, Trials> {
    TRIALS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Reads what the last launch left in `dir`. `off` leaves every shader out for this run.
/// Until this is called (a headless render never calls it) every shader is drawn, with no note.
pub fn start(dir: &Path, off: bool) {
    *trials() = Trials::start(dir, off);
}

/// Whether the person asked for a start without shaders: Shift held as the app opens, or
/// `BENTO_SAFE_THEMES` set.
pub fn asked_off() -> bool {
    std::env::var_os("BENTO_SAFE_THEMES").is_some_and(|v| !v.is_empty() && v != "0") || shift_held()
}

#[cfg(target_os = "macos")]
fn shift_held() -> bool {
    use objc2_app_kit::{NSEvent, NSEventModifierFlags};
    NSEvent::modifierFlags_class().contains(NSEventModifierFlags::Shift)
}

#[cfg(not(target_os = "macos"))]
fn shift_held() -> bool {
    false
}

/// Whether shader `mark` is one this run draws.
pub fn allows(mark: u64) -> bool {
    trials().allows(mark)
}

pub fn off() -> bool {
    trials().off
}

/// Called as shader `mark` is about to be drawn: whether it may be.
pub fn draw(mark: u64) -> bool {
    let (drawn, noted) = trials().draw(mark);
    if noted {
        // A timer, not a count of frames: a window at rest draws none.
        std::thread::spawn(move || {
            std::thread::sleep(SETTLED);
            trials().settle(Some(mark));
        });
    }
    drawn
}

/// The person picked the theme again, so its shader gets another try.
pub fn retry(mark: u64) {
    trials().retry(mark);
}

/// The app is closing by itself, which no shader caused.
pub fn settle() {
    trials().settle(None);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_shader_is_noted_before_it_draws_and_cleared_once_it_has() {
        let dir = tempfile::tempdir().unwrap();
        let note = dir.path().join(NOTE);
        let mut t = Trials::start(dir.path(), false);
        assert_eq!(t.draw(7), (true, true));
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "7");
        assert_eq!(t.draw(7), (true, false));
        assert_eq!(t.draw(9), (true, true), "another shader is tried afresh");
        t.settle(Some(7));
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "9", "the first shader's timer leaves the second's note");
        t.settle(Some(9));
        assert!(!note.exists() && t.draw(9) == (true, false));
    }

    #[test]
    fn a_launch_that_finds_the_note_leaves_that_shader_out() {
        let dir = tempfile::tempdir().unwrap();
        assert!(Trials::start(dir.path(), false).draw(7).0);
        let mut next = Trials::start(dir.path(), false);
        assert!(!next.draw(7).0 && !next.allows(7));
        assert!(next.draw(8).0, "an edited shader is another shader");
        next.settle(None);
        let mut later = Trials::start(dir.path(), false);
        assert!(later.allows(8), "a note cleared at quit refuses nothing");
        assert!(!later.allows(7), "a refusal lasts until the person asks again");
        later.retry(7);
        assert!(later.draw(7).0 && Trials::start(dir.path(), true).refused == Some(7), "and a retry is a trial like the first");
    }

    #[test]
    fn a_safe_start_draws_no_shader_and_writes_no_note() {
        let dir = tempfile::tempdir().unwrap();
        let mut t = Trials::start(dir.path(), true);
        assert!(!t.draw(7).0 && !dir.path().join(NOTE).exists());
    }
}
