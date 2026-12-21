//! Appearance's App icon panel: which Daybreak the Dock and Finder show.

use rune::{El, SurfaceFit, Tx, col, el, row};
use rune_kit::{Kit, Spinner};

use super::{note, panel, title_row};
use crate::app_icon::{self, ICONS};
use crate::icons;
use crate::state::State;
use crate::theme::{Tokens, Touch, label};

const CARD_W: f32 = 104.0;
const ICON: f32 = 72.0;

pub fn view(s: &State, t: &Tokens, k: &Kit) -> El {
    let mut grid = row()
        .key("app-icons")
        .w_full()
        .gap(12.0)
        .flex_wrap()
        .role("radiogroup")
        .label("App icon")
        .on_mount(|s: &mut State, tx: &mut Tx| {
            s.enter_window(tx);
            app_icon::want_thumbs(s);
        });
    for icon in &ICONS {
        let on = s.app_icon.chosen == icon.id;
        let picture = el().w(ICON).h(ICON).center();
        let picture = match s.app_icon.thumb(icon.id) {
            Some(img) => picture.pixels_fit(img.pixels(), SurfaceFit::Fill),
            None => picture.child(Spinner::new().size(14.0).color(t.faint).build(k)),
        };
        let mut name = row()
            .w_full()
            .h(18.0)
            .gap(4.0)
            .center()
            .child(label(icon.name, 12.5, if on { 600.0 } else { 450.0 }, t.text).truncate().shrink());
        if on {
            name = name.child(rune::icon(&icons::CHECK, 12.0).color(t.brand));
        }
        let id = icon.id;
        grid = grid.child(
            col()
                .key(format!("app-icon-{id}"))
                .w(CARD_W)
                .gap(6.0)
                .padding(8.0)
                .center()
                .radius(10.0)
                .border(if on { 2.0 } else { 1.0 }, if on { t.brand } else { t.line })
                .role("radio")
                .label(icon.name)
                .help(format!("Use {} as Bento's icon", icon.name))
                .checked(on)
                .focusable(true)
                .touch(t)
                .on_press(move |s: &mut State| app_icon::choose(s, id))
                .child(picture)
                .child(name),
        );
    }
    panel("appearance-app-icon", t)
        .child(title_row("App icon", None, t))
        .child(note("The icon in your Dock and in Finder. It stays after Bento quits and comes back after each update.", t))
        .child(grid)
}
