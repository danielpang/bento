//! A blocking client for the Bento server's HTTP API, for the Mac app. No
//! async runtime: run calls from a worker pool. Streams run on their own
//! thread and deliver through a callback or a channel. Local mode needs no
//! credentials; a bearer token, when set, rides on every request.

mod api;
mod client;
mod error;
pub mod sse;
mod stream;
mod types;

pub use api::{
    account::*, agents::*, analytics::*, artifacts::*, card::*, config::*, feedback::*, github::*, handoff::*, linear::*, machine::*, mcp::*, project_chat::*, providers::*, remote::*, requirements::*, review::*, sessions::*, settings::*, swarms::*,
};
pub use client::Client;
pub use error::{Error, Result};
pub use stream::{BoardUpdate, RunUpdate, StreamHandle};
pub use types::*;
