//! Fingerprint tamper in both directions, offers the gateway refuses before str0m (sha-1, no
//! fingerprint, `passive`/`active`, no or a small `a=max-message-size`), Connected-without-ChannelOpen not counted as success, and
//! spoofed-source datagrams never reaching dimpl (design §3.3; harness T7/T8).

mod common;

use std::net::{SocketAddr, UdpSocket};
use std::time::Duration;

use common::*;
use f10_gateway::peers::{Chan, CloseReason, Ended, OfferRefusal, Peer, Reach};

fn local() -> ClientOpts {
    ClientOpts::new("127.0.0.1".parse().unwrap())
}

/// The gateway sees a fingerprint that isn't the client's certificate: str0m refuses at the
/// handshake, nothing opens on either side.
#[test]
fn tampered_offer_is_refused() {
    let mut client = Client::new(local());
    let mut gw = Gw::new(&tamper_fingerprint(&client.offer), options(Reach::Local));
    let answer = gw.answer();
    client.accept(&answer);
    pump(&mut gw, &mut client, WINDOW, |g, _| g.ended().is_some());
    let ended = gw.ended().expect("the gateway peer ends");
    assert_eq!(ended.reason, CloseReason::Dtls, "{:?}", gw.events);
    assert!(ended.ice_connected);
    assert!(gw.opened().is_empty());
    assert!(!client.opened("rpc"));
}

/// The client sees a fingerprint that isn't the gateway's: the client refuses; the gateway never
/// reports a channel and ends at its connect deadline.
#[test]
fn tampered_answer_is_refused() {
    let mut client = Client::new(local());
    let mut gw = Gw::new(&client.offer, options(Reach::Local));
    let answer = gw.answer();
    client.accept(&tamper_fingerprint(&answer));
    pump(&mut gw, &mut client, WINDOW, |_, c| c.dead);
    assert!(client.dead, "client: {:?}", client.events);
    assert!(!client.opened("rpc"));
    pump(&mut gw, &mut client, Duration::from_millis(300), |_, _| {
        false
    });
    assert!(gw.opened().is_empty(), "{:?}", gw.events);
    let ended = expire(&mut gw, f10_gateway::peers::peer::CONNECT_TIMEOUT).unwrap();
    assert_eq!(ended.reason, CloseReason::ConnectTimeout);
}

#[test]
fn offers_refused_before_str0m() {
    let offer = Client::new(local()).offer;
    let refused =
        |sdp: &str| Peer::answer(sdp, options(Reach::Local), std::time::Instant::now()).err();
    for setup in ["passive", "active"] {
        let o = offer.replace("a=setup:actpass", &format!("a=setup:{setup}"));
        assert_eq!(refused(&o), Some(OfferRefusal::Setup), "{setup}");
    }
    assert_eq!(
        refused(&offer.replace("sha-256", "sha-1")),
        Some(OfferRefusal::Fingerprint)
    );
    let no_fingerprint: String = offer
        .split_inclusive('\n')
        .filter(|l| !l.starts_with("a=fingerprint:"))
        .collect();
    assert_eq!(refused(&no_fingerprint), Some(OfferRefusal::Fingerprint));
    // A second fingerprint (the client could then present either certificate) is refused too.
    let fp = offer
        .lines()
        .find(|l| l.starts_with("a=fingerprint:"))
        .unwrap();
    let doubled = offer.replacen(fp, &format!("{fp}\r\n{}", tamper_fingerprint(fp)), 1);
    assert_eq!(refused(&doubled), Some(OfferRefusal::Fingerprint));
    // str0m would assume 64 KiB, and Node's first larger message would end the peer.
    let size = offer
        .lines()
        .find(|l| l.starts_with("a=max-message-size:"))
        .unwrap();
    let no_size = offer.replace(&format!("{size}\r\n"), "");
    assert_eq!(refused(&no_size), Some(OfferRefusal::MaxMessage));
    let small = offer.replace(size, "a=max-message-size:65536");
    assert_eq!(refused(&small), Some(OfferRefusal::MaxMessage));
}

/// DTLS completes on the gateway (it saw the client's Finished) but SCTP never comes up: that is
/// not success. No channel, and the peer ends at its connect deadline with DTLS connected.
#[test]
fn connected_without_channel_open_is_not_success() {
    let mut opts = local();
    opts.stall_after_connected = true;
    let mut client = Client::new(opts);
    let mut gw = Gw::new(&client.offer, options(Reach::Local));
    let answer = gw.answer();
    client.accept(&answer);
    assert!(pump(&mut gw, &mut client, WINDOW, |_, c| c.dtls_connected()));
    pump(&mut gw, &mut client, Duration::from_secs(1), |_, _| false);
    assert!(gw.opened().is_empty(), "{:?}", gw.events);
    assert_eq!(gw.ended(), None);
    let ended = expire(&mut gw, f10_gateway::peers::peer::CONNECT_TIMEOUT).unwrap();
    assert_eq!(
        ended,
        Ended {
            reason: CloseReason::ConnectTimeout,
            ice_connected: true,
            dtls_connected: true
        }
    );
}

/// Datagrams from an address that never passed ICE are dropped before str0m's DTLS: before ICE
/// (nothing verified yet) and after (only the client's address is). The session keeps working.
#[test]
fn spoofed_sources_never_reach_dimpl() {
    let mut client = Client::new(local());
    let mut gw = Gw::new(&client.offer, options(Reach::Local));
    let answer = gw.answer();
    let targets: Vec<SocketAddr> = gateway_addrs(&answer);
    assert!(!targets.is_empty());
    let spoofers = [
        UdpSocket::bind("127.0.0.1:0").unwrap(),
        UdpSocket::bind("[::1]:0").unwrap(),
    ];
    // A DTLS 1.2-style ClientHello record header and a 1.3 unified-header record, each garbage.
    let records: [&[u8]; 2] = [
        &[
            22, 0xfe, 0xfd, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 1, 2, 3, 4, 5, 6, 7, 8,
        ],
        &[
            0x2f, 0x00, 0x01, 0x00, 0x10, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9,
        ],
    ];
    let spoof = || {
        for t in &targets {
            let spoofer = &spoofers[usize::from(t.is_ipv6())];
            for r in records {
                spoofer.send_to(r, t).unwrap();
            }
        }
    };
    spoof();
    run_gateway(&mut gw, Duration::from_millis(100));
    let sent = (targets.len() * records.len()) as u64;
    assert_eq!(gw.peer.stats().dropped_unverified, sent);

    client.accept(&answer);
    assert!(pump(&mut gw, &mut client, WINDOW, |g, _| g
        .opened()
        .contains(&Chan::Rpc)));
    spoof();
    let rpc = client.rpc;
    assert!(client.send(rpc, true, b"still here"));
    assert!(pump(&mut gw, &mut client, WINDOW, |g, c| {
        g.peer.stats().dropped_unverified >= 2 * sent && !c.received(rpc).is_empty()
    }));
    assert_eq!(gw.peer.stats().dropped_unverified, 2 * sent);
    assert_eq!(gw.ended(), None);
}
