//! One module per console page. Each adds `impl Client` methods with the
//! helpers in `client.rs` and, for a stream, a `stream::Consumer` handed to
//! `stream::spawn`.

pub mod account;
pub mod agents;
pub mod analytics;
pub mod artifacts;
pub mod card;
pub mod config;
pub mod feedback;
pub mod github;
pub mod handoff;
pub mod linear;
pub mod machine;
pub mod mcp;
pub mod project_chat;
pub mod providers;
pub mod remote;
pub mod requirements;
pub mod review;
pub mod sessions;
pub mod settings;
pub mod swarms;
