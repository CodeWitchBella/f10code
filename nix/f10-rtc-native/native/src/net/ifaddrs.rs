//! Interface addresses for host candidates, via getifaddrs(3).

use std::ffi::CStr;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

pub(crate) struct Interface {
    pub(crate) name: String,
    pub(crate) addr: IpAddr,
    pub(crate) loopback: bool,
}

impl Interface {
    /// Whether a host candidate on this address could reach the other device. `loopback` is for
    /// tests on a host without another reachable address.
    pub(crate) fn is_usable(&self, loopback: bool) -> bool {
        if self.loopback {
            loopback && self.addr.is_loopback()
        } else {
            !is_unreachable(self.addr) && !is_skipped_name(&self.name)
        }
    }
}

/// Every up interface with an IPv4 or IPv6 address, unfiltered.
pub(crate) fn interfaces() -> std::io::Result<Vec<Interface>> {
    let mut head: *mut libc::ifaddrs = std::ptr::null_mut();
    // SAFETY: getifaddrs fills `head` with a list we free below.
    if unsafe { libc::getifaddrs(&mut head) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let mut out = Vec::new();
    let mut cur = head;
    while !cur.is_null() {
        // SAFETY: `cur` is a node of the list getifaddrs returned and has not been freed.
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;
        let flags = ifa.ifa_flags as libc::c_int;
        if flags & libc::IFF_UP == 0 || ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        // SAFETY: non-null sockaddr whose family says which struct it is.
        let addr = unsafe {
            match (*ifa.ifa_addr).sa_family as libc::c_int {
                libc::AF_INET => {
                    let sin = &*(ifa.ifa_addr as *const libc::sockaddr_in);
                    IpAddr::V4(Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr)))
                }
                libc::AF_INET6 => {
                    let sin6 = &*(ifa.ifa_addr as *const libc::sockaddr_in6);
                    IpAddr::V6(Ipv6Addr::from(sin6.sin6_addr.s6_addr))
                }
                _ => continue,
            }
        };
        // SAFETY: a NUL-terminated name owned by the list.
        let name = unsafe { CStr::from_ptr(ifa.ifa_name) }
            .to_string_lossy()
            .into_owned();
        out.push(Interface {
            name,
            addr,
            loopback: flags & libc::IFF_LOOPBACK as libc::c_int != 0,
        });
    }
    // SAFETY: frees the list getifaddrs allocated; no references into it remain.
    unsafe { libc::freeifaddrs(head) };
    Ok(out)
}

/// Addresses that can never reach the other device: the same set the shared TS candidate filter
/// drops (`isUnreachable` in packages/shared/src/rtc/sdp.ts), plus IPv4-mapped IPv6.
pub(crate) fn is_unreachable(addr: IpAddr) -> bool {
    match addr {
        IpAddr::V4(v4) => {
            let [a, b, ..] = v4.octets();
            a == 0
                || a == 127
                || (a == 169 && b == 254)
                || (224..=239).contains(&a)
                || v4.is_broadcast()
        }
        IpAddr::V6(v6) => {
            let first = v6.segments()[0];
            v6.is_unspecified()
                || v6.is_loopback()
                || (first & 0xffc0) == 0xfe80
                || (first & 0xff00) == 0xff00
                || v6.to_ipv4_mapped().is_some()
        }
    }
}

/// Apple's AWDL and hotspot plumbing interfaces never carry a path to the computer. VPN interfaces
/// (`utun*`, `tun*`) stay: Tailscale is one.
pub(crate) fn is_skipped_name(name: &str) -> bool {
    ["awdl", "llw", "ap", "bridge"].iter().any(|p| {
        name.strip_prefix(p)
            .is_some_and(|rest| rest.chars().all(|c| c.is_ascii_digit()))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unreachable_matches_the_shared_filter() {
        for a in [
            "0.1.2.3",
            "127.0.0.1",
            "169.254.1.1",
            "224.0.0.1",
            "239.1.1.1",
            "255.255.255.255",
            "::",
            "::1",
            "fe80::1",
            "febf::1",
            "ff02::1",
            "::ffff:10.0.0.1",
        ] {
            assert!(is_unreachable(a.parse().unwrap()), "{a}");
        }
        for a in [
            "10.0.0.1",
            "192.168.1.2",
            "100.100.1.1",
            "8.8.8.8",
            "240.0.0.1",
            "fd7a:115c:a1e0::1",
            "2001:db8::1",
            "fec0::1",
        ] {
            assert!(!is_unreachable(a.parse().unwrap()), "{a}");
        }
    }

    #[test]
    fn skips_apple_plumbing_but_not_vpns() {
        for n in ["awdl0", "llw0", "ap1", "bridge100"] {
            assert!(is_skipped_name(n), "{n}");
        }
        for n in [
            "utun3",
            "tun0",
            "wlan0",
            "en0",
            "rmnet_data0",
            "tailscale0",
            "apple0",
        ] {
            assert!(!is_skipped_name(n), "{n}");
        }
    }

    #[test]
    fn lists_this_hosts_interfaces() {
        assert!(interfaces().unwrap().iter().any(|i| i.loopback));
    }
}
