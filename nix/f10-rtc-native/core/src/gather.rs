//! Host candidates: one non-blocking UDP socket per usable interface address.

use std::io;
use std::net::{IpAddr, SocketAddr, UdpSocket};

use crate::net::ifaddrs::Interface;
use crate::net::sys;

/// A phone with VPN + Wi-Fi + cellular + IPv6 privacy addresses has about 8.
const MAX_ADDRESSES: usize = 16;
/// The phone's. The default (~208 KiB on Linux) overflows during a Pion burst while the reactor is
/// busy, and each drop costs a 1 s SCTP retransmission timeout: 1 MiB took a loopback download from
/// ~35 to ~118 MiB/s with no drops.
pub const RECEIVE_BUFFER: libc::c_int = 1024 * 1024;

/// The addresses host candidates are gathered on, deduplicated and capped. `loopback` is for tests
/// on a host without another reachable address.
pub fn usable_addresses(interfaces: &[Interface], loopback: bool) -> Vec<IpAddr> {
    let mut out: Vec<IpAddr> = Vec::new();
    for i in interfaces {
        if i.is_usable(loopback) && !out.contains(&i.addr) {
            out.push(i.addr);
        }
        if out.len() == MAX_ADDRESSES {
            break;
        }
    }
    out
}

pub struct HostSocket {
    pub socket: UdpSocket,
    pub local: SocketAddr,
}

/// Binds a socket on each address with a `receive_buffer`-byte receive buffer. An address the OS
/// refuses (Android may for some VPN addresses) is skipped.
pub fn bind_all(addrs: &[IpAddr], receive_buffer: libc::c_int) -> Vec<HostSocket> {
    addrs
        .iter()
        .filter_map(|&ip| {
            let socket = UdpSocket::bind(SocketAddr::new(ip, 0)).ok()?;
            socket.set_nonblocking(true).ok()?;
            sys::set_receive_buffer(std::os::fd::AsRawFd::as_raw_fd(&socket), receive_buffer);
            let local = socket.local_addr().ok()?;
            Some(HostSocket { socket, local })
        })
        .collect()
}

/// Whether a failed send from `local` means its address left the host (Wi-Fi gone). The errno
/// alone is not enough: a send to the other side's vanished address fails the same way (p1 §2.2),
/// so only an address that can no longer be bound counts. Without acting on it str0m keeps sending
/// on the dead pair until its checks time out (~23 s).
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
    fn address_left_only_when_the_address_is_gone() {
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

    fn iface(name: &str, addr: &str, loopback: bool) -> Interface {
        Interface {
            name: name.into(),
            addr: addr.parse().unwrap(),
            loopback,
        }
    }

    #[test]
    fn filters_dedupes_and_caps() {
        let mut list = vec![
            iface("lo", "127.0.0.1", true),
            iface("lo", "::1", true),
            iface("wlan0", "192.168.1.5", false),
            iface("wlan0", "fe80::1", false),
            iface("wlan0", "192.168.1.5", false),
            iface("awdl0", "fd00::5", false),
            iface("utun3", "100.101.102.103", false),
            iface("rmnet0", "169.254.3.3", false),
        ];
        let got = usable_addresses(&list, false);
        assert_eq!(
            got,
            vec![
                "192.168.1.5".parse::<IpAddr>().unwrap(),
                "100.101.102.103".parse().unwrap()
            ]
        );
        assert_eq!(usable_addresses(&list, true).len(), 4);
        for n in 0..40 {
            list.push(iface("eth0", &format!("10.0.0.{n}"), false));
        }
        assert_eq!(usable_addresses(&list, false).len(), MAX_ADDRESSES);
    }
}
