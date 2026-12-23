//! One web page: the system's WebKit on macOS, and elsewhere only a record of
//! the address, which the scenes and tests use.

#[cfg(target_os = "macos")]
mod mac;
#[cfg(not(target_os = "macos"))]
mod none;

#[cfg(target_os = "macos")]
pub use mac::{WebView, add_cookies, clear_data, default_browser};
#[cfg(not(target_os = "macos"))]
pub use none::{WebView, clear_data};

/// What a page is at one moment.
#[derive(Clone, Default, PartialEq, Debug)]
pub struct Shown {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_back: bool,
    pub can_forward: bool,
    /// Why the last address did not open.
    pub failure: Option<String>,
}
