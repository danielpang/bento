use std::collections::HashMap;

/// What a person opened or picked in the views of one window. Keyed by a part's place: its
/// message, its block in the message, and its path in the block.
#[derive(Clone, Default)]
pub struct Shown {
    tabs: HashMap<u64, usize>,
    open: HashMap<u64, bool>,
    sort: HashMap<u64, super::data::Sort>,
    /// The chart and point under the pointer.
    hover: Option<(u64, usize)>,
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
}
