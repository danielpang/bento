use std::collections::HashMap;

use bento_view::expr::Val;
use bento_view::state::Values;
use rune::TextEdit;

/// What a person opened or picked in the views of one window. Keyed by a part's place: its
/// message, its block in the message, and its path in the block.
#[derive(Clone, Default)]
pub struct Shown {
    tabs: HashMap<u64, usize>,
    open: HashMap<u64, bool>,
    sort: HashMap<u64, super::data::Sort>,
    /// The chart and point under the pointer.
    hover: Option<(u64, usize)>,
    /// What a person set with a block's controls, by the block's place.
    set: HashMap<u64, Vec<(String, Val)>>,
    /// What a person typed over a table to narrow it.
    filters: HashMap<u64, TextEdit>,
}

/// Past this the oldest choices are not worth the memory, and nothing says which are oldest.
const KEPT: usize = 4096;

impl Shown {
    pub fn tab(&self, at: u64) -> usize {
        self.tabs.get(&at).copied().unwrap_or(0)
    }

    pub fn pick_tab(&mut self, at: u64, tab: usize) {
        if self.tabs.len() >= KEPT {
            self.tabs.clear();
        }
        self.tabs.insert(at, tab);
    }

    /// Whether the part at `at` is open, `default` until someone pressed it.
    pub fn open(&self, at: u64, default: bool) -> bool {
        self.open.get(&at).copied().unwrap_or(default)
    }

    pub fn set_open(&mut self, at: u64, open: bool) {
        if self.open.len() >= KEPT {
            self.open.clear();
        }
        self.open.insert(at, open);
    }
}

impl Shown {
    pub fn sort(&self, at: u64) -> Option<super::data::Sort> {
        self.sort.get(&at).copied()
    }

    pub fn hover(&self) -> Option<(u64, usize)> {
        self.hover
    }

    pub fn set_hover(&mut self, hover: Option<(u64, usize)>) {
        self.hover = hover;
    }

    pub fn sort_by(&mut self, at: u64, sort: Option<super::data::Sort>) {
        if self.sort.len() >= KEPT {
            self.sort.clear();
        }
        match sort {
            Some(sort) => self.sort.insert(at, sort),
            None => self.sort.remove(&at),
        };
    }
}

impl Shown {
    /// The values of the block at `block`: what it `declared`, with what a person set since.
    pub fn values(&self, block: u64, mut declared: Values) -> Values {
        for (name, value) in self.set.get(&block).into_iter().flatten() {
            declared.set(name, value.clone());
        }
        declared
    }

    pub fn set_value(&mut self, block: u64, name: &str, value: Val) {
        if self.set.len() >= KEPT && !self.set.contains_key(&block) {
            self.set.clear();
        }
        let held = self.set.entry(block).or_default();
        match held.iter().position(|(n, _)| n == name) {
            Some(i) => held[i].1 = value,
            // A view declares a bounded number of names, and only those reach here.
            None if held.len() < bento_view::MAX_NODES => held.push((name.to_owned(), value)),
            None => {}
        }
    }

    pub fn filter(&self, at: u64) -> Option<&TextEdit> {
        self.filters.get(&at)
    }

    pub fn filter_mut(&mut self, at: u64) -> &mut TextEdit {
        if self.filters.len() >= KEPT && !self.filters.contains_key(&at) {
            self.filters.clear();
        }
        self.filters.entry(at).or_default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_part_keeps_what_was_picked_and_starts_as_written() {
        let mut s = Shown::default();
        assert_eq!(s.tab(1), 0);
        assert!(s.open(2, true));
        s.pick_tab(1, 2);
        s.set_open(2, false);
        assert_eq!(s.tab(1), 2);
        assert!(!s.open(2, true));
    }

    #[test]
    fn a_block_keeps_what_was_set_over_what_it_declared() {
        let view = bento_view::parse("<State runs={10} cold={false} />").unwrap();
        let declared = || bento_view::state::declared(&view);
        let mut s = Shown::default();
        assert_eq!(s.values(1, declared()).get("runs"), Some(&Val::Number(10.0)));
        s.set_value(1, "runs", Val::Number(3.0));
        s.set_value(1, "runs", Val::Number(4.0));
        s.set_value(1, "stranger", Val::Number(9.0));
        let values = s.values(1, declared());
        assert_eq!((values.get("runs"), values.get("cold"), values.get("stranger")), (Some(&Val::Number(4.0)), Some(&Val::Flag(false)), None));
        assert_eq!(s.values(2, declared()).get("runs"), Some(&Val::Number(10.0)));
    }
}
