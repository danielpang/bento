//! The parts a person changes a view's values with.

use std::rc::Rc;

use bento_view::expr::{Val, shown};
use bento_view::state;
use rune::{El, row};
use rune_kit::{Kit, SegmentedControl, Slider, Switch};

use crate::state::State;
use crate::theme::{self, Tokens, label};

/// Where a control writes: the value `name` of the block at `block`. `at` is the control's
/// own place, which keys it.
#[derive(Clone, Copy)]
pub struct Bound<'a> {
    pub block: u64,
    pub name: &'a str,
    pub at: u64,
}

impl Bound<'_> {
    fn setter(self) -> impl Fn(&mut State, Val) + Clone + 'static {
        let (block, name) = (self.block, self.name.to_owned());
        move |s: &mut State, value: Val| Rc::make_mut(&mut s.views).set_value(block, &name, value)
    }
}

/// A step that walks the range in about a hundred moves, in round numbers.
fn step_for(min: f64, max: f64) -> f64 {
    let span = max - min;
    if span <= 0.0 {
        return 1.0;
    }
    10f64.powf((span / 100.0).log10().ceil()).max(1e-6)
}

pub fn slider(to: Bound, words: &str, value: f64, (min, max): (f64, f64), step: Option<f64>, t: &Tokens, k: &Kit) -> El {
    let step = step.filter(|step| *step > 0.0 && *step <= (max - min).max(f64::MIN_POSITIVE)).unwrap_or_else(|| step_for(min, max));
    let value = value.clamp(min, max);
    let set = to.setter();
    // The slider works in single precision, so what it reports is put back on a step.
    let snapped = move |v: f32| {
        let on_step = min + ((f64::from(v) - min) / step).round() * step;
        ((on_step * 1e6).round() / 1e6).clamp(min, max)
    };
    let control = Slider::new(format!("view-slider-{}", to.at), value as f32)
        .range(min as f32..=max as f32)
        .step(step as f32)
        .label(words.to_owned())
        .hide_label()
        .value_text(shown(value))
        .fill()
        .on_change(move |s: &mut State, v, _| set(s, Val::Number(snapped(v))))
        .build(k);
    named(words, t).child(rune::el().grow(1.0).min_w(120.0).px(8.0).child(control)).child(theme::mono(shown(value), 12.5, t.text).min_w(36.0))
}

/// A control's row: what it changes, then the control.
fn named(words: &str, t: &Tokens) -> El {
    row().w_full().gaps(6.0, 12.0).center_y().child(label(words.to_owned(), 12.5, 500.0, t.dim).shrink())
}

pub fn toggle(to: Bound, words: &str, on: bool, t: &Tokens, k: &Kit) -> El {
    let set = to.setter();
    let control = Switch::new(on).key(format!("view-toggle-{}", to.at)).label(words.to_owned()).hide_label().on_toggle(move |s: &mut State| set(s, Val::Flag(!on))).build(k);
    named(words, t).child(control)
}

pub fn select(to: Bound, words: &str, options: &[&str], picked: &Val, t: &Tokens, k: &Kit) -> El {
    let set = to.setter();
    let all: Vec<String> = options.iter().map(|option| (*option).to_owned()).collect();
    let control = SegmentedControl::new(options, options.iter().position(|option| state::choice(option) == *picked))
        .key(format!("view-select-{}", to.at))
        .label(words.to_owned())
        .fit()
        .on_pick(move |s: &mut State, i, _: &mut rune::Tx| {
            if let Some(option) = all.get(i) {
                set(s, state::choice(option));
            }
        })
        .build(k);
    named(words, t).flex_wrap().child(control)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slider_with_no_step_moves_in_round_numbers() {
        assert_eq!(step_for(0.0, 100.0), 1.0);
        assert_eq!(step_for(1.0, 50.0), 1.0);
        assert_eq!(step_for(0.0, 1.0), 0.01);
        assert_eq!(step_for(0.0, 5000.0), 100.0);
        assert_eq!(step_for(3.0, 3.0), 1.0);
    }
}
