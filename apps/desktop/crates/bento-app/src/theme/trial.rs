//! Safe start for shaders a person wrote. A shader that takes the GPU down takes the app with
//! it, and a theme is drawn at every launch, so before one is first drawn a note of it goes
//! on disk and comes off once it has drawn for a few seconds. A launch that finds the note
//! leaves that shader out, and every launch after it does, until the person picks the theme
//! again or the shader changes.

use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

const NOTE: &str = "shader-trial";
const REFUSED: &str = "shader-refused";
const SETTLED: Duration = Duration::from_secs(3);

struct Trials {
    /// Where the notes are kept. None until `start`: nothing is noted and nothing refused.
    dir: Option<PathBuf>,
    /// The shader being drawn, which trial of the run this is, and whether its note is
    /// still on disk.
    drawing: Option<(u64, u32, bool)>,
    trials: u32,
    /// The shader the last launch ended on.
    refused: Option<u64>,
    /// No shader of a person's is drawn in this run.
    off: bool,
}

impl Trials {
    const NONE: Trials = Trials { dir: None, drawing: None, trials: 0, refused: None, off: false };

    fn start(dir: &Path, off: bool) -> Trials {
        // The last launch ended with a shader on trial.
        let _ = std::fs::rename(dir.join(NOTE), dir.join(REFUSED));
        let refused = std::fs::read_to_string(dir.join(REFUSED)).ok().and_then(|text| text.trim().parse().ok());
        Trials { dir: Some(dir.to_owned()), refused, off, ..Trials::NONE }
    }

    fn allows(&self, mark: u64) -> bool {
        !self.off && self.refused != Some(mark)
    }

    /// Whether shader `mark` may be drawn now, and the trial this call began, if it began
    /// one: its note is on disk before this says yes to a shader for the first time.
    fn draw(&mut self, mark: u64) -> (bool, Option<u32>) {
        if !self.allows(mark) {
            return (false, None);
        }
        let Some(note) = self.dir.as_ref().map(|dir| dir.join(NOTE)) else { return (true, None) };
        if self.drawing.is_some_and(|(drawn, ..)| drawn == mark) {
            return (true, None);
        }
        let noted = note.parent().map_or(Ok(()), std::fs::create_dir_all).and_then(|()| std::fs::write(&note, mark.to_string())).is_ok();
        self.trials += 1;
        self.drawing = Some((mark, self.trials, noted));
        (true, noted.then_some(self.trials))
    }

    /// Takes the note off disk: `trial` has drawn a while, if it is still the one going, or
    /// the app is closing by itself.
    fn settle(&mut self, trial: Option<u32>) {
        if let (Some(dir), Some((_, going, noted @ true))) = (&self.dir, &mut self.drawing) {
            if trial.is_none_or(|trial| trial == *going) {
                let _ = std::fs::remove_file(dir.join(NOTE));
                *noted = false;
            }
        }
    }

    /// The person asked for shader `mark` again. Nothing to do in a run that draws none.
    fn retry(&mut self, mark: u64) {
        if !self.off && self.refused == Some(mark) {
            self.refused = None;
            if let Some(dir) = &self.dir {
                let _ = std::fs::remove_file(dir.join(REFUSED));
            }
        }
    }
}

static TRIALS: Mutex<Trials> = Mutex::new(Trials::NONE);
/// Tells the app's own thread that a trial has run its time: a frozen app never hears it,
/// so its note stays.
static SETTLER: OnceLock<Box<dyn Fn(u32) + Send + Sync>> = OnceLock::new();

fn trials() -> std::sync::MutexGuard<'static, Trials> {
    TRIALS.lock().unwrap_or_else(|e| e.into_inner())
}

/// Reads what the last launch left in `dir`. `off` leaves every shader out for this run.
/// Until this is called (a headless render never calls it) every shader is drawn, with no note.
pub fn start(dir: &Path, off: bool) {
    *trials() = Trials::start(dir, off);
}

/// `tell` is called off the app's thread with a trial that has run its time, and is to have
/// the app's thread call `settled` with it.
pub fn settle_through(tell: impl Fn(u32) + Send + Sync + 'static) {
    let _ = SETTLER.set(Box::new(tell));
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
    let (drawn, began) = trials().draw(mark);
    if let (Some(trial), Some(tell)) = (began, SETTLER.get()) {
        std::thread::spawn(move || {
            std::thread::sleep(SETTLED);
            tell(trial);
        });
    }
    drawn
}

/// The app's thread heard that `trial` ran its time.
pub fn settled(trial: u32) {
    trials().settle(Some(trial));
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
        assert_eq!(t.draw(7), (true, Some(1)));
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "7");
        assert_eq!(t.draw(7), (true, None));
        assert_eq!(t.draw(9), (true, Some(2)), "another shader is tried afresh");
        assert_eq!(t.draw(7), (true, Some(3)), "and so is the first, shown again");
        t.settle(Some(1));
        assert_eq!(std::fs::read_to_string(&note).unwrap(), "7", "an earlier trial's time does not end a later one");
        t.settle(Some(3));
        assert!(!note.exists() && t.draw(7) == (true, None));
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
        let mut safe = Trials::start(dir.path(), true);
        safe.retry(7);
        assert_eq!(Trials::start(dir.path(), false).refused, Some(7), "a pick in a run with no shaders tried nothing");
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
