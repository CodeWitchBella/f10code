//! `f10_net_fingerprint`: a hash of the addresses host candidates could be gathered on, so the app
//! re-dials an RTC route only when the network really changed (design §5.5).

use std::net::IpAddr;

use aws_lc_rs::digest::{SHA256, digest};

use crate::net::ifaddrs::{self, Interface};

/// SHA-256 over the sorted, deduplicated usable addresses (the host-candidate filter, uncapped),
/// one per line in their text form. VPN and IPv6 addresses count; loopback and link-local don't.
pub(crate) fn fingerprint() -> std::io::Result<[u8; 32]> {
    Ok(fingerprint_of(&ifaddrs::interfaces()?))
}

pub(crate) fn fingerprint_of(interfaces: &[Interface]) -> [u8; 32] {
    let mut addrs: Vec<IpAddr> = interfaces
        .iter()
        .filter(|i| i.is_usable(false))
        .map(|i| i.addr)
        .collect();
    addrs.sort();
    addrs.dedup();
    let text: String = addrs.iter().map(|a| format!("{a}\n")).collect();
    let mut out = [0u8; 32];
    out.copy_from_slice(digest(&SHA256, text.as_bytes()).as_ref());
    out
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
    fn ignores_order_duplicates_and_unusable_addresses() {
        let a = [
            iface("wlan0", "192.168.1.5", false),
            iface("utun3", "100.101.102.103", false),
            iface("wlan0", "2001:db8::5", false),
        ];
        let b = [
            iface("lo", "127.0.0.1", true),
            iface("wlan0", "2001:db8::5", false),
            iface("wlan0", "fe80::1", false),
            iface("awdl0", "fd00::9", false),
            iface("utun3", "100.101.102.103", false),
            iface("wlan0", "192.168.1.5", false),
            iface("wlan0", "192.168.1.5", false),
        ];
        assert_eq!(fingerprint_of(&a), fingerprint_of(&b));
    }

    #[test]
    fn changes_with_any_usable_address() {
        let wifi = [iface("wlan0", "192.168.1.5", false)];
        let cellular = [iface("rmnet0", "10.20.30.40", false)];
        let both = [
            iface("wlan0", "192.168.1.5", false),
            iface("tun0", "100.64.0.1", false),
        ];
        let fps = [
            fingerprint_of(&wifi),
            fingerprint_of(&cellular),
            fingerprint_of(&both),
            fingerprint_of(&[]),
        ];
        for i in 0..fps.len() {
            for j in i + 1..fps.len() {
                assert_ne!(fps[i], fps[j]);
            }
        }
    }
}
