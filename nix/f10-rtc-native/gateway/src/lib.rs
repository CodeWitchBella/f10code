//! F10 Code's auth gateway: the only way into an environment. It answers WebRTC offers (str0m,
//! DTLS 1.3 only), decides who may connect, and runs the Node server fenced as its child.
//! Design: `docs/internals/05_remote.md`; attacks on it: `tests/rtc-attacks`.

pub mod admin;
pub mod auth_channel;
pub mod auth_ops;
pub mod auth_probe;
pub mod cli;
pub mod fence;
pub mod hooks;
pub mod peers;
pub mod policy;
pub mod run;
pub mod scopes;
pub mod service;
pub mod signaling;
pub mod store;
pub mod update;
