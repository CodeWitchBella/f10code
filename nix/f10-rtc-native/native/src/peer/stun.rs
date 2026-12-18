//! A small STUN Binding client (RFC 8489, no auth/fingerprint) for server-reflexive candidates.
//! The reactor owns it: it sends requests on the host sockets, picks our responses out of the
//! datagrams before str0m sees them, and reports each new mapping.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::time::{Duration, Instant};

use aws_lc_rs::rand::{SecureRandom, SystemRandom};

const MAGIC_COOKIE: u32 = 0x2112_A442;
const BINDING_REQUEST: u16 = 0x0001;
const BINDING_SUCCESS: u16 = 0x0101;
const BINDING_ERROR: u16 = 0x0111;
const ATTR_MAPPED_ADDRESS: u16 = 0x0001;
const ATTR_XOR_MAPPED_ADDRESS: u16 = 0x0020;
const HEADER: usize = 20;

/// The STUN server's port when the URL names none.
const DEFAULT_PORT: u16 = 3478;
/// Retransmits after the first request, measured from it.
const RETRANSMITS: [Duration; 2] = [Duration::from_millis(500), Duration::from_millis(1000)];
/// Gathering gives up on STUN this long after it starts; the shared TS offer timing waits as long.
pub(crate) const GATHER_DEADLINE: Duration = Duration::from_millis(1500);

/// `stun:host[:port]` (already validated by the shared TS `isRtcStunUrl`; checked again here).
pub(crate) fn parse_url(url: &str) -> Option<(String, u16)> {
    let rest = url.strip_prefix("stun:")?;
    if rest.is_empty() || rest.contains(['/', '?', '#', '@']) {
        return None;
    }
    let (host, port) = if let Some(v6) = rest.strip_prefix('[') {
        let (host, tail) = v6.split_once(']')?;
        host.parse::<Ipv6Addr>().ok()?;
        let port = match tail {
            "" => DEFAULT_PORT,
            t => t.strip_prefix(':')?.parse().ok()?,
        };
        (host, port)
    } else {
        match rest.split_once(':') {
            Some((host, port)) => (host, port.parse().ok()?),
            None => (rest, DEFAULT_PORT),
        }
    };
    if host.is_empty() || port == 0 {
        return None;
    }
    Some((host.to_owned(), port))
}

pub(crate) type TxnId = [u8; 12];

pub(crate) fn request(id: &TxnId) -> [u8; HEADER] {
    let mut out = [0u8; HEADER];
    out[0..2].copy_from_slice(&BINDING_REQUEST.to_be_bytes());
    out[4..8].copy_from_slice(&MAGIC_COOKIE.to_be_bytes());
    out[8..].copy_from_slice(id);
    out
}

/// The transaction id of a datagram shaped like a STUN message (first two bits 0, our cookie).
pub(crate) fn txn_of(buf: &[u8]) -> Option<TxnId> {
    if buf.len() < HEADER || buf[0] & 0xC0 != 0 || buf[4..8] != MAGIC_COOKIE.to_be_bytes() {
        return None;
    }
    buf[8..HEADER].try_into().ok()
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Response {
    Mapped(SocketAddr),
    /// An error response: this server won't tell us.
    Refused,
    /// Not a well-formed Binding response; ignored.
    Malformed,
}

/// Parses a Binding response. The first XOR-MAPPED-ADDRESS wins over MAPPED-ADDRESS.
pub(crate) fn parse_response(buf: &[u8]) -> Response {
    let Some(id) = txn_of(buf) else {
        return Response::Malformed;
    };
    let kind = u16::from_be_bytes([buf[0], buf[1]]);
    let len = u16::from_be_bytes([buf[2], buf[3]]) as usize;
    if !len.is_multiple_of(4) || HEADER + len != buf.len() {
        return Response::Malformed;
    }
    match kind {
        BINDING_SUCCESS => {}
        BINDING_ERROR => return Response::Refused,
        _ => return Response::Malformed,
    }
    let mut attrs = &buf[HEADER..HEADER + len];
    let mut mapped = None;
    let mut xor_mapped = None;
    while !attrs.is_empty() {
        if attrs.len() < 4 {
            return Response::Malformed;
        }
        let t = u16::from_be_bytes([attrs[0], attrs[1]]);
        let l = u16::from_be_bytes([attrs[2], attrs[3]]) as usize;
        let padded = (l + 3) & !3;
        if attrs.len() < 4 + padded {
            return Response::Malformed;
        }
        let value = &attrs[4..4 + l];
        match t {
            ATTR_XOR_MAPPED_ADDRESS => match address(value, Some(&id)) {
                Some(a) => {
                    xor_mapped.get_or_insert(a);
                }
                None => return Response::Malformed,
            },
            ATTR_MAPPED_ADDRESS => match address(value, None) {
                Some(a) => {
                    mapped.get_or_insert(a);
                }
                None => return Response::Malformed,
            },
            _ => {}
        }
        attrs = &attrs[4 + padded..];
    }
    match xor_mapped.or(mapped) {
        Some(a) => Response::Mapped(a),
        None => Response::Malformed,
    }
}

/// An address a NAT can map us to: unicast, not loopback or link-local, with a port.
fn is_mappable(addr: SocketAddr) -> bool {
    if addr.port() == 0 {
        return false;
    }
    match addr.ip() {
        IpAddr::V4(v4) => {
            !(v4.octets()[0] == 0
                || v4.is_loopback()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_link_local())
        }
        IpAddr::V6(v6) => {
            !(v6.is_unspecified()
                || v6.is_loopback()
                || v6.is_multicast()
                || (v6.segments()[0] & 0xFFC0) == 0xFE80)
        }
    }
}

/// A (XOR-)MAPPED-ADDRESS value; `xor` carries the transaction id for the XOR form.
fn address(value: &[u8], xor: Option<&TxnId>) -> Option<SocketAddr> {
    if value.len() < 4 || value[0] != 0 {
        return None;
    }
    let cookie = MAGIC_COOKIE.to_be_bytes();
    let mut port = u16::from_be_bytes([value[2], value[3]]);
    if xor.is_some() {
        port ^= (MAGIC_COOKIE >> 16) as u16;
    }
    let ip = match (value[1], value.len()) {
        (1, 8) => {
            let mut b: [u8; 4] = value[4..8].try_into().ok()?;
            if xor.is_some() {
                b.iter_mut().zip(cookie).for_each(|(x, k)| *x ^= k);
            }
            IpAddr::V4(Ipv4Addr::from(b))
        }
        (2, 20) => {
            let mut b: [u8; 16] = value[4..20].try_into().ok()?;
            if let Some(id) = xor {
                let key = cookie.iter().chain(id.iter());
                b.iter_mut().zip(key).for_each(|(x, k)| *x ^= k);
            }
            IpAddr::V6(Ipv6Addr::from(b))
        }
        _ => return None,
    };
    Some(SocketAddr::new(ip, port))
}

struct Txn {
    id: TxnId,
    /// Index of the host socket it is sent on.
    socket: usize,
    base: SocketAddr,
    server: SocketAddr,
    first: Instant,
    /// Retransmits sent so far.
    retransmits: usize,
}

/// A request the reactor must put on the wire.
pub(crate) struct Send {
    pub(crate) socket: usize,
    pub(crate) server: SocketAddr,
    pub(crate) bytes: [u8; HEADER],
}

/// What a datagram turned out to be.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Demux {
    /// Not ours: hand it to str0m.
    NotOurs,
    /// Ours, and nothing new came of it.
    Consumed,
    /// Ours: a new mapping for `base`, distinct from every earlier one and from the base.
    Srflx {
        mapped: SocketAddr,
        base: SocketAddr,
    },
}

/// The client for one gathering run.
pub(crate) struct StunClient {
    rng: SystemRandom,
    deadline: Instant,
    /// None while the server name is resolving (or without STUN).
    txns: Vec<Txn>,
    resolving: bool,
    /// Every mapping a valid response reported, also those equal to their base (path typing
    /// needs them; `Demux::Srflx` only reports new distinct ones).
    pub(crate) mappings: Vec<(SocketAddr, SocketAddr)>,
    complete: bool,
}

impl StunClient {
    /// `resolving`: a server name lookup is underway; without one the client is complete at once.
    pub(crate) fn new(now: Instant, resolving: bool) -> StunClient {
        StunClient {
            rng: SystemRandom::new(),
            deadline: now + GATHER_DEADLINE,
            txns: Vec::new(),
            resolving,
            mappings: Vec::new(),
            complete: !resolving,
        }
    }

    /// The server's addresses (empty if it didn't resolve). Starts one transaction per host socket
    /// whose family the server has (its first address of that family). Late results are ignored.
    pub(crate) fn resolved(
        &mut self,
        now: Instant,
        servers: &[SocketAddr],
        bases: &[SocketAddr],
    ) -> Vec<Send> {
        if !self.resolving || self.complete {
            return Vec::new();
        }
        self.resolving = false;
        let mut sends = Vec::new();
        if now < self.deadline {
            for (socket, &base) in bases.iter().enumerate() {
                let Some(&server) = servers.iter().find(|s| s.is_ipv4() == base.is_ipv4()) else {
                    continue;
                };
                let mut id = [0u8; 12];
                if self.rng.fill(&mut id).is_err() {
                    continue;
                }
                sends.push(Send {
                    socket,
                    server,
                    bytes: request(&id),
                });
                self.txns.push(Txn {
                    id,
                    socket,
                    base,
                    server,
                    first: now,
                    retransmits: 0,
                });
            }
        }
        self.check_complete(now);
        sends
    }

    /// Classifies a datagram received on `socket` from `source`.
    pub(crate) fn demux(
        &mut self,
        now: Instant,
        socket: usize,
        source: SocketAddr,
        buf: &[u8],
    ) -> Demux {
        let Some(id) = txn_of(buf) else {
            return Demux::NotOurs;
        };
        let Some(i) = self.txns.iter().position(|t| t.id == id) else {
            return Demux::NotOurs;
        };
        let txn = &self.txns[i];
        // A forged response from anyone but the server, or on another socket, is dropped; the
        // transaction keeps waiting for the real one.
        if txn.socket != socket || txn.server != source {
            return Demux::Consumed;
        }
        let base = txn.base;
        let out = match parse_response(buf) {
            Response::Malformed => return Demux::Consumed,
            Response::Refused => Demux::Consumed,
            Response::Mapped(mapped)
                if mapped.is_ipv4() != base.is_ipv4() || !is_mappable(mapped) =>
            {
                Demux::Consumed
            }
            Response::Mapped(mapped) => {
                let new = mapped != base && !self.mappings.iter().any(|&(m, _)| m == mapped);
                self.mappings.push((mapped, base));
                if new {
                    Demux::Srflx { mapped, base }
                } else {
                    Demux::Consumed
                }
            }
        };
        self.txns.remove(i);
        self.check_complete(now);
        out
    }

    /// Retransmits that are due; gives up at the deadline.
    pub(crate) fn tick(&mut self, now: Instant) -> Vec<Send> {
        if self.complete {
            return Vec::new();
        }
        let mut sends = Vec::new();
        for txn in &mut self.txns {
            if let Some(&at) = RETRANSMITS.get(txn.retransmits)
                && now >= txn.first + at
            {
                txn.retransmits += 1;
                sends.push(Send {
                    socket: txn.socket,
                    server: txn.server,
                    bytes: request(&txn.id),
                });
            }
        }
        self.check_complete(now);
        sends
    }

    /// When the reactor must next call `tick`.
    pub(crate) fn next_wake(&self) -> Option<Instant> {
        if self.complete {
            return None;
        }
        let retransmit = self
            .txns
            .iter()
            .filter_map(|t| RETRANSMITS.get(t.retransmits).map(|&at| t.first + at))
            .min();
        Some(retransmit.map_or(self.deadline, |r| r.min(self.deadline)))
    }

    /// Becomes complete once; reports whether this call made it so.
    fn check_complete(&mut self, now: Instant) -> bool {
        if self.complete {
            return false;
        }
        if now >= self.deadline || (!self.resolving && self.txns.is_empty()) {
            self.complete = true;
            self.txns.clear();
            self.resolving = false;
            return true;
        }
        false
    }

    pub(crate) fn is_complete(&self) -> bool {
        self.complete
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn success(id: &TxnId, mapped: SocketAddr, xor: bool) -> Vec<u8> {
        let mut value = vec![0u8];
        let mut port = mapped.port();
        if xor {
            port ^= (MAGIC_COOKIE >> 16) as u16;
        }
        let mut ip = match mapped.ip() {
            IpAddr::V4(v4) => {
                value.push(1);
                v4.octets().to_vec()
            }
            IpAddr::V6(v6) => {
                value.push(2);
                v6.octets().to_vec()
            }
        };
        if xor {
            let key: Vec<u8> = MAGIC_COOKIE.to_be_bytes().into_iter().chain(*id).collect();
            ip.iter_mut().zip(key).for_each(|(x, k)| *x ^= k);
        }
        value.extend(port.to_be_bytes());
        value.extend(ip);
        let attr = if xor {
            ATTR_XOR_MAPPED_ADDRESS
        } else {
            ATTR_MAPPED_ADDRESS
        };
        message(BINDING_SUCCESS, id, &[(attr, value)])
    }

    pub(crate) fn message(kind: u16, id: &TxnId, attrs: &[(u16, Vec<u8>)]) -> Vec<u8> {
        let mut body = Vec::new();
        for (t, v) in attrs {
            body.extend(t.to_be_bytes());
            body.extend((v.len() as u16).to_be_bytes());
            body.extend(v);
            body.resize((body.len() + 3) & !3, 0);
        }
        let mut out = Vec::new();
        out.extend(kind.to_be_bytes());
        out.extend((body.len() as u16).to_be_bytes());
        out.extend(MAGIC_COOKIE.to_be_bytes());
        out.extend(id);
        out.extend(body);
        out
    }

    fn sa(s: &str) -> SocketAddr {
        s.parse().unwrap()
    }

    #[test]
    fn parses_urls() {
        assert_eq!(
            parse_url("stun:a.example"),
            Some(("a.example".into(), 3478))
        );
        assert_eq!(
            parse_url("stun:stun.f10code.app:443"),
            Some(("stun.f10code.app".into(), 443))
        );
        assert_eq!(parse_url("stun:[::1]:9"), Some(("::1".into(), 9)));
        assert_eq!(parse_url("stun:[::1]"), Some(("::1".into(), 3478)));
        for bad in [
            "turn:a:1",
            "stun:",
            "stun::1",
            "stun:a:0",
            "stun:a:x",
            "stun:a/b",
            "stun:u@a",
            "stun:[nope]",
            "stun:[::1]x",
        ] {
            assert_eq!(parse_url(bad), None, "{bad}");
        }
    }

    #[test]
    fn round_trips_both_address_forms_and_families() {
        let id = [7u8; 12];
        for mapped in [sa("203.0.113.9:40000"), sa("[2001:db8::5]:1234")] {
            for xor in [true, false] {
                assert_eq!(
                    parse_response(&success(&id, mapped, xor)),
                    Response::Mapped(mapped)
                );
            }
        }
    }

    #[test]
    fn prefers_xor_mapped_and_rejects_malformed() {
        let id = [1u8; 12];
        let xor = success(&id, sa("198.51.100.1:5"), true);
        let plain_value = success(&id, sa("192.0.2.1:6"), false)[24..].to_vec();
        let xor_value = xor[24..].to_vec();
        let both = message(
            BINDING_SUCCESS,
            &id,
            &[
                (ATTR_MAPPED_ADDRESS, plain_value),
                (ATTR_XOR_MAPPED_ADDRESS, xor_value),
            ],
        );
        assert_eq!(
            parse_response(&both),
            Response::Mapped(sa("198.51.100.1:5"))
        );
        // A second XOR-MAPPED-ADDRESS doesn't override the first.
        let second = success(&id, sa("203.0.113.66:7"), true)[24..].to_vec();
        let two = message(
            BINDING_SUCCESS,
            &id,
            &[
                (ATTR_XOR_MAPPED_ADDRESS, xor[24..].to_vec()),
                (ATTR_XOR_MAPPED_ADDRESS, second),
            ],
        );
        assert_eq!(parse_response(&two), Response::Mapped(sa("198.51.100.1:5")));
        // Bytes past the declared length.
        let mut trailing = xor.clone();
        trailing.extend([0; 4]);
        assert_eq!(parse_response(&trailing), Response::Malformed);
        // Truncated attribute, unknown family, no address at all, wrong class, bad length.
        let mut truncated = xor.clone();
        truncated[3] += 4;
        assert_eq!(parse_response(&truncated), Response::Malformed);
        let fam = message(
            BINDING_SUCCESS,
            &id,
            &[(ATTR_XOR_MAPPED_ADDRESS, vec![0, 3, 0, 0])],
        );
        assert_eq!(parse_response(&fam), Response::Malformed);
        let short = message(
            BINDING_SUCCESS,
            &id,
            &[(ATTR_XOR_MAPPED_ADDRESS, vec![0, 1, 0, 0, 1])],
        );
        assert_eq!(parse_response(&short), Response::Malformed);
        assert_eq!(
            parse_response(&message(BINDING_SUCCESS, &id, &[(0x8022, b"x".to_vec())])),
            Response::Malformed
        );
        assert_eq!(
            parse_response(&message(BINDING_ERROR, &id, &[])),
            Response::Refused
        );
        assert_eq!(
            parse_response(&message(BINDING_REQUEST, &id, &[])),
            Response::Malformed
        );
        assert_eq!(parse_response(&xor[..19]), Response::Malformed);
        let mut not_stun = xor.clone();
        not_stun[0] |= 0x80;
        assert_eq!(parse_response(&not_stun), Response::Malformed);
    }

    #[test]
    fn retransmits_at_500_and_1000_ms_and_gives_up_at_the_deadline() {
        let t0 = Instant::now();
        let mut c = StunClient::new(t0, true);
        assert!(!c.is_complete());
        let sends = c.resolved(
            t0,
            &[sa("192.0.2.7:3478")],
            &[sa("10.0.0.2:5000"), sa("[fd00::2]:5001")],
        );
        assert_eq!(
            sends.len(),
            1,
            "one transaction: only the v4 socket matches"
        );
        assert_eq!(c.next_wake(), Some(t0 + Duration::from_millis(500)));
        assert!(c.tick(t0 + Duration::from_millis(499)).is_empty());
        assert_eq!(c.tick(t0 + Duration::from_millis(500)).len(), 1);
        assert_eq!(c.next_wake(), Some(t0 + Duration::from_millis(1000)));
        let again = c.tick(t0 + Duration::from_millis(1000));
        assert_eq!(again.len(), 1);
        assert_eq!(again[0].bytes, sends[0].bytes, "same transaction id");
        assert_eq!(c.next_wake(), Some(t0 + GATHER_DEADLINE));
        assert!(c.tick(t0 + Duration::from_millis(1499)).is_empty());
        assert!(!c.is_complete());
        c.tick(t0 + GATHER_DEADLINE);
        assert!(c.is_complete());
        assert_eq!(c.next_wake(), None);
    }

    #[test]
    fn accepts_only_the_servers_answer_to_our_transaction() {
        let t0 = Instant::now();
        let server = sa("192.0.2.7:3478");
        let base = sa("10.0.0.2:5000");
        let mut c = StunClient::new(t0, true);
        let sends = c.resolved(t0, &[server], &[base]);
        let id: TxnId = sends[0].bytes[8..].try_into().unwrap();
        let mapped = sa("203.0.113.4:6000");
        // Another transaction id: not ours, str0m gets it.
        assert_eq!(
            c.demux(t0, 0, server, &success(&[9; 12], mapped, true)),
            Demux::NotOurs
        );
        assert_eq!(
            c.demux(t0, 0, server, b"\x16\xfe\xfd not stun"),
            Demux::NotOurs
        );
        // Ours from the wrong source or socket, or malformed: dropped, still pending.
        assert_eq!(
            c.demux(t0, 0, sa("192.0.2.8:3478"), &success(&id, mapped, true)),
            Demux::Consumed
        );
        assert_eq!(
            c.demux(t0, 1, server, &success(&id, mapped, true)),
            Demux::Consumed
        );
        let mut bad = success(&id, mapped, true);
        bad[3] += 4;
        assert_eq!(c.demux(t0, 0, server, &bad), Demux::Consumed);
        assert!(!c.is_complete());
        // The family must match the base.
        assert_eq!(
            c.demux(t0, 0, server, &success(&id, sa("[2001:db8::1]:1"), true)),
            Demux::Consumed
        );
        assert!(
            c.is_complete(),
            "a wrong-family answer ends the transaction"
        );
        let mut c = StunClient::new(t0, true);
        let sends = c.resolved(t0, &[server], &[base]);
        let id: TxnId = sends[0].bytes[8..].try_into().unwrap();
        assert_eq!(
            c.demux(t0, 0, server, &success(&id, mapped, true)),
            Demux::Srflx { mapped, base }
        );
        assert!(c.is_complete());
        // A duplicate (retransmit answered twice) is no longer ours.
        assert_eq!(
            c.demux(t0, 0, server, &success(&id, mapped, true)),
            Demux::NotOurs
        );
    }

    #[test]
    fn ignores_mappings_that_are_not_unicast_or_lack_a_port() {
        let t0 = Instant::now();
        let server4 = sa("192.0.2.7:3478");
        let server6 = sa("[2001:db8::7]:3478");
        for bad in [
            "0.0.0.0:6000",
            "0.1.2.3:6000",
            "127.0.0.1:6000",
            "224.0.0.1:6000",
            "255.255.255.255:6000",
            "169.254.1.1:6000",
            "203.0.113.4:0",
            "[::]:6000",
            "[::1]:6000",
            "[ff02::1]:6000",
            "[fe80::1]:6000",
            "[2001:db8::4]:0",
        ] {
            let mapped = sa(bad);
            let (server, base) = if mapped.is_ipv4() {
                (server4, sa("10.0.0.2:5000"))
            } else {
                (server6, sa("[fd00::2]:5000"))
            };
            let mut c = StunClient::new(t0, true);
            let sends = c.resolved(t0, &[server], &[base]);
            let id: TxnId = sends[0].bytes[8..].try_into().unwrap();
            assert_eq!(
                c.demux(t0, 0, server, &success(&id, mapped, true)),
                Demux::Consumed,
                "{bad}"
            );
            assert!(c.mappings.is_empty(), "{bad}");
            assert!(c.is_complete(), "{bad}");
        }
    }

    #[test]
    fn skips_mapped_equal_to_base_and_duplicates() {
        let t0 = Instant::now();
        let server4 = sa("192.0.2.7:3478");
        let server6 = sa("[2001:db8::7]:3478");
        let bases = [
            sa("198.51.100.2:5000"),
            sa("10.0.0.2:5001"),
            sa("[2001:db8::2]:5002"),
        ];
        let mut c = StunClient::new(t0, true);
        let sends = c.resolved(t0, &[server6, server4], &bases);
        assert_eq!(sends.len(), 3);
        let ids: Vec<TxnId> = sends
            .iter()
            .map(|s| s.bytes[8..].try_into().unwrap())
            .collect();
        assert_eq!((sends[0].server, sends[2].server), (server4, server6));
        // Public v4 and v6: mapped == base, no NAT.
        assert_eq!(
            c.demux(t0, 0, server4, &success(&ids[0], bases[0], true)),
            Demux::Consumed
        );
        assert_eq!(
            c.demux(t0, 2, server6, &success(&ids[2], bases[2], true)),
            Demux::Consumed
        );
        assert!(!c.is_complete());
        // The NATed base maps to the public one's address: a duplicate of a mapping seen.
        assert_eq!(
            c.demux(t0, 1, server4, &success(&ids[1], bases[0], true)),
            Demux::Consumed
        );
        assert!(c.is_complete());
        assert_eq!(c.mappings.len(), 3);
    }

    #[test]
    fn completes_at_once_without_stun_or_a_matching_family() {
        let t0 = Instant::now();
        assert!(StunClient::new(t0, false).is_complete());
        let mut c = StunClient::new(t0, true);
        assert!(
            c.resolved(t0, &[sa("[2001:db8::7]:3478")], &[sa("10.0.0.2:1")])
                .is_empty()
        );
        assert!(c.is_complete());
        let mut c = StunClient::new(t0, true);
        assert!(c.resolved(t0, &[], &[sa("10.0.0.2:1")]).is_empty());
        assert!(c.is_complete());
        // Resolved after the deadline: ignored.
        let mut c = StunClient::new(t0, true);
        assert!(
            c.resolved(
                t0 + GATHER_DEADLINE,
                &[sa("192.0.2.7:1")],
                &[sa("10.0.0.2:1")]
            )
            .is_empty()
        );
        assert!(c.is_complete());
    }
}
