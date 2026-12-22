//! The optional webhook listener (design §10): the gateway's only TCP port, off until the user
//! sets `hooksListen`. One thread reads requests under hard caps, so nothing a sender does runs on
//! the loop that carries remote sessions. Only deliveries that match the one public route go on
//! to Node, over the link; Node checks the token. Nothing here logs a request: its path holds the
//! hook's token. The hook's id is no secret.

pub mod admission;
pub mod http1;
pub mod listener;
pub mod proxy;

/// With this set in a debug build, a delivery with the token `die` ends the listener's thread.
pub const TEST_DIE_ENV: &str = "F10_GATEWAY_TEST_HOOKS_DIE";
