use std::cell::RefCell;

use rune::NativeView;

use super::Shown;

const NO_PAGES: &str = "This computer cannot show web pages in Bento.";

#[derive(Default)]
pub struct WebView {
    shown: RefCell<Shown>,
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
        Vec::new()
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

pub fn clear_data(done: impl FnOnce() + 'static) {
    done();
}
