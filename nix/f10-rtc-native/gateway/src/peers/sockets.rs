//! Per-peer UDP sockets: one per usable address (phone parity), each with phase 5's 1 MiB receive
//! buffer, owned by exactly one peer. Local sessions bind loopback only.

use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, UdpSocket};

use f10_rtc_core::gather::{self, HostSocket};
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

/// Whether a failed send from `local` means its address left the host. The errno alone is not
/// enough: a send to the other side's vanished address fails the same way (p1 §2.2), so only an
/// address that can no longer be bound counts.
pub fn address_left(err: &io::Error, local: SocketAddr, probe: impl Fn(IpAddr) -> bool) -> bool {
    let suspicious = matches!(
        err.raw_os_error(),
        Some(libc::EADDRNOTAVAIL | libc::ENETUNREACH | libc::EINVAL)
    );
    suspicious && !probe(local.ip())
}

/// Whether `ip` can still be bound (it is still one of this host's addresses).
pub fn bindable(ip: IpAddr) -> bool {
    match UdpSocket::bind(SocketAddr::new(ip, 0)) {
        Ok(_) => true,
        Err(e) => e.raw_os_error() != Some(libc::EADDRNOTAVAIL),
    }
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

    #[test]
    fn invalidates_only_when_the_address_is_gone() {
        let local: SocketAddr = "10.99.0.1:5000".parse().unwrap();
        let gone = io::Error::from_raw_os_error(libc::EADDRNOTAVAIL);
        assert!(address_left(&gone, local, |_| false));
        // A send to the other side's vanished address fails alike; our address still binds.
        assert!(!address_left(&gone, local, |_| true));
        let refused = io::Error::from_raw_os_error(libc::ECONNREFUSED);
        assert!(!address_left(&refused, local, |_| false));
        for errno in [libc::ENETUNREACH, libc::EINVAL] {
            assert!(address_left(
                &io::Error::from_raw_os_error(errno),
                local,
                |_| false
            ));
        }
        assert!(bindable("127.0.0.1".parse().unwrap()));
        assert!(!bindable("192.0.2.1".parse().unwrap()));
    }
}
