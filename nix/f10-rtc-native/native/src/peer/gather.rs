//! Host candidates: one non-blocking UDP socket per usable interface address.

use std::net::{IpAddr, SocketAddr, UdpSocket};

use crate::net::ifaddrs::{self, Interface};

/// A phone with VPN + Wi-Fi + cellular + IPv6 privacy addresses has about 8.
const MAX_ADDRESSES: usize = 16;

/// The addresses host candidates are gathered on, deduplicated and capped. `loopback` is for tests
/// on a host without another reachable address.
pub(crate) fn usable_addresses(interfaces: &[Interface], loopback: bool) -> Vec<IpAddr> {
    let mut out: Vec<IpAddr> = Vec::new();
    for i in interfaces {
        let usable = if i.loopback {
            loopback && i.addr.is_loopback()
        } else {
            !ifaddrs::is_unreachable(i.addr) && !ifaddrs::is_skipped_name(&i.name)
        };
        if usable && !out.contains(&i.addr) {
            out.push(i.addr);
        }
        if out.len() == MAX_ADDRESSES {
            break;
        }
    }
    out
}

pub(crate) struct HostSocket {
    pub(crate) socket: UdpSocket,
    pub(crate) local: SocketAddr,
}

/// Binds a socket on each address. An address the OS refuses (Android may for some VPN addresses)
/// is skipped.
pub(crate) fn bind_all(addrs: &[IpAddr]) -> Vec<HostSocket> {
    addrs
        .iter()
        .filter_map(|&ip| {
            let socket = UdpSocket::bind(SocketAddr::new(ip, 0)).ok()?;
            socket.set_nonblocking(true).ok()?;
            let local = socket.local_addr().ok()?;
            Some(HostSocket { socket, local })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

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
