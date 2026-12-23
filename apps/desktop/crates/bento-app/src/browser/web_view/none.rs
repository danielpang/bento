use std::cell::{Cell, RefCell};

use rune::NativeView;

use super::Shown;

const NO_PAGES: &str = "This computer cannot show web pages in Bento.";

#[derive(Default)]
pub struct WebView {
    shown: RefCell<Shown>,
    opened: RefCell<Vec<WebView>>,
    closed: Cell<bool>,
    file: RefCell<Option<String>>,
}

impl WebView {
    pub fn new() -> WebView {
        WebView::default()
    }

    pub fn load(&self, url: &str) {
        *self.shown.borrow_mut() = Shown { url: url.to_owned(), ..Default::default() };
    }

    /// For scenes: a page as it would look.
    pub fn pretend(&self, shown: Shown) {
        *self.shown.borrow_mut() = shown;
    }

    pub fn shown(&self) -> Shown {
        self.shown.borrow().clone()
    }

    pub fn take_failure(&self) -> Option<String> {
        None
    }

    pub fn take_opened(&self) -> Vec<WebView> {
        self.opened.take()
    }

    pub fn take_closed(&self) -> bool {
        self.closed.take()
    }

    pub fn take_file(&self) -> Option<String> {
        self.file.take()
    }

    pub fn attach(&self, _: &NativeView) {}
    pub fn back(&self) {}
    pub fn forward(&self) {}
    pub fn reload(&self) {}
    pub fn stop(&self) {}

    pub fn evaluate(&self, _: &str, done: impl FnOnce(Shown, Result<String, String>) + 'static) {
        done(self.shown(), Err(NO_PAGES.into()));
    }

    pub fn picture(&self, done: impl FnOnce(Shown, Result<String, String>) + 'static) {
        done(self.shown(), Err(NO_PAGES.into()));
    }
}

/// What a page does on its own, for tests.
#[cfg(test)]
impl WebView {
    pub fn pretend_opened(&self, web: WebView) {
        self.opened.borrow_mut().push(web);
    }

    pub fn pretend_closed(&self) {
        self.closed.set(true);
    }

    pub fn pretend_file(&self, url: &str) {
        self.file.replace(Some(url.to_owned()));
    }
}

pub fn clear_data(done: impl FnOnce() + 'static) {
    done();
}
