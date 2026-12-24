//! Views: an agent's `view` block drawn as native parts instead of as code.
//!
//! A view is text until `bento_view` has read it, and the reader knows a closed list of tags,
//! so nothing an agent writes here runs.

mod draw;
mod parts;
pub mod fixtures;
mod shown;

use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::{DefaultHasher, Hash, Hasher};
use std::rc::Rc;

use bento_view::{Refusal, View};
use rune::El;
use rune_kit::{Kit, Markdown};

pub use shown::Shown;

use crate::state::State;
use crate::theme::{self, Tokens};

/// A finished message.
pub fn prose(text: &str, s: &State, t: &Tokens, k: &Kit) -> El {
    with_views(theme::prose_markdown(text), text, text, s, t, k).build(k).selection_group(false)
}

/// A draft still arriving, drawn as the finished message will be.
pub fn draft(text: &str, s: &State, t: &Tokens, k: &Kit) -> El {
    let md = theme::markdown(text).selectable(false).streaming(true);
    with_views(md, text, DRAFT, s, t, k).build(k).key("draft").w_full().opacity(0.75)
}

/// A renderer turns off the kit's cache of the whole message, so only a message that holds a
/// view pays for one.
fn with_views(md: Markdown, text: &str, message: &str, s: &State, t: &Tokens, k: &Kit) -> Markdown {
    if !holds_view(text) {
        return md;
    }
    let (message, shown, t, k) = (hash(&message), Rc::clone(&s.views), t.clone(), k.clone());
    md.fence_renderer(FENCE, move |src, cx| {
        let view = read(src);
        let view = view.as_ref().as_ref().ok()?;
        let ctx = draw::Ctx { t: &t, k: &k, shown: &shown, streaming: cx.streaming || cx.open };
        draw::view(view, src, hash(&(message, cx.index)), &ctx)
    })
}

/// A draft's text grows, so what names it cannot be its text.
const DRAFT: &str = "\0draft";

/// Where a part of a finished message is: the message by its text (it has no id here), the
/// block's place among the message's code blocks, then the path down to the part.
pub fn place(text: &str, block: usize, path: &[usize]) -> u64 {
    path.iter().fold(hash(&(hash(&text), block)), |at, step| hash(&(at, *step)))
}

const FENCE: &str = "view";

fn holds_view(text: &str) -> bool {
    text.lines().any(|line| {
        let line = line.trim_start();
        let fence = line.trim_start_matches('`');
        let ticks = line.len() - fence.len();
        ticks >= 3 && fence.trim().eq_ignore_ascii_case(FENCE)
    })
}

fn hash(of: &impl Hash) -> u64 {
    let mut h = DefaultHasher::new();
    of.hash(&mut h);
    h.finish()
}

type Read = Rc<Result<View, Refusal>>;

/// Reads a block once, however many frames draw it.
fn read(src: &str) -> Read {
    const KEPT: usize = 64;
    thread_local! {
        static READ: RefCell<HashMap<u64, (String, Read)>> = RefCell::new(HashMap::new());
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
        kept.insert(at, (src.to_owned(), Rc::clone(&view)));
        view
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_view_block_is_found_whatever_its_case_or_indent() {
        assert!(holds_view("Here:\n\n```view\n<Card>x</Card>\n```"));
        assert!(holds_view("  ````View\n<Card>x</Card>\n````"));
        assert!(!holds_view("A `view` in a sentence.\n```viewer\n```"));
        assert!(!holds_view("```ts\nconst view = 1;\n```"));
    }

    #[test]
    fn a_block_is_read_once() {
        let src = "<Card title=\"One\">Body</Card>";
        assert!(Rc::ptr_eq(&read(src), &read(src)));
    }
}
