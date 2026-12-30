//! Candidate filter, rank and fit: a port of `packages/shared/src/rtc/sdp.ts` (`filterCandidates`)
//! with the gateway's session rules. A remote (ntfy-signaled) session never uses loopback (nor
//! link-local, multicast or unspecified addresses); like any WebRTC endpoint it may still send ICE
//! checks to a LAN address an offer names, the host's own included. A local (parent-fd) session uses
//! only loopback. mDNS `.local` names are dropped: str0m can't resolve them and phase 6 has no mDNS.

use std::collections::HashSet;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// Candidates kept from an offer the gateway received (`RTC_MAX_REMOTE_CANDIDATES`): the sender
/// already fit it to the byte budget; this bounds how many addresses one device can make the
/// gateway send checks to.
pub const MAX_REMOTE_CANDIDATES: usize = 12;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    /// Signaled over ntfy: reachable addresses only, never loopback.
    Remote,
    /// Signaled within this machine (the parent fd): loopback only.
    Local,
}

impl Reach {
    /// Whether a datagram from or a candidate at `ip` belongs to a session of this reach.
    pub fn allows(self, ip: IpAddr) -> bool {
        let ip = canonical(ip);
        match self {
            Reach::Remote => !is_unreachable(ip),
            Reach::Local => ip.is_loopback(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    /// The SDP's size as a JSON string (no quotes) may not exceed this.
    Bytes(usize),
    /// At most this many candidates.
    Count(usize),
}

/// `::ffff:a.b.c.d` is the IPv4 address.
fn canonical(ip: IpAddr) -> IpAddr {
    match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        v4 => v4,
    }
}

/// Dotted quad without leading zeros: some parsers read `010` as octal.
fn parse_ipv4(text: &str) -> Option<Ipv4Addr> {
    let parts: Vec<&str> = text.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut octets = [0u8; 4];
    for (octet, part) in octets.iter_mut().zip(&parts) {
        let ok = !part.is_empty()
            && part.len() <= 3
            && part.bytes().all(|b| b.is_ascii_digit())
            && (part.len() == 1 || !part.starts_with('0'));
        if !ok {
            return None;
        }
        *octet = part.parse().ok()?;
    }
    Some(Ipv4Addr::from(octets))
}

/// An address in a candidate line; None for a name (or anything else).
fn parse_ip(text: &str) -> Option<IpAddr> {
    if let Some(v4) = parse_ipv4(text) {
        return Some(IpAddr::V4(v4));
    }
    let inner = text
        .strip_prefix('[')
        .and_then(|t| t.strip_suffix(']'))
        .unwrap_or(text);
    if !inner.contains(':') {
        return None;
    }
    // A trailing dotted IPv4 must pass the same no-leading-zero rule.
    if let Some((_, tail)) = inner.rsplit_once(':')
        && tail.contains('.')
        && parse_ipv4(tail).is_none()
    {
        return None;
    }
    inner
        .parse::<Ipv6Addr>()
        .ok()
        .map(|v6| canonical(IpAddr::V6(v6)))
}

/// Loopback, link-local, unspecified, multicast and limited broadcast never reach another device.
fn is_unreachable(ip: IpAddr) -> bool {
    match ip {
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
        }
    }
}

/// Host candidates in order of use: 0 LAN, CGNAT/Tailscale and public IPv4; 1 other IPv6 (global,
/// ULA); 2 likely virtual bridges (Docker, libvirt, Podman defaults).
fn host_tier(ip: IpAddr) -> usize {
    match ip {
        IpAddr::V4(v4) => {
            let [a, b, c, _] = v4.octets();
            if (a == 172 && b == 17) || (a == 192 && b == 168 && c == 122) || (a == 10 && b == 88) {
                2
            } else {
                0
            }
        }
        IpAddr::V6(v6) => {
            let [g0, g1, g2, ..] = v6.segments();
            if (g0, g1, g2) == (0xfd7a, 0x115c, 0xa1e0) {
                0
            } else {
                1
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Type {
    Host,
    Srflx,
    Relay,
}

struct Candidate {
    index: usize,
    line: String,
    typ: Type,
    priority: u64,
    ip: IpAddr,
}

fn parse_candidate(raw: &str, index: usize, reach: Reach) -> Option<Candidate> {
    // a=candidate:<foundation> <component> <transport> <priority> <address> <port> typ <type>
    //   [raddr <address> rport <port>] [extensions…]
    let fields: Vec<&str> = raw.strip_prefix("a=candidate:")?.split(' ').collect();
    let [
        foundation,
        component,
        transport,
        priority,
        host,
        port,
        typ,
        kind,
        rest @ ..,
    ] = &fields[..]
    else {
        return None;
    };
    let typ_of = match *kind {
        "host" => Type::Host,
        "srflx" => Type::Srflx,
        "relay" => Type::Relay,
        _ => return None,
    };
    if *component != "1" || !transport.eq_ignore_ascii_case("udp") || *typ != "typ" {
        return None;
    }
    let ip = parse_ip(host)?;
    if !reach.allows(ip) {
        return None;
    }
    let related = match rest {
        ["raddr", addr, "rport", rport, ..] => format!(" raddr {addr} rport {rport}"),
        _ => String::new(),
    };
    Some(Candidate {
        index,
        line: format!(
            "a=candidate:{foundation} 1 {transport} {priority} {host} {port} typ {kind}{related}"
        ),
        typ: typ_of,
        priority: priority.parse().unwrap_or(0),
        ip,
    })
}

/// Takes one from each list in turn, so no one address family crowds out the others.
fn interleave(lists: [Vec<&Candidate>; 2]) -> Vec<&Candidate> {
    let longest = lists.iter().map(Vec::len).max().unwrap_or(0);
    (0..longest)
        .flat_map(|round| lists.iter().filter_map(move |l| l.get(round).copied()))
        .collect()
}

/// Loopback first, srflx, relay, then hosts by tier (each across families), extra IPv6 addresses
/// of a /64 last.
fn ranked(candidates: &[Candidate]) -> Vec<&Candidate> {
    let mut sorted: Vec<&Candidate> = candidates.iter().collect();
    sorted.sort_by_key(|c| std::cmp::Reverse(c.priority));
    let mut prefixes = HashSet::new();
    let mut tiers: [Vec<&Candidate>; 4] = Default::default();
    let mut out: Vec<&Candidate> = Vec::new();
    for c in sorted.iter().filter(|c| c.typ == Type::Host) {
        if c.ip.is_loopback() {
            out.push(c);
            continue;
        }
        let extra = match c.ip {
            IpAddr::V6(v6) => !prefixes.insert(v6.segments()[..4].to_vec()),
            IpAddr::V4(_) => false,
        };
        tiers[if extra { 3 } else { host_tier(c.ip) }].push(c);
    }
    out.extend(sorted.iter().filter(|c| c.typ == Type::Srflx));
    out.extend(sorted.iter().filter(|c| c.typ == Type::Relay));
    for tier in tiers {
        let (v4, v6) = tier.into_iter().partition(|c| c.ip.is_ipv4());
        out.extend(interleave([v4, v6]));
    }
    out
}

/// What `text` adds to a JSON payload as part of a string: escapes count (`\r\n` is 4 bytes).
pub fn json_bytes(text: &str) -> usize {
    serde_json::to_string(text).map_or(usize::MAX, |s| s.len() - 2)
}

/// Keeps UDP, component-1 host, srflx and relay candidates at addresses `reach` allows (one per
/// address and port), trimmed of attributes peers don't need, as many as `limit` allows in rank
/// order. Lines keep their SDP positions.
pub fn filter(sdp: &str, limit: Limit, reach: Reach) -> String {
    let newline = if sdp.contains("\r\n") { "\r\n" } else { "\n" };
    let lines: Vec<&str> = sdp
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    let mut seen = HashSet::new();
    let mut candidates = Vec::new();
    for (index, line) in lines.iter().enumerate() {
        if !line.starts_with("a=candidate:") {
            continue;
        }
        let Some(c) = parse_candidate(line, index, reach) else {
            continue;
        };
        // Another line with the same address and port adds nothing.
        let port = line.split(' ').nth(5).unwrap_or_default();
        if seen.insert((c.ip, port.to_owned())) {
            candidates.push(c);
        }
    }
    let mut kept = HashSet::new();
    match limit {
        Limit::Count(n) => kept.extend(ranked(&candidates).iter().take(n).map(|c| c.index)),
        Limit::Bytes(budget) => {
            let rest: Vec<&str> = lines
                .iter()
                .copied()
                .filter(|l| !l.starts_with("a=candidate:"))
                .collect();
            let mut left = budget.saturating_sub(json_bytes(&rest.join(newline)));
            for c in ranked(&candidates) {
                let cost = json_bytes(&format!("{}{newline}", c.line));
                if cost <= left {
                    left -= cost;
                    kept.insert(c.index);
                }
            }
        }
    }
    let by_index: std::collections::HashMap<usize, &str> = candidates
        .iter()
        .filter(|c| kept.contains(&c.index))
        .map(|c| (c.index, c.line.as_str()))
        .collect();
    lines
        .iter()
        .enumerate()
        .filter_map(|(i, line)| {
            if line.starts_with("a=candidate:") {
                by_index.get(&i).copied()
            } else {
                Some(*line)
            }
        })
        .collect::<Vec<_>>()
        .join(newline)
}

#[cfg(test)]
mod tests {
    //! Cases mirrored from `packages/shared/src/rtc/sdp.test.ts`.
    use super::*;

    fn host(address: &str, index: usize, component: u8) -> String {
        format!(
            "a=candidate:{} {component} udp 2130706431 {address} {} typ host ufrag FlCoTVqoOpVGdydz generation 0",
            709151866 + index,
            50000 + index
        )
    }

    fn srflx(address: &str, index: usize) -> String {
        format!(
            "a=candidate:{} 1 udp 1694498815 {address} {} typ srflx raddr 0.0.0.0 rport {} ufrag FlCoTVqoOpVGdydz generation 0",
            1694498815 + index,
            60000 + index,
            50000 + index
        )
    }

    fn sdp(candidates: &[String]) -> String {
        let mut lines: Vec<String> = [
            "v=0",
            "o=- 7411898133406114262 1797366681 IN IP4 0.0.0.0",
            "s=-",
            "t=0 0",
            "a=fingerprint:sha-256 28:C7:83:30:B6:8C:33:64:06:BD:29:4D:F9:B2:CC:DD:01:9B:EB:B7:C1:FC:87:A9:33:FF:EF:EA:B3:32:60:05",
            "a=group:BUNDLE 0",
            "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
            "c=IN IP4 0.0.0.0",
            "a=setup:actpass",
            "a=mid:0",
            "a=sctp-port:5000",
            "a=max-message-size:262144",
            "a=ice-ufrag:FlCoTVqoOpVGdydz",
            "a=ice-pwd:owuoLVZmdHUuYDnMDkKPZvHbPjHCpSqn",
        ]
        .map(String::from)
        .to_vec();
        lines.extend_from_slice(candidates);
        lines.push("a=end-of-candidates".into());
        lines.push(String::new());
        lines.join("\r\n")
    }

    fn host_sdp(addresses: &[&str]) -> String {
        sdp(&addresses
            .iter()
            .enumerate()
            .flat_map(|(i, a)| [host(a, i, 1), host(a, i, 2)])
            .collect::<Vec<_>>())
    }

    fn addresses(sdp: &str) -> Vec<String> {
        sdp.split("\r\n")
            .filter(|l| l.starts_with("a=candidate:"))
            .map(|l| l.split(' ').nth(4).unwrap().to_owned())
            .collect()
    }

    #[test]
    fn keeps_reachable_component_1_candidates_trimmed() {
        let kept = [
            "192.168.68.66",
            "100.126.249.75",
            "fd0b:7ca8:ae6f:9c2e:db53:5b20:d806:2cd0",
            "fd7a:115c:a1e0::a239:f94b",
            "2001:db8::1",
            "203.0.113.7",
        ];
        let dropped = [
            "127.0.0.1",
            "::1",
            "169.254.10.2",
            "fe80::1c2b:3aff:fe4d:5e6f",
            "::ffff:127.0.0.1",
            "::ffff:7f00:1",
            "0:0:0:0:0:ffff:a9fe:1",
            "0.0.0.0",
            "::",
            "224.0.0.251",
            "ff02::fb",
            "255.255.255.255",
            "010.0.0.1",
            "0x7f000001",
            "2130706433",
            "1::2::3",
            "::ffff:010.0.0.1",
            // No mDNS in phase 6: str0m can't resolve a name.
            "5325d5b9-5700-4e71-a3e0-cded0dfdf3bb.local",
        ];
        let mut all: Vec<&str> = dropped[..3].to_vec();
        all.extend(kept);
        all.extend(&dropped[3..]);
        let filtered = filter(&host_sdp(&all), Limit::Count(100), Reach::Remote);
        assert_eq!(addresses(&filtered), kept);
        let lines: Vec<&str> = filtered
            .split("\r\n")
            .filter(|l| l.starts_with("a=candidate:"))
            .collect();
        assert!(
            lines
                .iter()
                .all(|l| l.split(' ').nth(1) == Some("1") && l.ends_with(" typ host"))
        );
        assert!(filtered.contains("a=ice-pwd:owuoLVZmdHUuYDnMDkKPZvHbPjHCpSqn\r\na=candidate:"));
        assert!(filtered.ends_with(" typ host\r\na=end-of-candidates\r\n"));
    }

    #[test]
    fn local_sessions_keep_only_loopback() {
        let s = host_sdp(&[
            "192.168.68.66",
            "127.0.0.1",
            "169.254.10.2",
            "::1",
            "::ffff:127.0.0.1",
        ]);
        assert_eq!(
            addresses(&filter(&s, Limit::Count(100), Reach::Remote)),
            ["192.168.68.66"]
        );
        assert_eq!(
            addresses(&filter(&s, Limit::Count(2), Reach::Local)),
            ["127.0.0.1", "::1"]
        );
        assert_eq!(
            addresses(&filter(&s, Limit::Count(100), Reach::Local)),
            ["127.0.0.1", "::1", "::ffff:127.0.0.1"]
        );
    }

    #[test]
    fn reach_of_sources() {
        for ip in ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1"] {
            let ip: IpAddr = ip.parse().unwrap();
            assert!(Reach::Local.allows(ip) && !Reach::Remote.allows(ip), "{ip}");
        }
        for ip in [
            "192.168.1.2",
            "100.64.0.1",
            "2001:db8::1",
            "::ffff:10.0.0.1",
        ] {
            let ip: IpAddr = ip.parse().unwrap();
            assert!(!Reach::Local.allows(ip) && Reach::Remote.allows(ip), "{ip}");
        }
    }

    #[test]
    fn ranks_srflx_first_then_hosts_by_reach_bridges_and_extra_ipv6_last() {
        let s = sdp(&[
            host("2001:db8:1::10", 0, 1),
            host("2001:db8:1::11", 1, 1),
            host("172.17.0.1", 2, 1),
            host("192.168.1.20", 3, 1),
            host("192.168.1.20", 3, 1),
            host("2001:db8:2::20", 4, 1),
            host("100.101.102.103", 5, 1),
            "a=candidate:9 1 tcp 1518280447 192.168.1.30 9 typ host tcptype passive".into(),
            srflx("203.0.113.1", 6),
            srflx("::ffff:e000:1", 7),
            host("fd7a:115c:a1e0::1", 8, 1),
        ]);
        assert_eq!(
            addresses(&filter(&s, Limit::Count(100), Reach::Remote)),
            [
                "2001:db8:1::10",
                "2001:db8:1::11",
                "172.17.0.1",
                "192.168.1.20",
                "2001:db8:2::20",
                "100.101.102.103",
                "203.0.113.1",
                "fd7a:115c:a1e0::1",
            ]
        );
        assert_eq!(
            addresses(&filter(&s, Limit::Count(4), Reach::Remote)),
            [
                "192.168.1.20",
                "100.101.102.103",
                "203.0.113.1",
                "fd7a:115c:a1e0::1"
            ]
        );
        assert_eq!(
            addresses(&filter(&s, Limit::Count(6), Reach::Remote)),
            [
                "2001:db8:1::10",
                "192.168.1.20",
                "2001:db8:2::20",
                "100.101.102.103",
                "203.0.113.1",
                "fd7a:115c:a1e0::1",
            ]
        );
    }

    #[test]
    fn fits_a_byte_budget_keeping_srflx() {
        let ipv6 = |i: usize| format!("2001:0db8:85a3:{i:04x}:8a2e:0370:7334:abcd");
        let mut c: Vec<String> = (0..40).map(|i| host(&ipv6(i), i, 1)).collect();
        c.push(srflx(&ipv6(99), 99));
        let s = sdp(&c);
        let rest = filter(&s, Limit::Count(0), Reach::Remote);
        let budget = json_bytes(&rest) + 600;
        let fitted = filter(&s, Limit::Bytes(budget), Reach::Remote);
        assert!(json_bytes(&fitted) <= budget);
        let kept = addresses(&fitted);
        assert!(kept.contains(&ipv6(99)));
        assert!(kept.len() > 1 && kept.len() < 41);
    }

    #[test]
    fn caps_offers_at_twelve() {
        let addrs: Vec<String> = (0..30).map(|i| format!("10.0.{i}.1")).collect();
        let refs: Vec<&str> = addrs.iter().map(String::as_str).collect();
        let kept = addresses(&filter(
            &host_sdp(&refs),
            Limit::Count(MAX_REMOTE_CANDIDATES),
            Reach::Remote,
        ));
        assert_eq!(kept.len(), MAX_REMOTE_CANDIDATES);
    }
}
