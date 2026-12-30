//! srflx gathering against an in-test fake STUN server (forged, malformed and honest answers, a
//! silent server), an unresolvable name, and coturn. Never the real stun.f10code.app.
//!
//! coturn (skipped when unset): `F10_TEST_STUN_MAPPED` is a coturn that sees our loopback sockets
//! under another address (podman port mapping), `F10_TEST_STUN_SAME` one that sees them as they
//! are (host network).

mod common;

use std::net::{SocketAddr, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use common::answerer::*;
use common::*;
use f10_rtc_native::*;
use str0m::config::DtlsVersion;

const COOKIE: [u8; 4] = [0x21, 0x12, 0xA4, 0x42];

fn xor_mapped(id: &[u8], mapped: SocketAddr) -> Vec<u8> {
    let SocketAddr::V4(v4) = mapped else {
        panic!("v4 only")
    };
    let port = mapped.port() ^ 0x2112;
    let mut value = vec![0, 1];
    value.extend(port.to_be_bytes());
    value.extend(v4.ip().octets().iter().zip(COOKIE).map(|(a, k)| a ^ k));
    message(0x0101, id, 0x0020, &value)
}

fn message(kind: u16, id: &[u8], attr: u16, value: &[u8]) -> Vec<u8> {
    let mut out = kind.to_be_bytes().to_vec();
    out.extend(((4 + value.len().next_multiple_of(4)) as u16).to_be_bytes());
    out.extend(COOKIE);
    out.extend(id);
    out.extend(attr.to_be_bytes());
    out.extend((value.len() as u16).to_be_bytes());
    out.extend(value);
    out.resize(out.len().next_multiple_of(4), 0);
    out
}

/// What the fake server does with each Binding request.
#[derive(Clone, Copy)]
enum Mode {
    /// Forgeries first (other transaction id, from another socket, malformed), then the honest
    /// answer: `NATTED` for a loopback base, a 400 error for any other (the host may NAT those on
    /// their way to loopback, e.g. Docker's MASQUERADE for docker0, so their mapping varies).
    Hostile,
    Silent,
}

const NATTED: &str = "203.0.113.77:40000";
const FORGED: &str = "198.51.100.66:6666";

/// (base, transaction id, when) per request received.
type Requests = Arc<Mutex<Vec<(SocketAddr, Vec<u8>, Instant)>>>;

struct FakeStun {
    addr: SocketAddr,
    requests: Requests,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl FakeStun {
    fn start(mode: Mode) -> FakeStun {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let impostor = UdpSocket::bind("127.0.0.1:0").unwrap();
        socket
            .set_read_timeout(Some(Duration::from_millis(20)))
            .unwrap();
        let addr = socket.local_addr().unwrap();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let (r, s) = (requests.clone(), stop.clone());
        let thread = std::thread::spawn(move || {
            let mut buf = [0u8; 1500];
            while !s.load(Ordering::Relaxed) {
                let Ok((n, from)) = socket.recv_from(&mut buf) else {
                    continue;
                };
                if n != 20 || buf[0..2] != [0, 1] || buf[4..8] != COOKIE {
                    continue;
                }
                let id = buf[8..20].to_vec();
                r.lock().unwrap().push((from, id.clone(), Instant::now()));
                if let Mode::Silent = mode {
                    continue;
                }
                let forged: SocketAddr = FORGED.parse().unwrap();
                let _ = socket.send_to(&xor_mapped(&[0xAB; 12], forged), from);
                let _ = impostor.send_to(&xor_mapped(&id, forged), from);
                let mut truncated = xor_mapped(&id, forged);
                truncated[3] += 8;
                let _ = socket.send_to(&truncated, from);
                let _ = socket.send_to(&message(0x0101, &id, 0x0020, &[0, 9, 0, 0]), from);
                let answer = if from.ip().is_loopback() {
                    xor_mapped(&id, NATTED.parse().unwrap())
                } else {
                    message(0x0111, &id, 0x0009, &[0, 0, 4, 0])
                };
                let _ = socket.send_to(&answer, from);
            }
        });
        FakeStun {
            addr,
            requests,
            stop,
            thread: Some(thread),
        }
    }

    fn url(&self) -> String {
        format!("stun:{}", self.addr)
    }
}

impl Drop for FakeStun {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let _ = self.thread.take().map(|t| t.join());
    }
}

/// Starts gathering; returns the srflx events and the time until `complete`.
fn gather(native: &mut Native) -> (usize, Duration) {
    let start = Instant::now();
    assert_eq!(f10_peer_start_gathering(native.handle), F10_OK);
    let mut srflx = 0;
    loop {
        match native.next(WAIT).expect("gather events") {
            Ev::Gather { flags } if flags == F10_FLAG_SRFLX => srflx += 1,
            Ev::Gather { flags } if flags == F10_FLAG_COMPLETE => {
                return (srflx, start.elapsed());
            }
            e => panic!("unexpected {e:?}"),
        }
    }
}

fn srflx_lines(sdp: &str) -> Vec<String> {
    sdp.lines()
        .filter(|l| l.starts_with("a=candidate:") && l.contains(" typ srflx"))
        .map(str::to_owned)
        .collect()
}

/// Connects to an in-process answerer and returns the typed selected pair.
fn connect_and_path(native: &mut Native, offer: &str) -> (End, End) {
    let answerer = Answerer::start(offer, DtlsVersion::Dtls13, AnswerSetup::Active);
    assert_eq!(
        native.selected_path(),
        Ok(None),
        "no pair before connecting"
    );
    assert_eq!(native.accept(&answerer.answer), F10_OK);
    native.expect(|e| *e == Ev::Open(F10_CHAN_RPC));
    native.wait_path()
}

#[test]
fn srflx_only_from_the_servers_valid_answer() {
    let server = FakeStun::start(Mode::Hostile);
    let mut native = Native::with_stun(Some(&server.url()));
    let (srflx, took) = gather(&mut native);
    assert_eq!(srflx, 1, "one srflx: the loopback base's NATTED mapping");
    assert!(
        took < Duration::from_millis(1400),
        "complete once answered: {took:?}"
    );
    let offer = native.finish_offer().unwrap();
    let lines = srflx_lines(&offer);
    assert_eq!(lines.len(), 1, "{lines:?}");
    let natted: SocketAddr = NATTED.parse().unwrap();
    assert!(
        lines[0].contains(&format!(" {} {} typ srflx", natted.ip(), natted.port())),
        "{lines:?}"
    );
    assert!(!offer.contains("198.51.100.66"), "a forged mapping got in");
    // Requests came from every IPv4 base (loopback included), none from IPv6 ones.
    let requests = server.requests.lock().unwrap().clone();
    assert!(requests.iter().all(|(from, ..)| from.is_ipv4()));
    assert!(requests.iter().any(|(from, ..)| from.ip().is_loopback()));
    // The loopback srflx's remote is private, so the selected path stays host ↔ host.
    let (local, remote) = connect_and_path(&mut native, &offer);
    assert_eq!(local.0, F10_CANDIDATE_HOST, "{local:?}");
    assert_eq!(remote.0, F10_CANDIDATE_HOST, "{remote:?}");
    assert!(local.1.starts_with("127.0.0.1:"), "{local:?}");
    // Ended peers refuse the call; a queued one is still answered.
    assert_eq!(f10_peer_close(native.handle), F10_OK);
    native.until_closed();
    assert_eq!(native.selected_path(), Err(F10_ERR_CLOSED));
}

#[test]
fn silent_server_retransmits_then_gives_up_at_the_deadline() {
    let server = FakeStun::start(Mode::Silent);
    let mut native = Native::with_stun(Some(&server.url()));
    let (srflx, took) = gather(&mut native);
    assert_eq!(srflx, 0);
    assert!(
        took >= Duration::from_millis(1450) && took < Duration::from_millis(2200),
        "{took:?}"
    );
    let requests = server.requests.lock().unwrap().clone();
    let mut bases: Vec<SocketAddr> = requests.iter().map(|r| r.0).collect();
    bases.dedup();
    bases.sort();
    bases.dedup();
    for base in bases {
        let sent: Vec<_> = requests.iter().filter(|r| r.0 == base).collect();
        assert_eq!(sent.len(), 3, "{base}: one request and two retransmits");
        assert!(sent.iter().all(|r| r.1 == sent[0].1), "same transaction id");
        let gaps = [sent[1].2 - sent[0].2, sent[2].2 - sent[0].2];
        assert!(
            gaps[0] >= Duration::from_millis(480) && gaps[0] < Duration::from_millis(700),
            "{gaps:?}"
        );
        assert!(
            gaps[1] >= Duration::from_millis(980) && gaps[1] < Duration::from_millis(1200),
            "{gaps:?}"
        );
    }
    assert!(native.finish_offer().is_ok());
}

#[test]
fn unresolvable_or_unparseable_stun_costs_only_srflx() {
    for url in [
        "stun:no-such-host.invalid:3478",
        "turn:example.test",
        "stun:",
    ] {
        let mut native = Native::with_stun(Some(url));
        let (srflx, took) = gather(&mut native);
        assert_eq!(srflx, 0, "{url}");
        assert!(took < Duration::from_millis(1600), "{url}: {took:?}");
        let offer = native.finish_offer().unwrap();
        // The dial still works on host candidates.
        let (local, _) = connect_and_path(&mut native, &offer);
        assert_eq!(local.0, F10_CANDIDATE_HOST);
    }
    assert_eq!(f10_peer_buffered(0, 1), 0);
}

#[test]
fn no_stun_completes_at_once() {
    let mut native = Native::new();
    let (srflx, took) = gather(&mut native);
    assert_eq!(srflx, 0);
    assert!(took < Duration::from_millis(200), "{took:?}");
}

fn coturn(var: &str) -> Option<String> {
    let url = std::env::var(var).ok();
    if url.is_none() {
        eprintln!("{var} is unset: skipping the coturn test");
    }
    url
}

#[test]
fn coturn_behind_a_port_mapping_yields_srflx() {
    let Some(url) = coturn("F10_TEST_STUN_MAPPED") else {
        return;
    };
    let mut native = Native::with_stun(Some(&url));
    let (srflx, took) = gather(&mut native);
    assert!(
        srflx >= 1,
        "coturn saw the loopback socket under another address"
    );
    assert!(took < Duration::from_millis(1400), "{took:?}");
    let offer = native.finish_offer().unwrap();
    let lines = srflx_lines(&offer);
    assert_eq!(lines.len(), srflx, "{lines:?}");
    assert!(
        lines.iter().all(|l| !l.contains(" 127.0.0.1 ")),
        "{lines:?}"
    );
    let (local, remote) = connect_and_path(&mut native, &offer);
    assert_eq!(
        (local.0, remote.0),
        (F10_CANDIDATE_HOST, F10_CANDIDATE_HOST)
    );
}

#[test]
fn coturn_seeing_the_base_yields_no_srflx() {
    let Some(url) = coturn("F10_TEST_STUN_SAME") else {
        return;
    };
    let mut native = Native::with_stun(Some(&url));
    let (srflx, took) = gather(&mut native);
    assert_eq!(srflx, 0, "mapped == base is no NAT");
    assert!(
        took < Duration::from_millis(1400),
        "every request answered: {took:?}"
    );
    assert!(srflx_lines(&native.finish_offer().unwrap()).is_empty());
}
