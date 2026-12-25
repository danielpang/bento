//! Views: an agent's `view` block drawn as native parts instead of as code.
//!
//! A view is text until `bento_view` has read it, and the reader knows a closed list of tags,
//! so nothing an agent writes here runs.

mod act;
mod actions;
mod code;
mod controls;
mod data;
mod draw;
mod parts;
mod seen;
pub mod fixtures;
mod shown;

use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;

use bento_view::{Refusal, View};
use rune::El;
use rune_kit::{Kit, Markdown};

#[cfg(test)]
pub use act::Turn;
pub use act::{Home, SHOW_AS_VIEW, answer, offers_view};
pub use code::lang_of;
pub use shown::Shown;

use crate::state::State;
use crate::theme::{self, Tokens};

/// A finished message, in the conversation `home`.
pub fn prose(text: &str, home: Home, s: &State, t: &Tokens, k: &Kit) -> El {
    with_views(theme::prose_markdown(text), text, || Around::of(text, home, false, s), false, s, t, k).build(k).selection_group(false)
}

/// A draft still arriving, drawn as the finished message will be.
pub fn draft(text: &str, home: Home, s: &State, t: &Tokens, k: &Kit) -> El {
    let md = theme::markdown(text).selectable(false).streaming(true);
    with_views(md, text, || Around::of(text, home, true, s), true, s, t, k).build(k).key("draft").w_full().opacity(0.75)
}

/// Markdown that is read and not answered: a saved write-up, a report. Its views draw, and
/// read their files and pictures from the card `feature`.
pub fn document(md: Markdown, text: &str, feature: Option<&str>, s: &State, t: &Tokens, k: &Kit) -> El {
    let around = || {
        let views = bento_view::blocks(text).into_iter().map(|(_, src)| src);
        Around::apart(views, feature.map(str::to_owned), s)
    };
    with_views(md, text, around, false, s, t, k).build(k)
}

/// What a part needs from the window to say what it can do, read once per message.
#[derive(Clone)]
struct Around {
    home: Home,
    /// A message sent from here would go somewhere.
    answers: bool,
    /// Where the message stands: whether it can still be answered, and what answered it.
    turn: act::Turn,
    /// The card whose files can be read.
    feature: Option<String>,
    /// The key of what was last copied.
    copied: Option<String>,
    /// The pictures the views name that can be drawn, by the `src` each was named with.
    pictures: Vec<(String, Pictured)>,
}

type Pictured = (bento_client::MediaFile, crate::media::Seen);

impl Around {
    fn of(text: &str, home: Home, draft: bool, s: &State) -> Around {
        let feature = home.feature(s).map(str::to_owned);
        let views = bento_view::blocks(text).into_iter().map(|(_, src)| src);
        let pictures = if text.contains("<Image") { pictures(views, feature.as_deref(), draft, s) } else { Vec::new() };
        Around { home, answers: home.answers(s), turn: home.turn(text, s), feature, copied: copied(s), pictures }
    }

    /// Beside the conversation, where a view is read and not answered: the conversation
    /// behind the reader can change while it stays open.
    fn apart<'a>(views: impl Iterator<Item = &'a str>, feature: Option<String>, s: &State) -> Around {
        let pictures = pictures(views, feature.as_deref(), false, s);
        Around { home: Home::Elsewhere, answers: false, turn: act::Turn::default(), feature, copied: copied(s), pictures }
    }

    fn picture(&self, src: &str) -> Option<&Pictured> {
        self.pictures.iter().find(|(named, _)| named == src).map(|(_, pictured)| pictured)
    }
}

/// The pictures the views `srcs` name in the work of the card `feature`, less any not named
/// as a picture. `draft` as the blocks are read when drawn, so each is read once.
fn pictures<'a>(srcs: impl Iterator<Item = &'a str>, feature: Option<&str>, draft: bool, s: &State) -> Vec<(String, Pictured)> {
    fn named(view: &View, nodes: &[bento_view::Node], into: &mut Vec<String>) {
        for node in nodes {
            let bento_view::Node::Element(e) = node else { continue };
            match (e.tag, e.value("src")) {
                (bento_view::Tag::Image, Some(bento_view::Value::Text(src))) => into.push(src.trim().to_owned()),
                // A picture chosen by the view's values: every name it could be.
                (bento_view::Tag::Image, Some(bento_view::Value::Expr(src))) => {
                    into.extend(bento_view::state::words(view, src).into_iter().map(|src| src.trim().to_owned()));
                }
                _ => {}
            }
            named(view, e.children(), into);
        }
    }
    let Some(feature) = feature else { return Vec::new() };
    let mut names = Vec::new();
    for src in srcs {
        if let Ok(view) = read(src, draft).as_ref() {
            named(view, &view.nodes, &mut names);
        }
    }
    names.sort();
    names.dedup();
    let seen = names.into_iter().filter_map(|src| {
        let file = crate::media::card_picture(feature, &src)?;
        let seen = crate::media::seen(s, &file);
        Some((src, (file, seen)))
    });
    seen.collect()
}

fn copied(s: &State) -> Option<String> {
    s.copied.as_ref().map(|(key, _)| key.clone())
}

/// A renderer turns off the kit's cache of the whole message, so only a message that holds a
/// view pays for one.
fn with_views(md: Markdown, text: &str, around: impl FnOnce() -> Around, draft: bool, s: &State, t: &Tokens, k: &Kit) -> Markdown {
    let Some(lead) = lead(text) else { return md };
    let (message, shown, around, t, k) = (hash(&lead), Rc::clone(&s.views), around(), t.clone(), k.clone());
    md.fence_renderer(FENCE, move |src, cx| {
        let view = read(src, draft);
        let view = view.as_ref().as_ref().ok()?;
        let streaming = cx.streaming && cx.open;
        let at = block_place(message, cx.index, src);
        let ctx = draw::Ctx { t: &t, k: &k, shown: &shown, around: &around, streaming, live: None };
        let drawn = draw::view(view, src, at, &ctx)?;
        Some(if streaming { drawn } else { rune::el().w_full().hover_group().child(drawn).child(actions::enlarge(crate::reader::LargeView { src: src.to_owned(), at, feature: around.feature.clone(), answered: around.turn.answered.clone() }, &t, &k)) })
    })
}

/// A view block at whatever width it is given. It shows what was picked and takes no answer.
pub fn large(large: &crate::reader::LargeView, s: &State, t: &Tokens, k: &Kit) -> Option<El> {
    let src = large.src.as_str();
    let view = read(src, false);
    let view = view.as_ref().as_ref().ok()?;
    let mut around = Around::apart(std::iter::once(src), large.feature.clone(), s);
    around.turn.answered = large.answered.clone();
    draw::view(view, src, large.at, &draw::Ctx { t, k, shown: &s.views, around: &around, streaming: false, live: None })
}

const FENCE: &str = "view";

/// What a message says before its first view block, or nothing when it holds none. A draft
/// has it whole as soon as the block starts, so a part keeps its place, and with it what a
/// person picked, from the first frame of the draft to the finished message.
fn lead(text: &str) -> Option<&str> {
    let mut at = 0;
    for line in text.split_inclusive('\n') {
        if opens_view(line) {
            return Some(&text[..at]);
        }
        at += line.len();
    }
    None
}

/// Looser than the kit's own reading of a fence, since a wrong yes only costs the cache.
fn opens_view(line: &str) -> bool {
    ["```", "~~~"].iter().any(|ticks| {
        line.find(ticks).is_some_and(|at| {
            let word = line[at..].trim_start_matches(['`', '~']).trim_start();
            let rest = word.get(FENCE.len()..);
            word.get(..FENCE.len()).is_some_and(|w| w.eq_ignore_ascii_case(FENCE)) && rest.is_some_and(|r| !r.starts_with(|c: char| c.is_alphanumeric()))
        })
    })
}

/// Where a block is: its message, its place among the message's code blocks, and its first
/// line, which tells apart two messages that open with nothing but a view.
fn block_place(message: u64, block: usize, src: &str) -> u64 {
    hash(&(message, block, src.lines().next().unwrap_or_default()))
}

/// Where a part of a message is: its block, then the path down to the part. Two messages
/// that say the same thing share their places.
pub fn place(text: &str, block: usize, src: &str, path: &[usize]) -> u64 {
    let message = hash(&lead(text).unwrap_or_default());
    path.iter().fold(block_place(message, block, src), |at, step| hash(&(at, *step)))
}

fn hash(of: &impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    of.hash(&mut h);
    h.finish()
}

type Read = Rc<Result<View, Refusal>>;

/// Reads a block once, however many frames draw it. A draft is a new text at every length,
/// so only its latest is kept.
fn read(src: &str, draft: bool) -> Read {
    const KEPT: usize = 64;
    thread_local! {
        static READ: RefCell<HashMap<u64, (String, Read)>> = RefCell::new(HashMap::new());
        static DRAFT: RefCell<Option<(String, Read)>> = const { RefCell::new(None) };
    }
    if draft {
        return DRAFT.with_borrow_mut(|kept| match kept {
            Some((was, view)) if was == src => Rc::clone(view),
            _ => Rc::clone(&kept.insert((src.to_owned(), Rc::new(bento_view::parse(src)))).1),
        });
    }
    let at = hash(&src);
    READ.with_borrow_mut(|kept| {
        if let Some((was, view)) = kept.get(&at)
            && was == src
        {
            return Rc::clone(view);
        }
        if kept.len() >= KEPT {
            kept.clear();
        }
        let view: Read = Rc::new(bento_view::parse(src));
        seen::count(at, &view);
        kept.insert(at, (src.to_owned(), Rc::clone(&view)));
        view
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_view_block_is_found_however_its_fence_is_written() {
        for text in ["Here:\n\n```view\n<Card>x</Card>\n```", "  ````View\nx\n````", "~~~view\nx\n~~~", "```view title\nx\n```", "1. ```view\n   x\n   ```", "> ```view\n> x"] {
            assert!(lead(text).is_some(), "{text}");
        }
        assert_eq!(lead("A `view` in a sentence.\n```viewer\n```"), None);
        assert_eq!(lead("```ts\nconst view = 1;\n```"), None);
    }

    #[test]
    fn a_part_keeps_its_place_from_draft_to_finished_message() {
        let whole = "Lead.\n\n```view\n<Tabs>\n<Tab label=\"A\">a</Tab>\n</Tabs>\n```\n\nAfter.";
        let draft = &whole[..whole.find("<Tab ").unwrap()];
        assert_eq!(place(draft, 0, "<Tabs>\n", &[0]), place(whole, 0, "<Tabs>\n<Tab label=\"A\">a</Tab>\n</Tabs>", &[0]));
        assert_ne!(place(whole, 0, "<Tabs>", &[0]), place(&whole.replace("Lead", "Other"), 0, "<Tabs>", &[0]));
    }

    #[test]
    fn a_block_is_read_once() {
        let src = "<Card title=\"One\">Body</Card>";
        assert!(Rc::ptr_eq(&read(src, false), &read(src, false)));
        assert!(Rc::ptr_eq(&read(src, true), &read(src, true)));
    }
}
