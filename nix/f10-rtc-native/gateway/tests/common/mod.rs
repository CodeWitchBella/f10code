//! A str0m offerer (the phone's shape, or a hostile variant) against one gateway [`Peer`], driven
//! by one single-threaded pump so every test is deterministic about who runs when.
//!
//! Remote (ntfy-style) sessions never use loopback, so tests of them need a non-loopback address;
//! without one (the nix build sandbox has only `lo`) [`remote_ip`] re-runs the test in a network
//! namespace of its own.
#![allow(dead_code)]

use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::os::fd::AsRawFd;
use std::process::Command;
use std::time::{Duration, Instant};

use f10_gateway::peers::{Chan, Ended, Peer, PeerEvent, PeerOptions, Reach};
use f10_rtc_core::gather;
use f10_rtc_core::net::{ifaddrs, sys};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, ChannelId, Reliability};
use str0m::config::DtlsVersion;
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

/// Far longer than a loopback DTLS 1.3 connect takes (~10 ms).
pub const WINDOW: Duration = Duration::from_secs(3);

/// A non-loopback address of this host, for remote sessions; None in the nix sandbox.
pub fn lan_ip() -> Option<IpAddr> {
    let interfaces = ifaddrs::interfaces().ok()?;
    let addrs = gather::usable_addresses(&interfaces, false);
    addrs
        .iter()
        .find(|a| a.is_ipv4())
        .or(addrs.first())
        .copied()
}

/// In [`remote_ip`]'s namespace: the gateway-only interface (a test may delete it) and the client's
/// address on the other one.
pub const NETNS_GATEWAY_DEV: &str = "gw0";
pub const NETNS_CLIENT_IP: &str = "10.98.0.1";
const IN_NETNS: &str = "F10_TEST_IN_NETNS";

/// The address a client binds for a session of `reach`; None when [`remote_ip`] says so.
pub fn client_ip(reach: Reach, test: &str) -> Option<IpAddr> {
    match reach {
        Reach::Local => Some("127.0.0.1".parse().unwrap()),
        Reach::Remote => remote_ip(test, false),
    }
}

/// A non-loopback address for the client of test `test` (a top-level test name), or None when the
/// caller must return: the test already ran in a child, or was skipped.
///
/// Without a LAN address (the nix sandbox has only `lo`), or with `always_netns`, the test runs
/// again alone under `unshare -rn` with dummy interfaces `gw0` 10.99.0.1/24 and `cl0` 10.98.0.1/24,
/// and its result is this test's. Without user namespaces it prints SKIP, and
/// `F10_REQUIRE_REMOTE_TESTS=1` (the nix check) turns that skip into a failure.
pub fn remote_ip(test: &str, always_netns: bool) -> Option<IpAddr> {
    if std::env::var_os(IN_NETNS).is_some() {
        netns_interfaces();
        return Some(NETNS_CLIENT_IP.parse().unwrap());
    }
    if !always_netns && let Some(ip) = lan_ip() {
        return Some(ip);
    }
    let userns = Command::new("unshare")
        .args(["-rn", "true"])
        .status()
        .is_ok_and(|s| s.success());
    if !userns {
        let why = format!("{test}: no LAN address and no `unshare -rn` for a network namespace");
        assert!(
            std::env::var("F10_REQUIRE_REMOTE_TESTS").as_deref() != Ok("1"),
            "{why}, and F10_REQUIRE_REMOTE_TESTS=1"
        );
        eprintln!("SKIP {why}");
        return None;
    }
    let out = Command::new("unshare")
        .args(["-rn", "--"])
        .arg(std::env::current_exe().unwrap())
        .args(["--exact", test, "--nocapture", "--test-threads=1"])
        .env(IN_NETNS, "1")
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&out.stdout);
    eprintln!(
        "{test} in a network namespace:\n{stdout}{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        out.status.success(),
        "{test} failed in its network namespace"
    );
    assert!(stdout.contains("1 passed"), "{test} did not run");
    None
}

fn netns_interfaces() {
    ip("link set lo up");
    for (dev, addr) in [(NETNS_GATEWAY_DEV, "10.99.0.1/24"), ("cl0", "10.98.0.1/24")] {
        ip(&format!("link add {dev} type dummy"));
        ip(&format!("addr add {addr} dev {dev}"));
        ip(&format!("link set {dev} up"));
    }
}

/// Runs `ip` with `args` (space-separated); in [`remote_ip`]'s namespace.
pub fn ip(args: &str) {
    let ok = Command::new("ip")
        .args(args.split(' '))
        .status()
        .unwrap()
        .success();
    assert!(ok, "ip {args}");
}

pub fn options(reach: Reach) -> PeerOptions {
    PeerOptions {
        reach,
        pairing: false,
        guest: false,
        stun: Vec::new(),
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum CEv {
    Ice(IceConnectionState),
    /// The negotiated DTLS version.
    Connected(String),
    Open(String),
    Close(ChannelId),
    Data(ChannelId, Vec<u8>),
    Error(String),
}

#[derive(Debug, Clone)]
pub struct ClientOpts {
    pub version: DtlsVersion,
    pub bind: IpAddr,
    /// Holds the gateway's first DTLS flight briefly and loses its last datagram once (dimpl #212).
    pub drop_last_server_flight: bool,
    /// After DTLS connects, sends nothing in the application epoch: the gateway sees `Connected`
    /// but never SCTP, so never a channel.
    pub stall_after_connected: bool,
    /// The label of the channel offered with the connection.
    pub first_channel: &'static str,
}

impl ClientOpts {
    pub fn new(bind: IpAddr) -> ClientOpts {
        ClientOpts {
            version: DtlsVersion::Dtls13,
            bind,
            drop_last_server_flight: false,
            stall_after_connected: false,
            first_channel: "rpc",
        }
    }
}

/// The group in a plaintext ServerHello's `key_share` (RFC 8446 §4.2.8): extension 51, its length,
/// the group and a share that fills the rest. str0m doesn't report the group.
fn key_share_group(datagram: &[u8]) -> Option<u16> {
    const HANDSHAKE: u8 = 22;
    const SERVER_HELLO: u8 = 2;
    if datagram.first() != Some(&HANDSHAKE) || datagram.get(13) != Some(&SERVER_HELLO) {
        return None;
    }
    datagram.windows(8).find_map(|w| {
        let word = |i: usize| u16::from_be_bytes([w[i], w[i + 1]]);
        (word(0) == 51 && word(6) >= 32 && word(2) == word(6) + 4).then(|| word(4))
    })
}

pub struct Client {
    pub rtc: Rtc,
    pub socket: UdpSocket,
    pub local: SocketAddr,
    pub offer: String,
    pub rpc: ChannelId,
    pending: Option<SdpPendingOffer>,
    pub events: Vec<CEv>,
    opts: ClientOpts,
    timeout: Instant,
    held: Vec<(Instant, Vec<u8>, SocketAddr)>,
    flight_done: bool,
    pub lost_flight_datagrams: usize,
    /// The key exchange group the gateway's ServerHello chose.
    pub key_share_group: Option<u16>,
    connected: bool,
    pub dead: bool,
    buf: Vec<u8>,
}

impl Client {
    pub fn new(opts: ClientOpts) -> Client {
        let config = f10_rtc_core::f10_rtc_config().unwrap();
        let now = Instant::now();
        let mut rtc = match opts.version {
            DtlsVersion::Dtls13 => f10_rtc_core::build(config, now).unwrap(),
            // A downgrade attacker or an old client: built past core's refusal on purpose.
            other => config.set_dtls_version(other).build(now),
        };
        let socket = UdpSocket::bind(SocketAddr::new(opts.bind, 0)).unwrap();
        socket.set_nonblocking(true).unwrap();
        let local = socket.local_addr().unwrap();
        rtc.add_local_candidate(Candidate::host(local, "udp").unwrap())
            .unwrap();
        let mut api = rtc.sdp_api();
        let rpc = api.add_channel(opts.first_channel.into());
        let (offer, pending) = api.apply().unwrap();
        Client {
            rtc,
            socket,
            local,
            offer: offer.to_sdp_string(),
            rpc,
            pending: Some(pending),
            events: Vec::new(),
            opts,
            timeout: now,
            held: Vec::new(),
            flight_done: false,
            lost_flight_datagrams: 0,
            key_share_group: None,
            connected: false,
            dead: false,
            buf: vec![0; 2048],
        }
    }

    pub fn accept(&mut self, answer: &str) {
        let answer = SdpAnswer::from_sdp_string(answer).unwrap();
        self.rtc
            .sdp_api()
            .accept_answer(self.pending.take().unwrap(), answer)
            .unwrap();
        self.drain();
    }

    pub fn open(&mut self, label: &str, protocol: &str, ordered: bool) -> ChannelId {
        self.open_with(label, protocol, ordered, Reliability::Reliable)
    }

    pub fn open_with(
        &mut self,
        label: &str,
        protocol: &str,
        ordered: bool,
        reliability: Reliability,
    ) -> ChannelId {
        let id = self.rtc.direct_api().create_data_channel(ChannelConfig {
            label: label.into(),
            ordered,
            reliability,
            negotiated: None,
            protocol: protocol.into(),
        });
        self.drain();
        id
    }

    pub fn send(&mut self, id: ChannelId, binary: bool, data: &[u8]) -> bool {
        let ok = self
            .rtc
            .channel(id)
            .is_some_and(|mut c| c.write(binary, data).unwrap_or(false));
        self.drain();
        ok
    }

    pub fn opened(&self, label: &str) -> bool {
        self.events.iter().any(|e| *e == CEv::Open(label.into()))
    }

    pub fn received(&self, id: ChannelId) -> Vec<Vec<u8>> {
        self.events
            .iter()
            .filter_map(|e| match e {
                CEv::Data(i, d) if *i == id => Some(d.clone()),
                _ => None,
            })
            .collect()
    }

    pub fn closes(&self) -> usize {
        self.events
            .iter()
            .filter(|e| matches!(e, CEv::Close(_)))
            .count()
    }

    pub fn ice_connected(&self) -> bool {
        self.events.iter().any(|e| {
            matches!(
                e,
                CEv::Ice(IceConnectionState::Connected | IceConnectionState::Completed)
            )
        })
    }

    pub fn dtls_connected(&self) -> bool {
        self.events.iter().any(|e| matches!(e, CEv::Connected(_)))
    }

    fn wake(&self) -> Instant {
        let held = self
            .held
            .first()
            .map(|(at, ..)| *at + Duration::from_millis(50));
        held.map_or(self.timeout, |h| h.min(self.timeout))
    }

    fn step(&mut self, now: Instant) {
        if self.dead {
            return;
        }
        while let Ok((n, source)) = self.socket.recv_from(&mut self.buf) {
            let data = self.buf[..n].to_vec();
            let dtls = (20..=63).contains(&data[0]);
            self.key_share_group = self.key_share_group.or_else(|| key_share_group(&data));
            if self.opts.drop_last_server_flight && !self.flight_done && dtls {
                self.held.push((now, data, source));
                continue;
            }
            self.input(now, &data, source);
        }
        if let Some((first, ..)) = self.held.first()
            && now >= *first + Duration::from_millis(50)
        {
            let mut held = std::mem::take(&mut self.held);
            held.pop();
            self.lost_flight_datagrams += 1;
            self.flight_done = true;
            for (_, data, source) in held {
                self.input(now, &data, source);
            }
        }
        if now >= self.timeout && !self.dead {
            if let Err(e) = self.rtc.handle_input(Input::Timeout(now)) {
                self.events.push(CEv::Error(e.to_string()));
                self.dead = true;
                return;
            }
            self.drain();
        }
    }

    fn input(&mut self, now: Instant, data: &[u8], source: SocketAddr) {
        let Ok(contents) = data.try_into() else {
            return;
        };
        let input = Input::Receive(
            now,
            Receive {
                proto: Protocol::Udp,
                source,
                destination: self.local,
                contents,
            },
        );
        if self.dead || !self.rtc.accepts(&input) {
            return;
        }
        if let Err(e) = self.rtc.handle_input(input) {
            self.events.push(CEv::Error(e.to_string()));
            self.dead = true;
            return;
        }
        self.drain();
    }

    fn drain(&mut self) {
        while !self.dead {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(t)) => {
                    self.timeout = t;
                    return;
                }
                Ok(Output::Transmit(t)) => {
                    // DTLS 1.3 unified header with epoch 3: application data (SCTP).
                    let app = t.contents[0] & 0xe0 == 0x20 && t.contents[0] & 0x03 == 3;
                    if !(self.opts.stall_after_connected && self.connected && app) {
                        let _ = self.socket.send_to(&t.contents, t.destination);
                    }
                }
                Ok(Output::Event(e)) => match e {
                    Event::IceConnectionStateChange(s) => self.events.push(CEv::Ice(s)),
                    Event::Connected => {
                        self.connected = true;
                        let v = self.rtc.direct_api().dtls_protocol_version();
                        self.events.push(CEv::Connected(format!("{v:?}")));
                    }
                    Event::ChannelOpen(_, label) => self.events.push(CEv::Open(label)),
                    Event::ChannelClose(id) => self.events.push(CEv::Close(id)),
                    Event::ChannelData(d) => self.events.push(CEv::Data(d.id, d.data)),
                    _ => {}
                },
                Err(e) => {
                    self.events.push(CEv::Error(e.to_string()));
                    self.dead = true;
                }
            }
        }
    }
}

pub struct Gw {
    pub peer: Peer,
    pub events: Vec<PeerEvent>,
    /// Sends every message back on its channel, as an echoing Node would.
    pub echo: bool,
}

impl Gw {
    pub fn new(offer: &str, options: PeerOptions) -> Gw {
        Gw {
            peer: Peer::answer(offer, options, Instant::now()).expect("offer refused"),
            events: Vec::new(),
            echo: true,
        }
    }

    /// The answer, once gathering is done.
    pub fn answer(&mut self) -> String {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            self.step(&[], Instant::now());
            if let Some(answer) = self.events.iter().find_map(|e| match e {
                PeerEvent::Answer(a) => Some(a.clone()),
                _ => None,
            }) {
                return answer;
            }
            assert!(Instant::now() < deadline, "no answer: {:?}", self.events);
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    pub fn opened(&self) -> Vec<Chan> {
        self.events
            .iter()
            .filter_map(|e| match e {
                PeerEvent::ChannelOpen(c) => Some(*c),
                _ => None,
            })
            .collect()
    }

    pub fn messages(&self, chan: Chan) -> Vec<Vec<u8>> {
        self.events
            .iter()
            .filter_map(|e| match e {
                PeerEvent::Message { chan: c, data, .. } if *c == chan => Some(data.clone()),
                _ => None,
            })
            .collect()
    }

    pub fn ended(&self) -> Option<Ended> {
        self.events.iter().find_map(|e| match e {
            PeerEvent::Ended(e) => Some(*e),
            _ => None,
        })
    }

    pub fn ice_connected(&self) -> bool {
        self.events.contains(&PeerEvent::IceConnected)
    }

    fn step(&mut self, ready: &[i32], now: Instant) {
        for &fd in ready {
            self.peer.readable(fd, now);
        }
        if self.peer.next_wake().is_some_and(|w| now >= w) {
            self.peer.timeout(now);
        }
        while let Some(e) = self.peer.poll_event() {
            if let PeerEvent::Message { chan, binary, data } = &e
                && self.echo
            {
                let _ = self.peer.send(*chan, *binary, data, now);
            }
            self.events.push(e);
        }
    }
}

/// Runs both sides until `until` holds or `window` passes; reports whether it held.
pub fn pump(
    gw: &mut Gw,
    client: &mut Client,
    window: Duration,
    until: impl Fn(&Gw, &Client) -> bool,
) -> bool {
    let deadline = Instant::now() + window;
    let mut ready = Vec::new();
    loop {
        if until(gw, client) {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let gw_fds = gw.peer.fds();
        let mut fds = gw_fds.clone();
        fds.push(client.socket.as_raw_fd());
        let mut wake = deadline
            .min(client.wake())
            .min(now + Duration::from_millis(20));
        if let Some(w) = gw.peer.next_wake() {
            wake = wake.min(w);
        }
        sys::poll_readable(&fds, &mut ready, wake.saturating_duration_since(now)).unwrap();
        let now = Instant::now();
        let gw_ready: Vec<i32> = gw_fds
            .iter()
            .zip(&ready)
            .filter(|(_, r)| **r)
            .map(|(fd, _)| *fd)
            .collect();
        gw.step(&gw_ready, now);
        client.step(now);
    }
}

/// Offer, answer and connect until the gateway reports `rpc` open (or `window` passes).
pub fn connect(opts: ClientOpts, options: PeerOptions) -> (Gw, Client, bool) {
    let main = if options.guest { Chan::Http } else { Chan::Rpc };
    let mut client = Client::new(opts);
    let mut gw = Gw::new(&client.offer, options);
    let answer = gw.answer();
    client.accept(&answer);
    let open = pump(&mut gw, &mut client, WINDOW, |g, _| {
        g.opened().contains(&main) || g.ended().is_some()
    });
    let open = open && gw.opened().contains(&main);
    (gw, client, open)
}

/// Every candidate address in `sdp`.
pub fn candidate_addrs(sdp: &str) -> Vec<SocketAddr> {
    sdp.lines()
        .filter(|l| l.starts_with("a=candidate:"))
        .filter_map(|l| {
            let f: Vec<&str> = l.split(' ').collect();
            Some(SocketAddr::new(
                f.get(4)?.parse().ok()?,
                f.get(5)?.parse().ok()?,
            ))
        })
        .collect()
}

/// Adds a host candidate line for `addr` after the last candidate (or the ICE password).
pub fn with_candidate(sdp: &str, addr: SocketAddr) -> String {
    let line = format!(
        "a=candidate:999 1 udp 2130706431 {} {} typ host",
        addr.ip(),
        addr.port()
    );
    let mut out = String::new();
    let mut added = false;
    for l in sdp.split_inclusive('\n') {
        out.push_str(l);
        if !added && l.starts_with("a=ice-pwd:") {
            out.push_str(&line);
            out.push_str("\r\n");
            added = true;
        }
    }
    assert!(added);
    out
}

/// The SDP with its fingerprint swapped for another valid sha-256 one.
pub fn tamper_fingerprint(sdp: &str) -> String {
    let line = sdp
        .lines()
        .find(|l| l.starts_with("a=fingerprint:sha-256 "))
        .unwrap();
    let value = &line["a=fingerprint:sha-256 ".len()..];
    let flipped: String = value
        .chars()
        .enumerate()
        .map(|(i, c)| {
            if i == 0 {
                if c == 'A' { 'B' } else { 'A' }
            } else {
                c
            }
        })
        .collect();
    sdp.replace(value, &flipped)
}

/// The gateway's sockets as its answer names them.
pub fn gateway_addrs(answer: &str) -> Vec<SocketAddr> {
    candidate_addrs(answer)
}

/// Waits `window` with only the gateway running (the client says nothing).
pub fn run_gateway(gw: &mut Gw, window: Duration) {
    let deadline = Instant::now() + window;
    let mut ready = Vec::new();
    while Instant::now() < deadline {
        let fds = gw.peer.fds();
        sys::poll_readable(&fds, &mut ready, Duration::from_millis(10)).unwrap();
        let ready_fds: Vec<i32> = fds
            .iter()
            .zip(&ready)
            .filter(|(_, r)| **r)
            .map(|(fd, _)| *fd)
            .collect();
        gw.step(&ready_fds, Instant::now());
    }
}

/// Ends the gateway peer by its deadline as if `after` had passed (str0m sees a time jump).
pub fn expire(gw: &mut Gw, after: Duration) -> Option<Ended> {
    let now = Instant::now() + after;
    gw.peer.timeout(now);
    while let Some(e) = gw.peer.poll_event() {
        gw.events.push(e);
    }
    gw.ended()
}

/// Runs only the client (the gateway is another process) until `until` holds or `window` passes.
pub fn pump_client(client: &mut Client, window: Duration, until: impl Fn(&Client) -> bool) -> bool {
    let deadline = Instant::now() + window;
    let mut ready = Vec::new();
    loop {
        if until(client) {
            return true;
        }
        let now = Instant::now();
        if now >= deadline {
            return false;
        }
        let wake = deadline
            .min(client.wake())
            .min(now + Duration::from_millis(20));
        sys::poll_readable(
            &[client.socket.as_raw_fd()],
            &mut ready,
            wake.saturating_duration_since(now),
        )
        .unwrap();
        client.step(Instant::now());
    }
}
