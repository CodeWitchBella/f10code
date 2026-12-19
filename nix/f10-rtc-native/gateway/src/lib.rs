//! F10 Code's auth gateway: the only way into an environment. It answers WebRTC offers (str0m,
//! DTLS 1.3 only), decides who may connect, and runs the Node server fenced as its child.
//! Design: f10-spec `f10-e2e/design-phase6-impl.md`.

pub mod admin;
pub mod auth_channel;
pub mod auth_ops;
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

// Pinned in Cargo.toml ahead of the steps that use them (the approved set); drop each from here
// once code uses it.
use {
    aws_lc_rs as _, base64 as _, f10_rtc_core as _, f10_rtc_crypto as _, landlock as _, libc as _,
    rustls as _, serde as _, serde_json as _, str0m as _, ureq as _, webpki_roots as _,
};
