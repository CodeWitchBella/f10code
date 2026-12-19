//! Per-peer UDP sockets: one per usable address (phone parity), each with phase 5's 1 MiB receive
//! buffer, owned by exactly one peer. Local sessions bind loopback only.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use f10_rtc_core::gather::{self, HostSocket};
pub use f10_rtc_core::gather::{address_left, bindable};
use f10_rtc_core::net::ifaddrs;

use super::candidates::Reach;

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
    gather::bind_all(&addrs)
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
