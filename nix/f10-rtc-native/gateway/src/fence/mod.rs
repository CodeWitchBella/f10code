//! Fencing Node off from the gateway's state, its own listeners and the gateway's sockets
//! (design §9). Servers refuse to start without the full fence.

pub mod flatpak;
pub mod landlock;
pub mod namespaces;
pub mod pasta;
pub mod probe;
