//! Per-peer UDP sockets: one per usable address (phone parity), owned by exactly one peer. Local
//! sessions bind loopback only.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::os::fd::AsRawFd;
use std::sync::atomic::{AtomicBool, Ordering};

use f10_rtc_core::gather::{self, HostSocket};
pub use f10_rtc_core::gather::{address_left, bindable};
use f10_rtc_core::net::{ifaddrs, sys};

use super::candidates::Reach;

/// 4× the phone's: one thread serves every peer, and 1 MiB overflowed during 64 MiB host uploads
/// (268 drops, each a 1 s SCTP retransmission timeout). Hosts whose `net.core.rmem_max` is lower
/// get that, which we log once.
const RECEIVE_BUFFER: libc::c_int = 4 * 1024 * 1024;
static LOGGED_CAP: AtomicBool = AtomicBool::new(false);

/// The sockets a new peer gathers on: every usable non-loopback address (remote), or `127.0.0.1`
/// and `::1` (local). An address the OS refuses is skipped.
pub fn bind(reach: Reach) -> Vec<HostSocket> {
    let addrs = match reach {
        Reach::Remote => {
            let interfaces = ifaddrs::interfaces().unwrap_or_default();
            gather::usable_addresses(&interfaces, false)
        }
        Reach::Local => vec![
            IpAddr::V4(Ipv4Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
        ],
    };
    let sockets = gather::bind_all(&addrs, RECEIVE_BUFFER);
    // Linux reports twice the granted size.
    let granted = sockets
        .first()
        .and_then(|s| sys::receive_buffer(s.socket.as_raw_fd()))
        .map(|b| b / 2);
    if let Some(granted) = granted
        && granted < RECEIVE_BUFFER
        && !LOGGED_CAP.swap(true, Ordering::Relaxed)
    {
        crate::run::event_loop::log(format!(
            "UDP receive buffer capped at {} KiB by net.core.rmem_max (wanted {} KiB): fast uploads may drop packets",
            granted / 1024,
            RECEIVE_BUFFER / 1024
        ));
    }
    sockets
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_binds_loopback_only() {
        let sockets = bind(Reach::Local);
        assert!(!sockets.is_empty());
        assert!(sockets.iter().all(|s| s.local.ip().is_loopback()));
    }

    #[test]
    fn remote_never_binds_loopback() {
        assert!(
            bind(Reach::Remote)
                .iter()
                .all(|s| !s.local.ip().is_loopback())
        );
    }
}
