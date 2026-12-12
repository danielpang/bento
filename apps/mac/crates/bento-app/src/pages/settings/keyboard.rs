//! Settings, Keyboard shortcuts: the app's shortcut table (`crate::shortcuts`), read only.

use rune::{El, row, spacer};

use super::{heading, line, panel, title_row};
use crate::shortcuts::{self, Binding};
use crate::theme::{Tokens, label};

pub fn view(t: &Tokens) -> El {
    let mut page = rune::col().w_full().gap(14.0).child(heading(
        "Keyboard shortcuts",
        "N and the arrow keys work only while you are not typing in a field.",
        t,
    ));
    for (g, group) in shortcuts::groups().into_iter().enumerate() {
        let mut p = panel(&format!("shortcuts-{g}"), t).gap(0.0).child(row().w_full().pb(6.0).child(title_row(group.title, None, t)));
        for (i, b) in group.bindings.iter().enumerate() {
            if i > 0 {
                p = p.child(line(t));
            }
            p = p.child(binding(&format!("shortcut-{g}-{i}"), b, t));
        }
        page = page.child(p);
    }
    page
}

fn binding(key: &str, b: &Binding, t: &Tokens) -> El {
    let mut keys = row().gap(6.0).center_y();
    for (i, chord) in b.keys.iter().enumerate() {
        if i > 0 {
            keys = keys.child(label("or", 11.5, 400.0, t.faint));
        }
        keys = keys.child(chord_caps(chord, t));
    }
    row()
        .key(key.to_owned())
        .w_full()
        .py(8.0)
        .gap(12.0)
        .center_y()
        .role("listitem")
        .label(format!("{}: {}", b.action, b.keys.iter().map(|k| shortcuts::keycaps(k).concat()).collect::<Vec<_>>().join(" or ")))
        .child(label(b.action.clone(), 13.0, 450.0, t.text).truncate().shrink())
        .child(spacer())
        .child(keys)
}

/// A chord as a run of keycaps: ⌥ ⌘ I.
fn chord_caps(chord: &str, t: &Tokens) -> El {
    shortcuts::keycaps(chord).into_iter().fold(row().gap(3.0).center_y(), |r, cap| {
        r.child(
            row()
                .h(22.0)
                .min_w(22.0)
                .px(6.0)
                .radius(5.0)
                .center()
                .fill(t.raised)
                .border(1.0, t.line)
                .child(label(cap, 11.5, 550.0, t.dim)),
        )
    })
}
