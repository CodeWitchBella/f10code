//! F10 Code's native WebRTC data-channel library for the mobile app: str0m (DTLS via dimpl over
//! aws-lc-rs) behind a C ABI. Design: docs in the phase-5 design, §1 and §3.1.

// str0m is configured and built only in f10-rtc-core; nothing here may lift clippy.toml's bans.
#![forbid(clippy::disallowed_methods)]

pub mod bridge;
mod ffi;
mod keys;
mod net;
pub mod peer;

pub use ffi::*;
