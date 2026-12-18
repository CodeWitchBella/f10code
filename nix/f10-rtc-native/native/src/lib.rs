//! F10 Code's native WebRTC data-channel library for the mobile app: str0m (DTLS via dimpl over
//! aws-lc-rs) behind a C ABI. Design: docs in the phase-5 design, §1 and §3.1.

pub mod bridge;
mod ffi;
mod keys;
mod net;
pub mod peer;

pub use ffi::*;
