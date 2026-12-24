//! Types the ends of the selected candidate pair. str0m's stats carry only addresses, and the local
//! one is always a socket's (base) address, so the type comes from what we gathered and what the
//! answer listed. The shared TS `rtcPathOf` turns the result into "direct" or "via NAT traversal".

use std::borrow::Cow;
use std::net::{IpAddr, SocketAddr};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum CandidateType {
    Host = 1,
    Srflx = 2,
    Prflx = 3,
    Relay = 4,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PathEnd {
    pub kind: CandidateType,
    pub addr: SocketAddr,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SelectedPath {
    pub local: PathEnd,
    pub remote: PathEnd,
}

/// RFC 1918, ULA, CGNAT 100.64/10, loopback and link-local: addresses a NAT mapping isn't used for.
pub(crate) fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let o = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || (o[0] == 100 && (o[1] & 0xC0) == 64)
        }
        IpAddr::V6(v6) => {
            let s = v6.segments();
            v6.is_loopback() || (s[0] & 0xFE00) == 0xFC00 || (s[0] & 0xFFC0) == 0xFE80
        }
    }
}

/// `mappings`: every (mapped, base) a STUN server reported. `remote_candidates`: the answer's.
/// A private base talking to a public remote goes through a NAT whether or not STUN saw the mapping
/// (STUN off, unanswered or late), as a browser would show it with a prflx candidate; only a
/// mapping equal to the base says otherwise.
pub(crate) fn type_pair(
    local: SocketAddr,
    remote: SocketAddr,
    mappings: &[(SocketAddr, SocketAddr)],
    remote_candidates: &[(SocketAddr, CandidateType)],
) -> SelectedPath {
    let mut seen = mappings
        .iter()
        .filter(|&&(_, base)| base == local)
        .peekable();
    let natted = if seen.peek().is_some() {
        seen.any(|&(mapped, base)| mapped != base)
    } else {
        is_private(local.ip())
    };
    let local_kind = if natted && !is_private(remote.ip()) {
        CandidateType::Srflx
    } else {
        CandidateType::Host
    };
    let remote_kind = remote_candidates
        .iter()
        .find(|&&(addr, _)| addr == remote)
        .map_or(CandidateType::Prflx, |&(_, kind)| kind);
    SelectedPath {
        local: PathEnd {
            kind: local_kind,
            addr: local,
        },
        remote: PathEnd {
            kind: remote_kind,
            addr: remote,
        },
    }
}

/// The `a=candidate` lines of an SDP (UDP only): address and type.
pub(crate) fn sdp_candidates(sdp: &str) -> Vec<(SocketAddr, CandidateType)> {
    sdp.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line
                .trim_end()
                .strip_prefix("a=candidate:")?
                .split(' ')
                .collect();
            // foundation component transport priority address port "typ" type ...
            if fields.len() < 8 || !fields[2].eq_ignore_ascii_case("udp") || fields[6] != "typ" {
                return None;
            }
            let ip: IpAddr = fields[4].parse().ok()?;
            let port: u16 = fields[5].parse().ok()?;
            let kind = match fields[7] {
                "host" => CandidateType::Host,
                "srflx" => CandidateType::Srflx,
                "prflx" => CandidateType::Prflx,
                "relay" => CandidateType::Relay,
                _ => return None,
            };
            Some((SocketAddr::new(ip, port), kind))
        })
        .collect()
}

/// The SDP with each `a=candidate` line cut to what str0m needs: `raddr`/`rport` and `tcptype`
/// kept, every other extension dropped, like the shared TS candidate filter. str0m 0.26 parses
/// extensions only in one fixed order and silently ignores a line it can't parse, and Pion writes
/// `ufrag` before `generation`, so an untrimmed Pion answer would leave str0m no candidates.
pub(crate) fn normalize_candidates(sdp: &str) -> String {
    sdp.split_inclusive('\n')
        .map(|line| {
            let body = line.trim_end_matches(['\r', '\n']);
            let Some(rest) = body.strip_prefix("a=candidate:") else {
                return Cow::Borrowed(line);
            };
            let fields: Vec<&str> = rest.split(' ').collect();
            if fields.len() < 8 || fields[6] != "typ" {
                return Cow::Borrowed(line);
            }
            let mut out = format!("a=candidate:{}", fields[..8].join(" "));
            let ext = |key: &str| {
                let (pairs, _) = fields[8..].as_chunks::<2>();
                pairs.iter().find(|[k, _]| *k == key).map(|[_, v]| *v)
            };
            if let (Some(raddr), Some(rport)) = (ext("raddr"), ext("rport")) {
                out.push_str(&format!(" raddr {raddr} rport {rport}"));
            }
            if let Some(tcptype) = ext("tcptype") {
                out.push_str(&format!(" tcptype {tcptype}"));
            }
            out.push_str(&line[body.len()..]);
            Cow::Owned(out)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use CandidateType::*;

    fn sa(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    fn kinds(p: SelectedPath) -> (CandidateType, CandidateType) {
        (p.local.kind, p.remote.kind)
    }

    #[test]
    fn local_is_srflx_only_through_a_nat_to_a_public_remote() {
        let base = sa("192.168.1.5:5000");
        let other = sa("10.0.0.3:5001");
        let mappings = [(sa("203.0.113.7:41000"), base), (other, other)];
        let public = sa("198.51.100.9:7000");
        let answer = [(public, Host)];
        // The srflx's base, to a public remote: through the NAT.
        assert_eq!(
            kinds(type_pair(base, public, &mappings, &answer)),
            (Srflx, Host)
        );
        // Mapped == base: no NAT.
        assert_eq!(
            kinds(type_pair(other, public, &mappings, &answer)),
            (Host, Host)
        );
        // A private base without a mapping (STUN off or late) still goes through a NAT.
        for mappings in [&mappings[..], &[]] {
            assert_eq!(
                kinds(type_pair(sa("192.168.1.6:5000"), public, mappings, &answer)),
                (Srflx, Host)
            );
        }
        // A public base without a NAT: direct, unless the remote is the one behind a NAT.
        let ours = sa("198.51.100.2:5000");
        assert_eq!(kinds(type_pair(ours, public, &[], &answer)), (Host, Host));
        assert_eq!(
            kinds(type_pair(ours, sa("203.0.113.8:9000"), &[], &answer)),
            (Host, Prflx)
        );
        // Private remotes are reached without the mapping: same LAN, CGNAT/Tailscale, ULA, loopback.
        for remote in [
            "192.168.1.20:7000",
            "10.1.2.3:7000",
            "172.16.0.1:7000",
            "100.101.102.103:7000",
            "[fd7a:115c:a1e0::1]:7000",
            "127.0.0.1:7000",
            "[fe80::1]:7000",
        ] {
            let remote = sa(remote);
            assert_eq!(
                kinds(type_pair(base, remote, &mappings, &[(remote, Host)])),
                (Host, Host),
                "{remote}"
            );
        }
        // 100.128/9 is outside CGNAT's /10.
        assert!(!is_private("100.128.0.1".parse().unwrap()));
        assert!(!is_private("2001:db8::1".parse().unwrap()));
    }

    #[test]
    fn remote_type_comes_from_the_answer_else_prflx() {
        let local = sa("10.0.0.2:5000");
        let srflx = sa("198.51.100.9:7000");
        let answer = [(sa("10.9.9.9:7000"), Host), (srflx, Srflx)];
        assert_eq!(type_pair(local, srflx, &[], &answer).remote.kind, Srflx);
        assert_eq!(
            type_pair(local, sa("198.51.100.9:7001"), &[], &answer)
                .remote
                .kind,
            Prflx
        );
    }

    #[test]
    fn reads_answer_candidates() {
        let sdp = "v=0\r\n\
            a=candidate:1 1 udp 2130706431 10.0.0.9 5000 typ host\r\n\
            a=candidate:2 1 UDP 1694498815 203.0.113.9 6000 typ srflx raddr 10.0.0.9 rport 5000\r\n\
            a=candidate:3 1 tcp 1 10.0.0.9 9 typ host tcptype active\r\n\
            a=candidate:4 1 udp 1 2001:db8::9 7000 typ relay raddr 0.0.0.0 rport 0\r\n\
            a=candidate:5 1 udp 1 host.local 7000 typ host\r\n\
            a=candidate:6 1 udp 1 10.0.0.9 x typ host\r\n";
        assert_eq!(
            sdp_candidates(sdp),
            vec![
                (sa("10.0.0.9:5000"), Host),
                (sa("203.0.113.9:6000"), Srflx),
                (sa("[2001:db8::9]:7000"), Relay),
            ]
        );
    }

    #[test]
    fn normalizes_extensions_in_any_order_to_what_str0m_parses() {
        let sdp = "v=0\r\n\
            a=candidate:1 1 udp 2130706431 10.0.0.9 5000 typ host ufrag abc generation 0\r\n\
            a=candidate:2 1 udp 1694498815 203.0.113.9 6000 typ srflx network-cost 10 raddr 10.0.0.9 rport 5000 generation 0\r\n\
            a=candidate:3 1 tcp 1 10.0.0.9 9 typ host generation 0 tcptype active\r\n\
            a=candidate:4 1 udp 1 10.0.0.9 5001 typ host\n\
            a=candidate:bad\r\n\
            a=ice-ufrag:abc\r\n";
        assert_eq!(
            normalize_candidates(sdp),
            "v=0\r\n\
            a=candidate:1 1 udp 2130706431 10.0.0.9 5000 typ host\r\n\
            a=candidate:2 1 udp 1694498815 203.0.113.9 6000 typ srflx raddr 10.0.0.9 rport 5000\r\n\
            a=candidate:3 1 tcp 1 10.0.0.9 9 typ host tcptype active\r\n\
            a=candidate:4 1 udp 1 10.0.0.9 5001 typ host\n\
            a=candidate:bad\r\n\
            a=ice-ufrag:abc\r\n"
        );
    }
}
