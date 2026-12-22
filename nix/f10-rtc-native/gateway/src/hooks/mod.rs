//! The optional webhook listener (design §10): the gateway's only TCP port, off until the user
//! sets `hooksListen`. One thread reads requests under hard caps, so nothing a sender does runs on
//! the loop that carries remote sessions. Only deliveries that match the one public route go on
//! to Node, over the link; Node checks the token. Nothing here logs a request: its path holds the
//! hook's token.

pub mod admission;
pub mod http1;
pub mod listener;
pub mod proxy;
